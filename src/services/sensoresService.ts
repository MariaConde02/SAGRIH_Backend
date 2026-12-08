import { prisma } from '../db/prismaClient.js';
import { evaluarAlertas } from './alertService.js';
import { notificarCriticos } from './telegramService.js';

let ultimaEvaluacionAlertasMs = 0;
export const UMBRAL_RECONECTANDO_MS = 60 * 1000; // 60.000 ms (1 minuto)
export const VENTANA_VIGENCIA_TELEMETRIA_MS = 2 * 60 * 1000; // 120.000 ms (2 minutos)
export const ESTADOS_ALERTA_ABIERTOS = ['activa', 'atendida', 'Pendiente', 'En revisión'];
export const PREFIJO_ALERTA_DESCONEXION = 'Sensor de Humedad Desconectado';
export const PREFIJO_ALERTA_RECONECTANDO = 'ESP32 en estado: Reconectando';
export const PREFIJO_ALERTA_PERDIDA_COM = 'Sensor Desconectado - Pérdida de comunicación';
const ultimoHeartbeatPorDispo = new Map<string, number>();

export function getUltimoHeartbeatPorDispo(dispoId: string): number | undefined {
  return ultimoHeartbeatPorDispo.get(dispoId);
}

export async function obtenerNivelTanque() {
  const params = await prisma.tp_param.findMany({
    where: { param_cl: { startsWith: 'TANQUE_' } }
  });
  
  const flat: any = {};
  for (const r of params) flat[r.param_cl] = parseFloat(r.param_vl);

  const capacidad = flat.TANQUE_CAPACIDAD || 10000;
  const alertaBaja = flat.TANQUE_ALERTA_BAJA || 20;
  const alertaCritica = flat.TANQUE_ALERTA_CRITICA || 10;

  // Ventana de vigencia de 2 minutos para telemetría física en vivo (Verdad Absoluta)
  const ventanaVigente = new Date(Date.now() - VENTANA_VIGENCIA_TELEMETRIA_MS);

  const sensorResult = await prisma.tt_lectu.findMany({
    where: {
      tt_dispo: {
        deletedAt: null,
        dispo_et: { notIn: ['Desconectado', 'Inactivo', 'offline'] },
        tm_tipod: { tipod_nm: 'Sensor Nivel Tanque' }
      },
      lectu_fh: { gte: ventanaVigente }
    },
    orderBy: { lectu_fh: 'desc' },
    take: 1
  });

  let nivel: number;
  let nivelFisico: number | null = null;
  let esEstimado: boolean = false;
  let fuente: 'sensor_ultrasonico' | 'estimado_rihri';
  let sensorConectado: boolean = false;
  let fecha: string | null = null;

  if (sensorResult.length > 0 && sensorResult[0].lectu_fh >= ventanaVigente) {
    nivelFisico = Number(sensorResult[0].lectu_vl);
    nivel = nivelFisico;
    esEstimado = false;
    fuente = 'sensor_ultrasonico';
    sensorConectado = true;
    fecha = sensorResult[0].lectu_fh.toISOString();
  } else {
    // Sin telemetría física en los últimos 2 minutos:
    // Estimación matemática a partir del consumo acumulado en TH_RIHRI (últimos 7 días)
    const consumoResult = await prisma.$queryRaw<any[]>`
      SELECT COALESCE(SUM(RIHRI_VL), 0) as total
      FROM TH_RIHRI WHERE RIHRI_FI >= NOW() - INTERVAL '7 days'
    `;
    const consumoTotal = parseFloat(consumoResult[0]?.total || '0');
    nivel = Math.max(0, capacidad - consumoTotal);
    nivelFisico = null;
    esEstimado = true;
    fuente = 'estimado_rihri';
    sensorConectado = false;
    fecha = null;
  }

  const porcentaje = Math.round((nivel / capacidad) * 100);
  const porcentajeFisico = nivelFisico != null ? Math.round((nivelFisico / capacidad) * 100) : null;

  const consumo24h = await prisma.$queryRaw<any[]>`
    SELECT COALESCE(SUM(RIHRI_VL), 0) as total
    FROM TH_RIHRI WHERE RIHRI_FI >= NOW() - INTERVAL '24 hours'
  `;

  return {
    nivel: Math.round(nivel * 100) / 100,
    nivelFisico: nivelFisico != null ? Math.round(nivelFisico * 100) / 100 : null,
    esEstimado,
    fuente,
    sensorConectado,
    capacidad,
    porcentaje,
    porcentajeFisico,
    alertaBaja,
    alertaCritica,
    consumo24h: parseFloat(consumo24h[0]?.total || '0'),
    fecha,
    lastUpdate: fecha,
  };
}

export async function obtenerAmbiente() {
  // Ventana de vigencia de 2 minutos: si no hay lecturas en este lapso, el sensor se considera desconectado / sin datos
  const ventanaVigente = new Date(Date.now() - VENTANA_VIGENCIA_TELEMETRIA_MS);

  const result = await prisma.$queryRaw<any[]>`
    SELECT DISTINCT ON (l.UNIDM_ID)
      l.LECTU_VL, l.LECTU_FH, u.UNIDM_AB, u.UNIDM_NM
     FROM TT_LECTU l
     JOIN TT_DISPO d ON d.DISPO_ID = l.DISPO_ID
     JOIN TM_TIPOD t ON t.TIPOD_ID = d.TIPOD_ID
     JOIN TM_UNIDM u ON u.UNIDM_ID = l.UNIDM_ID
     WHERE d."deletedAt" IS NULL
       AND LOWER(COALESCE(d.DISPO_ET, '')) NOT IN ('desconectado', 'inactivo', 'offline')
       AND (t.TIPOD_ID = 3 OR LOWER(t.TIPOD_NM) LIKE '%ambiente%' OR LOWER(d.DISPO_TG) LIKE '%ambiente%')
       AND l.LECTU_FH >= ${ventanaVigente}
     ORDER BY l.UNIDM_ID, l.LECTU_FH DESC
  `;

  const temperatura = { valor: null as number | null, unidad: '°C', fecha: null as Date | null };
  const humedad = { valor: null as number | null, unidad: '%', fecha: null as Date | null };

  for (const r of result) {
    const ab = String(r.unidm_ab || '').trim();
    if (ab === '°C' || ab === 'C') {
      temperatura.valor = parseFloat(r.lectu_vl);
      temperatura.fecha = r.lectu_fh;
    } else if (ab === '%') {
      humedad.valor = parseFloat(r.lectu_vl);
      humedad.fecha = r.lectu_fh;
    }
  }

  // Verdad absoluta desde TT_LECTU: sin inventar valores ficticios ni respaldo en TH_CLIMA
  const fechaReciente = temperatura.fecha || humedad.fecha;
  const lastUpdate = fechaReciente ? new Date(fechaReciente).toISOString() : null;
  return { temperatura, humedad, lastUpdate };
}

function getSanitizedDbInfo(): string {
  try {
    const urlStr = process.env.DATABASE_URL;
    if (!urlStr) return 'DATABASE_URL_NO_CONFIGURADA';
    const u = new URL(urlStr);
    return `${u.host}${u.pathname}`;
  } catch {
    return 'FORMATO_DATABASE_URL_DESCONOCIDO';
  }
}

export async function resolverTipalIdPorSeveridad(severidad: 'advertencia' | 'critica'): Promise<number> {
  if (severidad === 'advertencia') {
    const media = await prisma.tm_tipal.findFirst({
      where: {
        OR: [
          { tipal_nm: { equals: 'media', mode: 'insensitive' } },
          { tipal_nm: { equals: 'baja', mode: 'insensitive' } },
          { tipal_nm: { equals: 'alta', mode: 'insensitive' } },
        ],
      },
      orderBy: { tipal_id: 'asc' },
    });
    return media?.tipal_id ?? 2;
  }

  const crit = await prisma.tm_tipal.findFirst({
    where: {
      OR: [
        { tipal_nm: { contains: 'crític', mode: 'insensitive' } },
        { tipal_nm: { contains: 'critic', mode: 'insensitive' } },
        { tipal_nm: { equals: 'alta', mode: 'insensitive' } },
        { tipal_nm: { equals: 'media', mode: 'insensitive' } },
      ],
    },
    orderBy: { tipal_id: 'asc' },
  });
  return crit?.tipal_id ?? 1;
}

export async function resolverTipalDesconexionId(): Promise<number> {
  return resolverTipalIdPorSeveridad('critica');
}

export function formatearContextoDispo(dispo: {
  dispo_id: string;
  dispo_tg?: string | null;
  cante_id?: string | null;
  tm_cante?: { cante_nm?: string | null } | null;
}) {
  const nombreBase = dispo.dispo_tg ? `${dispo.dispo_tg} (${dispo.dispo_id})` : dispo.dispo_id;
  const sectorTxt = dispo.tm_cante?.cante_nm
    ? ` en ${dispo.tm_cante.cante_nm}`
    : dispo.cante_id
      ? ` en Cantero ${dispo.cante_id}`
      : '';
  return { nombreBase, sectorTxt };
}

export async function marcarEstadoConexionDispo(
  dispoId: string,
  estadoActual: string | null | undefined,
  nuevoEstado: 'Desconectado' | 'Operativo',
  eventoLogco: 'offline' | 'online',
  fecha: Date,
): Promise<void> {
  if (estadoActual === nuevoEstado) return;
  await prisma.$transaction([
    prisma.tt_dispo.update({
      where: { dispo_id: dispoId },
      data: { dispo_et: nuevoEstado },
    }),
    prisma.tt_logco.create({
      data: { dispo_id: dispoId, logco_ev: eventoLogco, logco_fh: fecha },
    }),
  ]);
}

export async function crearAlertaDesconexionDedup(params: {
  dispoId: string;
  tipalId: number;
  prefijo: string;
  mensaje: string;
  fecha: Date;
  detalleTelegram?: string;
  notificarTelegram?: boolean;
}): Promise<boolean> {
  const alertaExistente = await prisma.tt_alert.findFirst({
    where: {
      dispo_id: params.dispoId,
      alert_ea: { in: ESTADOS_ALERTA_ABIERTOS },
      alert_ti: { contains: params.prefijo },
    },
    select: { alert_id: true },
  });

  if (alertaExistente) return false;

  const mensajeAcotado = params.mensaje.slice(0, 255);
  await prisma.tt_alert.create({
    data: {
      dispo_id: params.dispoId,
      tipal_id: params.tipalId,
      alert_ti: mensajeAcotado,
      alert_fd: params.fecha,
      alert_ea: 'activa',
    },
  });

  console.warn(`[ALERTAS][DESCONEXIÓN] Nueva alerta registrada en TT_ALERT -> ${mensajeAcotado}`);
  if (params.notificarTelegram !== false) {
    notificarCriticos(params.prefijo, params.detalleTelegram || mensajeAcotado);
  }
  return true;
}

export async function resolverAlertasDesconexion(
  dispoId: string,
  prefijos: string[],
): Promise<number> {
  if (prefijos.length === 0) return 0;
  const result = await prisma.tt_alert.updateMany({
    where: {
      dispo_id: dispoId,
      alert_ea: { in: ESTADOS_ALERTA_ABIERTOS },
      OR: prefijos.map((prefijo) => ({ alert_ti: { contains: prefijo } })),
    },
    data: { alert_ea: 'resuelta' },
  });
  return result.count;
}

export async function insertarLecturas(lecturas: any[]) {
  if (!lecturas || !Array.isArray(lecturas) || lecturas.length === 0) {
    return { insertadas: 0, desconectadas: 0, alertasCreadas: 0, dbHost: getSanitizedDbInfo() };
  }

  // Filtrar lecturas con formato estructural válido (incluyendo centinela -1 / estado DESCONECTADO)
  const parsedLecturas = lecturas.filter(l => (
    l &&
    typeof l.dispo_id === 'string' &&
    l.dispo_id.trim().length > 0 &&
    l.lectu_vl !== undefined &&
    l.lectu_vl !== null &&
    !isNaN(Number(l.lectu_vl)) &&
    l.unidm_id !== undefined &&
    l.unidm_id !== null &&
    !isNaN(Number(l.unidm_id))
  ));

  if (parsedLecturas.length === 0) {
    return { insertadas: 0, desconectadas: 0, alertasCreadas: 0, dbHost: getSanitizedDbInfo() };
  }

  try {
    const timestampActual = new Date();
    const dispoIdsUnicos = Array.from(new Set(parsedLecturas.map(l => String(l.dispo_id).trim())));

    // Consultar dispositivos existentes en TT_DISPO para validar FK y enriquecer alertas
    const disposExistentes = await prisma.tt_dispo.findMany({
      where: { dispo_id: { in: dispoIdsUnicos }, deletedAt: null },
      include: { tm_tipod: true, tm_cante: true },
    });
    const mapaDispos = new Map(disposExistentes.map(d => [d.dispo_id, d]));

    const lecturasValidas: Array<{ dispo_id: string; lectu_vl: number; unidm_id: number; lectu_fh: Date }> = [];
    const disposDesconectados = new Set<string>();
    const disposReconectados = new Set<string>();

    for (const l of parsedLecturas) {
      const dispoId = String(l.dispo_id).trim();
      const valor = Number(l.lectu_vl);
      const estadoTxt = String(l.estado || '').trim().toUpperCase();
      const esCentinelaDesconexion = valor === -1 || valor < 0 || estadoTxt === 'DESCONECTADO';

      if (!mapaDispos.has(dispoId)) {
        // Si ningún dispositivo del lote existe, se dejará fallar más abajo o retornará 0;
        // si hay otros válidos, omitimos los aún no registrados para no abortar el lote entero por P2003.
        console.warn(`[Telemetría] Dispositivo "${dispoId}" no registrado en TT_DISPO; lectura omitida.`);
        continue;
      }

      // Registrar heartbeat de comunicación viva (cubre incluso centinelas -1 sin escribir en TT_LECTU)
      ultimoHeartbeatPorDispo.set(dispoId, timestampActual.getTime());

      if (esCentinelaDesconexion) {
        // Centinela de desconexión (-1): NUNCA guardar en TT_LECTU ni disparar riego de emergencia
        disposDesconectados.add(dispoId);
      } else {
        lecturasValidas.push({
          dispo_id: dispoId,
          lectu_vl: valor,
          unidm_id: Number(l.unidm_id),
          lectu_fh: l.lectu_fh ? new Date(l.lectu_fh) : timestampActual,
        });
        disposReconectados.add(dispoId);
      }
    }

    // 1. Procesar desconexiones físicas: alerta deduped en TT_ALERT + estado 'Desconectado' en TT_DISPO
    let alertasCreadas = 0;
    if (disposDesconectados.size > 0) {
      const tipalDesconexionId = await resolverTipalDesconexionId();

      for (const dispoId of disposDesconectados) {
        const dispo = mapaDispos.get(dispoId);
        if (!dispo) continue;

        // Llegó trama del ESP32 con centinela -1: hay comunicación viva, cerrar alertas de comunicación
        await resolverAlertasDesconexion(dispoId, [
          PREFIJO_ALERTA_PERDIDA_COM,
          PREFIJO_ALERTA_RECONECTANDO,
        ]);

        const { nombreBase, sectorTxt } = formatearContextoDispo(dispo);

        const creada = await crearAlertaDesconexionDedup({
          dispoId,
          tipalId: tipalDesconexionId,
          prefijo: PREFIJO_ALERTA_DESCONEXION,
          mensaje: `${PREFIJO_ALERTA_DESCONEXION}: ${nombreBase}${sectorTxt}. Sin señal válida en sonda (RAW < 1400).`,
          fecha: timestampActual,
          detalleTelegram: `<b>${nombreBase}</b>${sectorTxt}\nLectura física interrumpida (RAW < 1400). Riego de emergencia bloqueado.`,
        });
        if (creada) alertasCreadas++;

        await marcarEstadoConexionDispo(dispoId, dispo.dispo_et, 'Desconectado', 'offline', timestampActual);
      }
    }

    // 2. Si un dispositivo vuelve a enviar lectura válida, restaurarlo y cerrar alertas de reconexión/desconexión
    for (const dispoId of disposReconectados) {
      const dispo = mapaDispos.get(dispoId);
      if (!dispo) continue;

      if (dispo.dispo_et === 'Desconectado' || dispo.dispo_et === 'Inactivo') {
        await marcarEstadoConexionDispo(dispoId, dispo.dispo_et, 'Operativo', 'online', timestampActual);
      }

      const resueltas = await resolverAlertasDesconexion(dispoId, [
        PREFIJO_ALERTA_DESCONEXION,
        PREFIJO_ALERTA_PERDIDA_COM,
        PREFIJO_ALERTA_RECONECTANDO,
      ]);
      if (resueltas > 0) {
        console.log(`[ALERTAS][AUTOCIERRE] ${resueltas} alerta(s) resuelta(s) para ${dispoId} tras recibir telemetría válida.`);
      }
    }

    // 3. Persistir únicamente las lecturas válidas reales en TT_LECTU
    let insertadasCount = 0;
    if (lecturasValidas.length > 0) {
      const result = await prisma.tt_lectu.createMany({
        data: lecturasValidas,
        skipDuplicates: true
      });
      insertadasCount = result.count;
    }

    const dbInfo = getSanitizedDbInfo();
    console.log(
      `[Telemetría][TT_LECTU] Válidas: ${insertadasCount} | Desconectados (-1): ${disposDesconectados.size} | Alertas nuevas: ${alertasCreadas} (${dbInfo})`,
    );

    // Evaluar reglas hídricas/térmicas solo cuando hubo lecturas válidas reales
    const ahoraMs = Date.now();
    if (insertadasCount > 0 && ahoraMs - ultimaEvaluacionAlertasMs >= 5000) {
      ultimaEvaluacionAlertasMs = ahoraMs;
      evaluarAlertas().catch((err) => {
        console.error('[Telemetría][evaluarAlertas] Error asíncrono:', err?.message || err);
      });
    }

    return {
      insertadas: insertadasCount,
      desconectadas: disposDesconectados.size,
      alertasCreadas,
      timestamp: timestampActual.toISOString(),
      dbHost: dbInfo
    };
  } catch (error: any) {
    console.error('❌ [sensoresService.insertarLecturas] Error al ejecutar persistencia de telemetría:');
    console.error(' - Código Prisma:', error?.code || 'N/A');
    console.error(' - Mensaje:', error?.message);
    if (error?.meta) {
      console.error(' - Metadatos Prisma:', JSON.stringify(error.meta));
    }
    throw error;
  }
}

export async function obtenerRed() {
  const dispositivos = await prisma.tt_dispo.findMany({
    where: { deletedAt: null },
    include: {
      tm_tipod: { select: { tipod_nm: true } },
      tm_cante: { select: { inver_id: true } },
      tt_lectu: {
        orderBy: { lectu_fh: 'desc' },
        take: 1,
        select: { lectu_fh: true },
      },
      tt_logco: {
        orderBy: { logco_fh: 'desc' },
        take: 1,
      },
    },
    orderBy: { dispo_id: 'asc' },
  });

  const redDispositivos = dispositivos.map((r) => {
    const ultimaLecturaMs = r.tt_lectu[0]?.lectu_fh ? new Date(r.tt_lectu[0].lectu_fh).getTime() : 0;
    const ultimoOnlineMs =
      r.tt_logco[0]?.logco_ev === 'online' && r.tt_logco[0]?.logco_fh
        ? new Date(r.tt_logco[0].logco_fh).getTime()
        : 0;
    const ultimoHeartbeatMemMs = getUltimoHeartbeatPorDispo(r.dispo_id) ?? 0;
    const lastUpdateMs = Math.max(ultimaLecturaMs, ultimoOnlineMs, ultimoHeartbeatMemMs);

    return {
      id: r.dispo_id,
      nombre: r.dispo_tg || r.dispo_id,
      tipo: r.tm_tipod?.tipod_nm || null,
      invernaderoId: r.inver_id || r.tm_cante?.inver_id || null,
      estadoAsignado: r.dispo_et,
      ultimoEvento: r.tt_logco.length > 0 ? r.tt_logco[0].logco_ev : 'desconocido',
      lastUpdate: lastUpdateMs > 0 ? new Date(lastUpdateMs).toISOString() : null,
    };
  });

  const online = redDispositivos.filter((d) => d.ultimoEvento === 'online').length;
  const offline = redDispositivos.filter((d) => d.ultimoEvento === 'offline').length;

  return {
    total: redDispositivos.length,
    online,
    offline,
    dispositivos: redDispositivos,
  };
}
