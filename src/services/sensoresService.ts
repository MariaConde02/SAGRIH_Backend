import { prisma } from '../db/prismaClient.js';
import { evaluarAlertas } from './alertService.js';

let ultimaEvaluacionAlertasMs = 0;

export async function obtenerNivelTanque() {
  const params = await prisma.tp_param.findMany({
    where: { param_cl: { startsWith: 'TANQUE_' } }
  });
  
  const flat: any = {};
  for (const r of params) flat[r.param_cl] = parseFloat(r.param_vl);

  const capacidad = flat.TANQUE_CAPACIDAD || 10000;
  const alertaBaja = flat.TANQUE_ALERTA_BAJA || 20;
  const alertaCritica = flat.TANQUE_ALERTA_CRITICA || 10;

  // Ventana de vigencia de 5 minutos para telemetría física en vivo (Verdad Absoluta)
  const ventanaVigente = new Date(Date.now() - 5 * 60 * 1000);

  const sensorResult = await prisma.tt_lectu.findMany({
    where: {
      tt_dispo: {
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
    // Sin telemetría física en los últimos 5 minutos:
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
  };
}

export async function obtenerAmbiente() {
  // Ventana de vigencia de 5 minutos: si no hay lecturas en este lapso, el sensor se considera desconectado / sin datos
  const ventanaVigente = new Date(Date.now() - 5 * 60 * 1000);

  const result = await prisma.$queryRaw<any[]>`
    SELECT DISTINCT ON (l.UNIDM_ID)
      l.LECTU_VL, l.LECTU_FH, u.UNIDM_AB, u.UNIDM_NM
     FROM TT_LECTU l
     JOIN TT_DISPO d ON d.DISPO_ID = l.DISPO_ID
     JOIN TM_TIPOD t ON t.TIPOD_ID = d.TIPOD_ID
     JOIN TM_UNIDM u ON u.UNIDM_ID = l.UNIDM_ID
     WHERE (t.TIPOD_ID = 3 OR LOWER(t.TIPOD_NM) LIKE '%ambiente%' OR LOWER(d.DISPO_TG) LIKE '%ambiente%')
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
  return { temperatura, humedad };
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

export async function insertarLecturas(lecturas: any[]) {
  if (!lecturas || !Array.isArray(lecturas) || lecturas.length === 0) {
    return { insertadas: 0, dbHost: getSanitizedDbInfo() };
  }

  // Filtrar y validar lecturas con campos obligatorios y formatos numéricos correctos
  const validLecturas = lecturas.filter(l => (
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
  
  if (validLecturas.length === 0) {
    return { insertadas: 0, dbHost: getSanitizedDbInfo() };
  }

  try {
    const timestampActual = new Date();
    const result = await prisma.tt_lectu.createMany({
      data: validLecturas.map(l => ({
        dispo_id: String(l.dispo_id).trim(),
        lectu_vl: Number(l.lectu_vl),
        unidm_id: Number(l.unidm_id),
        lectu_fh: l.lectu_fh ? new Date(l.lectu_fh) : timestampActual
      })),
      skipDuplicates: true
    });

    const dbInfo = getSanitizedDbInfo();
    console.log(`[Telemetría][TT_LECTU] Persistidas ${result.count} lecturas exitosamente en ${dbInfo} a las ${timestampActual.toISOString()}`);

    // Evaluar reglas hídricas/térmicas y riego de emergencia en segundo plano (máx. 1 vez cada 5 s)
    const ahoraMs = Date.now();
    if (result.count > 0 && ahoraMs - ultimaEvaluacionAlertasMs >= 5000) {
      ultimaEvaluacionAlertasMs = ahoraMs;
      evaluarAlertas().catch((err) => {
        console.error('[Telemetría][evaluarAlertas] Error asíncrono:', err?.message || err);
      });
    }

    return {
      insertadas: result.count,
      timestamp: timestampActual.toISOString(),
      dbHost: dbInfo
    };
  } catch (error: any) {
    console.error('❌ [sensoresService.insertarLecturas] Error al ejecutar prisma.tt_lectu.createMany:');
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
    include: {
      tt_logco: {
        orderBy: { logco_fh: 'desc' },
        take: 1
      }
    },
    orderBy: { dispo_id: 'asc' }
  });

  const redDispositivos = dispositivos.map(r => ({
    id: r.dispo_id,
    nombre: r.dispo_tg || r.dispo_id,
    estadoAsignado: r.dispo_et,
    ultimoEvento: r.tt_logco.length > 0 ? r.tt_logco[0].logco_ev : 'desconocido',
  }));

  const online = redDispositivos.filter(d => d.ultimoEvento === 'online').length;
  const offline = redDispositivos.filter(d => d.ultimoEvento === 'offline').length;

  return {
    total: redDispositivos.length,
    online,
    offline,
    dispositivos: redDispositivos,
  };
}
