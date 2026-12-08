import { prisma } from '../db/prismaClient.js';

export const UMBRAL_RECONECTANDO_ESP32_MS = 60 * 1000; // 60.000 ms (1 minuto)
export const LIMITE_ONLINE_ESP32_MS = 2 * 60 * 1000; // 120.000 ms (2 minutos)

export type EstadoEsp32 = 'ONLINE' | 'RECONECTANDO' | 'DESCONECTADO' | 'SIN_DATOS';

export interface ResultadoEstadoEsp32 {
  invernaderoId: string | null;
  ultimoHeartbeat: Date | null;
  elapsedMs: number | null;
  estado: EstadoEsp32;
  /** true si existe un heartbeat en TT_LECTU con antigüedad <= 2 minutos (120.000 ms) */
  esp32Online: boolean;
}

export interface ResultadoSensorHumedadCantero {
  canteroId: string;
  sensorAsignado: boolean;
  sensorConLecturaVigente: boolean;
  dispoId: string | null;
  valor: number | null;
  lectuFh: Date | null;
  motivo: string | null;
}

const ESTADOS_DISPO_OFFLINE = new Set([
  'desconectado',
  'inactivo',
  'offline',
  'en falla',
  'mantenimiento',
]);

function esSensorHumedadDispo(d: any): boolean {
  if (!d) return false;
  const tipodNm = String(d?.tm_tipod?.tipod_nm || '').toLowerCase();
  const tg = String(d?.dispo_tg || '').toLowerCase();
  const id = String(d?.dispo_id || '').toUpperCase();

  if (tipodNm.includes('humedad') || tipodNm.includes('suelo') || d?.tipod_id === 2) {
    return true;
  }

  if (
    tipodNm.includes('valv') ||
    tipodNm.includes('válv') ||
    tipodNm.includes('controlador') ||
    tipodNm.includes('bomba') ||
    tipodNm.includes('tanque')
  ) {
    return false;
  }

  return /-H\d+$/i.test(id) || tg.includes('suelo') || tg.includes('humedad');
}

/**
 * Consulta el último heartbeat real (max LECTU_FH en TT_LECTU) asociado a los dispositivos
 * (TT_DISPO) del invernadero activo sin filtro de ventana de 2 min, y evalúa si el ESP32
 * está ONLINE bajo la política Fail-Safe (<= 2 minutos / 120.000 ms).
 */
export async function consultarEstadoEsp32Invernadero(
  invernaderoId?: string | null,
): Promise<ResultadoEstadoEsp32> {
  let targetInverId =
    typeof invernaderoId === 'string' && invernaderoId.trim().length > 0
      ? invernaderoId.trim()
      : undefined;

  if (!targetInverId) {
    const maestro = await prisma.tm_inver.findFirst({
      where: { inver_ma: true, deletedAt: null },
      select: { inver_id: true },
    });
    if (maestro?.inver_id) {
      targetInverId = maestro.inver_id;
    }
  }

  const whereDispo = targetInverId
    ? {
        deletedAt: null,
        OR: [
          { inver_id: targetInverId },
          { tm_cante: { is: { inver_id: targetInverId } } },
        ],
      }
    : { deletedAt: null };

  const agg = await prisma.tt_lectu.aggregate({
    _max: { lectu_fh: true },
    where: {
      tt_dispo: whereDispo,
    },
  });

  const maxFecha = agg._max?.lectu_fh ? new Date(agg._max.lectu_fh) : null;
  if (!maxFecha || Number.isNaN(maxFecha.getTime())) {
    return {
      invernaderoId: targetInverId ?? null,
      ultimoHeartbeat: null,
      elapsedMs: null,
      estado: 'SIN_DATOS',
      esp32Online: false,
    };
  }

  const elapsedMs = Math.max(0, Date.now() - maxFecha.getTime());
  const estado: EstadoEsp32 =
    elapsedMs < UMBRAL_RECONECTANDO_ESP32_MS
      ? 'ONLINE'
      : elapsedMs <= LIMITE_ONLINE_ESP32_MS
        ? 'RECONECTANDO'
        : 'DESCONECTADO';

  return {
    invernaderoId: targetInverId ?? null,
    ultimoHeartbeat: maxFecha,
    elapsedMs,
    estado,
    esp32Online: elapsedMs <= LIMITE_ONLINE_ESP32_MS,
  };
}

/**
 * Verifica que el cantero (CANTE_ID) posea un sensor de humedad de sustrato activo (TT_DISPO)
 * con una lectura válida (valor !== -1 y valor >= 0) y reciente (< 2 minutos en TT_LECTU).
 */
export async function verificarSensorHumedadCanteroVigente(
  canteroId: string,
): Promise<ResultadoSensorHumedadCantero> {
  const dispositivos = await prisma.tt_dispo.findMany({
    where: {
      cante_id: canteroId,
      deletedAt: null,
    },
    include: {
      tm_tipod: { select: { tipod_nm: true } },
      tt_lectu: {
        orderBy: { lectu_fh: 'desc' },
        take: 1,
        select: { lectu_vl: true, lectu_fh: true },
      },
    },
  });

  const sensoresHumedad = dispositivos.filter((d) => esSensorHumedadDispo(d));
  if (sensoresHumedad.length === 0) {
    return {
      canteroId,
      sensorAsignado: false,
      sensorConLecturaVigente: false,
      dispoId: null,
      valor: null,
      lectuFh: null,
      motivo: 'sin sensor de humedad asignado',
    };
  }

  const ahoraMs = Date.now();
  let motivoFallback = 'sin lecturas vigentes (< 2 min)';
  let ultimoDispoId: string | null = sensoresHumedad[0].dispo_id;
  let ultimoValor: number | null = null;
  let ultimaFecha: Date | null = null;

  for (const sensor of sensoresHumedad) {
    const estadoDispo = String(sensor.dispo_et || '').trim().toLowerCase();
    const ultimaLectura = sensor.tt_lectu[0];
    const valor = ultimaLectura ? Number(ultimaLectura.lectu_vl) : null;
    const fecha = ultimaLectura?.lectu_fh ? new Date(ultimaLectura.lectu_fh) : null;

    ultimoDispoId = sensor.dispo_id;
    ultimoValor = valor;
    ultimaFecha = fecha;

    if (ESTADOS_DISPO_OFFLINE.has(estadoDispo)) {
      motivoFallback = `sensor ${sensor.dispo_id} en estado "${sensor.dispo_et}"`;
      continue;
    }

    if (!fecha || Number.isNaN(fecha.getTime())) {
      motivoFallback = `sensor ${sensor.dispo_id} sin lecturas registradas en TT_LECTU`;
      continue;
    }

    const antiguedadMs = Math.max(0, ahoraMs - fecha.getTime());
    if (antiguedadMs >= LIMITE_ONLINE_ESP32_MS) {
      motivoFallback = `sensor ${sensor.dispo_id} sin lectura reciente (${Math.floor(antiguedadMs / 1000)}s >= 120s)`;
      continue;
    }

    if (valor === null || !Number.isFinite(valor) || valor === -1 || valor < 0) {
      motivoFallback = `sensor ${sensor.dispo_id} con lectura inválida (${valor})`;
      continue;
    }

    return {
      canteroId,
      sensorAsignado: true,
      sensorConLecturaVigente: true,
      dispoId: sensor.dispo_id,
      valor,
      lectuFh: fecha,
      motivo: null,
    };
  }

  return {
    canteroId,
    sensorAsignado: true,
    sensorConLecturaVigente: false,
    dispoId: ultimoDispoId,
    valor: ultimoValor,
    lectuFh: ultimaFecha,
    motivo: motivoFallback,
  };
}
