import cron from 'node-cron';
import { prisma } from '../db/prismaClient.js';
import { evaluarAlertas } from './alertService.js';
import { notificarCriticos, notificarRolesTelegram, enviarMensajeTelegram } from './telegramService.js';
import { enviarCorreoHTML, generarPlantillaCierreDiario } from './email.service.js';
import { RiegoService } from './riegoService.js';
import { consultarEstadoEsp32Invernadero } from './iotFailSafeService.js';
import {
  ESTADOS_ALERTA_ABIERTOS,
  PREFIJO_ALERTA_PERDIDA_COM,
  PREFIJO_ALERTA_RECONECTANDO,
  UMBRAL_RECONECTANDO_MS,
  VENTANA_VIGENCIA_TELEMETRIA_MS,
  crearAlertaDesconexionDedup,
  formatearContextoDispo,
  getUltimoHeartbeatPorDispo,
  marcarEstadoConexionDispo,
  resolverTipalIdPorSeveridad,
} from './sensoresService.js';

const LIMITE_RECONECTANDO_MS = UMBRAL_RECONECTANDO_MS; // 60.000 ms (1 minuto)
const LIMITE_INACTIVIDAD_SENSOR_MS = VENTANA_VIGENCIA_TELEMETRIA_MS; // 120.000 ms (2 minutos)
export const MENSAJE_ALERTA_RIEGO_CANCELADO_FAILSAFE =
  'Ciclo de riego cancelado: Se perdió la conexión con el controlador del invernadero. Verifique el estado de las válvulas físicas.';

/**
 * Rollup diario de telemetría y Purga TTL (Módulo 7: Monitoreo y Almacenamiento).
 * 1. Calcula promedios del día actual y fechas acumuladas desde TT_LECTU.
 * 2. Inserta en TH_CLIMA (por invernadero) y TH_SUELO (por cantero).
 * 3. Purga física TTL: elimina registros de TT_LECTU y TT_LOGCO con más de 7 días.
 */
export async function ejecutarRollupYPurga() {
  console.log('[CRON-TTL] Iniciando Rollup de Telemetría y Purga TTL...');
  try {
    // 1. Calcular promedios climáticos por Invernadero (TH_CLIMA)
    const climaAverages: any[] = await prisma.$queryRaw`
      SELECT 
        d.inver_id,
        DATE(l.lectu_fh) as fecha,
        AVG(CASE WHEN l.unidm_id = 2 AND (t.tipod_nm = 'Sensor Ambiente' OR d.dispo_tg ILIKE '%Ambiente%' OR d.dispo_tg ILIKE '%DHT22%') THEN l.lectu_vl ELSE NULL END)::float as temp_avg,
        AVG(CASE WHEN l.unidm_id = 1 AND (t.tipod_nm = 'Sensor Ambiente' OR d.dispo_tg ILIKE '%Ambiente%' OR d.dispo_tg ILIKE '%DHT22%') THEN l.lectu_vl ELSE NULL END)::float as hum_avg,
        AVG(CASE WHEN t.tipod_nm ILIKE '%luz%' OR t.tipod_nm ILIKE '%ldr%' OR d.dispo_tg ILIKE '%luz%' OR d.dispo_tg ILIKE '%ldr%' THEN l.lectu_vl ELSE NULL END)::float as luz_avg
      FROM tt_lectu l
      JOIN tt_dispo d ON l.dispo_id = d.dispo_id
      LEFT JOIN tm_tipod t ON d.tipod_id = t.tipod_id
      WHERE d.inver_id IS NOT NULL
      GROUP BY d.inver_id, DATE(l.lectu_fh)
      ORDER BY fecha ASC, d.inver_id ASC;
    `;

    for (const row of climaAverages) {
      const fecha = new Date(row.fecha);
      const existing = await prisma.th_clima.findFirst({
        where: {
          inver_id: row.inver_id,
          clima_fe: fecha,
        },
      });

      const data = {
        clima_te: row.temp_avg !== null ? Math.round(row.temp_avg * 100) / 100 : null,
        clima_hr: row.hum_avg !== null ? Math.round(row.hum_avg * 100) / 100 : null,
        clima_lz: row.luz_avg !== null ? Math.round(row.luz_avg * 100) / 100 : null,
      };

      if (existing) {
        await prisma.th_clima.update({
          where: { clima_id: existing.clima_id },
          data,
        });
      } else {
        await prisma.th_clima.create({
          data: {
            inver_id: row.inver_id,
            clima_fe: fecha,
            ...data,
          },
        });
      }
    }

    // 2. Calcular promedios de sustrato por Cantero (TH_SUELO)
    const sueloAverages: any[] = await prisma.$queryRaw`
      SELECT 
        d.cante_id,
        DATE(l.lectu_fh) as fecha,
        AVG(CASE WHEN l.unidm_id = 1 THEN l.lectu_vl ELSE NULL END)::float as suelo_hu_avg
      FROM tt_lectu l
      JOIN tt_dispo d ON l.dispo_id = d.dispo_id
      WHERE d.cante_id IS NOT NULL
      GROUP BY d.cante_id, DATE(l.lectu_fh)
      ORDER BY fecha ASC, d.cante_id ASC;
    `;

    for (const row of sueloAverages) {
      const fecha = new Date(row.fecha);
      const existing = await prisma.th_suelo.findFirst({
        where: {
          cante_id: row.cante_id,
          suelo_fe: fecha,
        },
      });

      const data = {
        suelo_hu: row.suelo_hu_avg !== null ? Math.round(row.suelo_hu_avg * 100) / 100 : null,
      };

      if (existing) {
        await prisma.th_suelo.update({
          where: { suelo_id: existing.suelo_id },
          data,
        });
      } else {
        await prisma.th_suelo.create({
          data: {
            cante_id: row.cante_id,
            suelo_fe: fecha,
            ...data,
          },
        });
      }
    }

    console.log(`[CRON-TTL] Rollup: ${climaAverages.length} registros TH_CLIMA y ${sueloAverages.length} registros TH_SUELO procesados.`);

    // 3. Purga TTL (Eliminar registros con más de 7 días de antigüedad)
    const haceSieteDias = new Date();
    haceSieteDias.setDate(haceSieteDias.getDate() - 7);

    const delLectu = await prisma.tt_lectu.deleteMany({
      where: { lectu_fh: { lt: haceSieteDias } },
    });
    const delLogco = await prisma.tt_logco.deleteMany({
      where: { logco_fh: { lt: haceSieteDias } },
    });

    console.log(`[CRON-TTL] Purga completada: ${delLectu.count} registros de TT_LECTU y ${delLogco.count} registros de TT_LOGCO eliminados (> 7 días).`);
    console.log('[CRON-TTL] Mantenimiento de BD completado.');
    return {
      clima: climaAverages.length,
      suelo: sueloAverages.length,
      delLectu: delLectu.count,
      delLogco: delLogco.count,
    };
  } catch (error) {
    console.error('Error en Cron Job de limpieza y rollup:', error);
    throw error;
  }
}

/**
 * ─── Automatización del Cierre Diario (Fase 2B) ──────────────────────────────
 * Recopila las métricas hídricas del día, despacha un Resumen Ejecutivo en formato
 * HTML vía Nodemailer a Ingenieros y Administradores, y envía un aviso vía Telegram.
 */
export async function ejecutarCierreDiarioAutomatico(fechaPersonalizada?: string) {
  console.log('[CRON-CIERRE] Generando reporte de cierre diario de operaciones...');
  try {
    // 1. Determinar fecha en horario de Venezuela (UTC-4)
    const hoyVzla = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'America/Caracas',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date());

    const fechaStr = fechaPersonalizada || hoyVzla;
    const [year, month, day] = fechaStr.split('-').map(Number);
    const inicioDia = new Date(Date.UTC(year, month - 1, day, 4, 0, 0, 0));
    const finDia = new Date(Date.UTC(year, month - 1, day + 1, 3, 59, 59, 999));
    const inicioDiaUtc = new Date(Date.UTC(year, month - 1, day, 0, 0, 0, 0));
    const finDiaUtc = new Date(Date.UTC(year, month - 1, day, 23, 59, 59, 999));

    // 2. Obtener el invernadero principal
    const invernadero = await prisma.tm_inver.findFirst({
      where: { deletedAt: null },
      orderBy: { inver_id: 'asc' },
    });
    const targetInverId = invernadero?.inver_id || 'INV-01';
    const invernaderoNombre = invernadero?.inver_nm || 'Invernadero Principal';

    // 3. Riegos del día (TH_RIHRI)
    const riegos = await prisma.th_rihri.findMany({
      where: {
        rihri_fi: { gte: inicioDia, lte: finDia },
        tm_cante: { inver_id: targetInverId },
      },
      include: {
        tm_cante: {
          include: { tm_culti: true },
        },
      },
      orderBy: { rihri_fi: 'asc' },
    });

    const consumoTotalLts = riegos.reduce((acc, r) => acc + Number(r.rihri_vl || 0), 0);
    const totalRiegos = riegos.length;

    // Desglose por canteros
    const canteros = await prisma.tm_cante.findMany({
      where: { inver_id: targetInverId, deletedAt: null },
      include: { tm_culti: true },
      orderBy: { cante_id: 'asc' },
    });

    const riegosPorCantero = canteros.map((c) => {
      const litrosCantero = riegos
        .filter((r) => r.cante_id === c.cante_id)
        .reduce((acc, r) => acc + Number(r.rihri_vl || 0), 0);
      return {
        cantero: c.cante_nm,
        litros: Math.round(litrosCantero * 10) / 10,
        cultivo: c.tm_culti?.culti_nm || 'Sin cultivo',
      };
    });

    // 4. Clima promedio (TT_LECTU en tiempo real o TH_CLIMA consolidado)
    let temperaturaPromedio: number | null = null;
    let humedadPromedio: number | null = null;

    const lecturasClima = await prisma.tt_lectu.findMany({
      where: {
        lectu_fh: { gte: inicioDia, lte: finDia },
        tt_dispo: {
          OR: [{ inver_id: targetInverId }, { tm_cante: { inver_id: targetInverId } }],
          AND: [
            {
              OR: [
                { tm_tipod: { tipod_nm: { in: ['Sensor Ambiente', 'Sensor Temperatura', 'Sensor Humedad Relativa'] } } },
                { dispo_tg: { contains: 'Ambiente', mode: 'insensitive' } },
                { dispo_tg: { contains: 'DHT22', mode: 'insensitive' } },
              ],
            },
          ],
        },
      },
      include: {
        tt_dispo: { include: { tm_tipod: true } },
        tm_unidm: true,
      },
    });

    const tempLecturas = lecturasClima.filter(
      (l) =>
        l.unidm_id === 2 ||
        l.tm_unidm?.unidm_ab === '°C' ||
        l.tt_dispo?.tm_tipod?.tipod_nm?.toLowerCase().includes('temperatura')
    );
    const humLecturas = lecturasClima.filter(
      (l) =>
        (l.unidm_id === 1 ||
          l.tm_unidm?.unidm_ab === '%' ||
          l.tt_dispo?.tm_tipod?.tipod_nm?.toLowerCase().includes('humedad')) &&
        (l.tt_dispo?.tm_tipod?.tipod_nm === 'Sensor Ambiente' ||
          l.tt_dispo?.dispo_tg?.toLowerCase().includes('ambiente') ||
          l.tt_dispo?.dispo_tg?.toLowerCase().includes('dht22'))
    );

    if (tempLecturas.length > 0) {
      temperaturaPromedio =
        Math.round((tempLecturas.reduce((sum, l) => sum + Number(l.lectu_vl), 0) / tempLecturas.length) * 10) / 10;
    }
    if (humLecturas.length > 0) {
      humedadPromedio = Math.round(
        humLecturas.reduce((sum, l) => sum + Number(l.lectu_vl), 0) / humLecturas.length
      );
    }

    if (temperaturaPromedio === null || humedadPromedio === null) {
      const climas = await prisma.th_clima.findMany({
        where: {
          inver_id: targetInverId,
          OR: [
            { clima_fe: { gte: inicioDia, lte: finDia } },
            { clima_fe: { gte: inicioDiaUtc, lte: finDiaUtc } },
          ],
        },
        orderBy: { clima_fe: 'asc' },
      });
      const validTemp = climas.filter((c) => c.clima_te != null).map((c) => Number(c.clima_te));
      const validHum = climas.filter((c) => c.clima_hr != null).map((c) => Number(c.clima_hr));
      if (temperaturaPromedio === null && validTemp.length > 0) {
        temperaturaPromedio = Math.round((validTemp.reduce((a, b) => a + b, 0) / validTemp.length) * 10) / 10;
      }
      if (humedadPromedio === null && validHum.length > 0) {
        humedadPromedio = Math.round(validHum.reduce((a, b) => a + b, 0) / validHum.length);
      }
    }

    // 5. Alertas críticas del día (TT_ALERT)
    const alertas = await prisma.tt_alert.findMany({
      where: {
        alert_fd: { gte: inicioDia, lte: finDia },
        OR: [
          { tt_dispo: { tm_cante: { inver_id: targetInverId } } },
          { tt_dispo: { inver_id: targetInverId } },
        ],
      },
    });
    const totalAlertas = alertas.length;

    // 6. Buscar destinatarios (Admins e Ingenieros activos en TM_USUAR)
    const destinatarios = await prisma.tm_usuar.findMany({
      where: {
        usuar_est: 'activo',
        tm_roles: {
          roles_nm: { in: ['Administrador', 'Ingeniero'] },
        },
      },
      include: {
        tm_roles: true,
      },
    });

    const correos = destinatarios.map((u) => u.usuar_em).filter(Boolean);

    // 7. Construir plantilla HTML y enviar correo
    const htmlBody = generarPlantillaCierreDiario({
      fecha: fechaStr,
      invernaderoNombre,
      consumoTotalLts: Math.round(consumoTotalLts * 10) / 10,
      totalRiegos,
      totalAlertas,
      temperaturaPromedio,
      humedadPromedio,
      riegosPorCantero,
    });

    let emailsEnviados = false;
    if (correos.length > 0) {
      emailsEnviados = await enviarCorreoHTML(
        correos,
        `SAGRIH - Reporte Diario de Cierre (${fechaStr}) · ${invernaderoNombre}`,
        htmlBody
      );
    } else {
      console.warn('[CRON-CIERRE] No se encontraron destinatarios con rol Administrador o Ingeniero activos.');
    }

    // 8. Notificar por Telegram a los usuarios con Chat ID configurado
    let notificadosTelegram = 0;
    const mensajeTelegram =
      `📊 <b>SAGRIH - Cierre Diario de Operaciones (${fechaStr})</b>\n\n` +
      `El Resumen Ejecutivo del <b>${invernaderoNombre}</b> ha sido enviado a su correo electrónico.\n\n` +
      `💧 <b>Consumo hídrico:</b> ${Math.round(consumoTotalLts * 10) / 10} L\n` +
      `🌱 <b>Eventos de riego:</b> ${totalRiegos}\n` +
      `⚠️ <b>Alertas críticas:</b> ${totalAlertas}\n` +
      (temperaturaPromedio != null ? `🌡️ <b>Clima:</b> ${temperaturaPromedio} °C | ${humedadPromedio ?? '—'}% HR\n\n` : '\n') +
      `<i>Para visualizar las gráficas analíticas y descargar el PDF oficial, ingrese a la plataforma web.</i>`;

    for (const usuario of destinatarios) {
      if (usuario.usuar_ti) {
        const enviado = await enviarMensajeTelegram(usuario.usuar_ti, mensajeTelegram);
        if (enviado) notificadosTelegram++;
      }
    }

    console.log(
      `[CRON-CIERRE] Cierre completado: ${correos.length} correo(s) procesados (${emailsEnviados ? 'OK' : 'Simulado'}), ${notificadosTelegram} aviso(s) Telegram despachados.`
    );

    return {
      exito: true,
      fecha: fechaStr,
      invernadero: invernaderoNombre,
      consumoTotalLts,
      totalRiegos,
      totalAlertas,
      destinatariosEmail: correos.length,
      destinatariosTelegram: notificadosTelegram,
    };
  } catch (error) {
    console.error('[CRON-CIERRE] Error en Cron de Cierre Diario:', error);
    throw error;
  }
}

/**
 * Inicia el cron específico para el Cierre Diario (despacho a las 23:59 todos los días)
 */
export const iniciarCronCierreDiario = () => {
  cron.schedule('59 23 * * *', async () => {
    try {
      console.log('[CRON-CIERRE] Ejecutando despacho automático de Cierre Diario a las 23:59...');
      await ejecutarCierreDiarioAutomatico();
    } catch (error) {
      console.error('[CRON-CIERRE] Error en tarea programada de Cierre Diario:', error);
    }
  });
  console.log('[CRON] Programado Cierre Diario automático (Email + Telegram) a las 23:59.');
};

let watchdogEnEjecucion = false;

/**
 * Fail-Safe Activo: cancela lógicamente cualquier ciclo de riego en curso en TH_RIHRI
 * (RIHRI_FF = null o RIHRI_FF > ahora) del invernadero cuyo ESP32 superó los 2 minutos
 * sin conexión, asentando volumen proporcional, restableciendo actuadores en TT_DISPO,
 * creando la alerta en TT_ALERT y notificando por Telegram.
 */
async function cancelarRiegosActivosPorDesconexionEsp32(params: {
  inverId: string;
  inverNombre: string;
  fallbackDispoId: string;
  tipalCriticaId: number;
  ahora: Date;
}): Promise<number> {
  const { inverId, inverNombre, fallbackDispoId, tipalCriticaId, ahora } = params;
  const targetInverId = inverId !== 'GLOBAL' ? inverId : null;

  const estadoEsp32 = await consultarEstadoEsp32Invernadero(targetInverId);
  if (estadoEsp32.esp32Online) {
    return 0; // El controlador ESP32 del invernadero sigue reportando (<= 2 min)
  }

  const riegosActivos = await prisma.th_rihri.findMany({
    where: {
      OR: [{ rihri_ff: null }, { rihri_ff: { gt: ahora } }],
      ...(targetInverId ? { tm_cante: { is: { inver_id: targetInverId } } } : {}),
    },
    include: {
      tm_cante: {
        select: {
          cante_id: true,
          cante_nm: true,
          inver_id: true,
          tm_inver: { select: { inver_nm: true } },
        },
      },
    },
  });

  if (riegosActivos.length === 0) {
    return 0;
  }

  const pCaudal = await prisma.tp_param.findUnique({ where: { param_cl: 'RIEGO_CAUDAL_NOMINAL' } });
  const caudalParsed = parseFloat(pCaudal?.param_vl || '1.2');
  const caudalNominalLMin = Number.isFinite(caudalParsed) && caudalParsed > 0 ? caudalParsed : 1.2;

  let cancelados = 0;

  for (const riego of riegosActivos) {
    const inicioMs = riego.rihri_fi ? new Date(riego.rihri_fi).getTime() : ahora.getTime();
    const duracionMin = Math.max(0, (ahora.getTime() - inicioMs) / 60000);
    const litrosEstimados = Math.round(duracionMin * caudalNominalLMin * 100) / 100;

    // Resolver electroválvula o dispositivo asociado al cantero para vincular la alerta en TT_ALERT
    const valvulaCantero = await prisma.tt_dispo.findFirst({
      where: {
        cante_id: riego.cante_id,
        deletedAt: null,
        OR: [
          { tm_tipod: { tipod_nm: { contains: 'lvula', mode: 'insensitive' } } },
          { tipod_id: 4 },
        ],
      },
      select: { dispo_id: true },
    });
    const dispoCantero =
      valvulaCantero ??
      (await prisma.tt_dispo.findFirst({
        where: { cante_id: riego.cante_id, deletedAt: null },
        select: { dispo_id: true },
      }));
    const dispoAlertaId = dispoCantero?.dispo_id ?? fallbackDispoId;

    await prisma.$transaction(async (tx) => {
      // a) Cierre lógico en TH_RIHRI con RIHRI_FF actual y volumen proporcional
      await tx.th_rihri.update({
        where: { rihri_id: riego.rihri_id },
        data: {
          rihri_ff: ahora,
          rihri_vl: litrosEstimados,
        },
      });

      // b) Restablecer electroválvula(s) del cantero en TT_DISPO a 'Operativo'
      await tx.tt_dispo.updateMany({
        where: {
          cante_id: riego.cante_id,
          OR: [
            { tm_tipod: { tipod_nm: { contains: 'lvula', mode: 'insensitive' } } },
            { tipod_id: 4 },
          ],
        },
        data: { dispo_et: 'Operativo' },
      });

      // b2) Restablecer bomba(s) en TT_DISPO del invernadero si figuraban activas
      await tx.tt_dispo.updateMany({
        where: {
          deletedAt: null,
          tm_tipod: { tipod_nm: { contains: 'bomba', mode: 'insensitive' } },
          dispo_et: { in: ['Abierta', 'Encendida', 'Regando', 'Activa'] },
          ...(targetInverId
            ? { OR: [{ inver_id: targetInverId }, { tm_cante: { is: { inver_id: targetInverId } } }] }
            : {}),
        },
        data: { dispo_et: 'Operativo' },
      });

      // c) Registrar alerta en TT_ALERT con el mensaje exacto requerido
      await tx.tt_alert.create({
        data: {
          dispo_id: dispoAlertaId,
          tipal_id: tipalCriticaId,
          alert_ti: MENSAJE_ALERTA_RIEGO_CANCELADO_FAILSAFE,
          alert_fd: ahora,
          alert_ea: 'activa',
        },
      });
    });

    cancelados++;
    const inverLabel = riego.tm_cante?.tm_inver?.inver_nm || inverNombre || inverId;
    const canteLabel = riego.tm_cante?.cante_nm || riego.cante_id;
    console.warn(
      `[FAIL-SAFE][ACTIVO] Riego TH_RIHRI #${riego.rihri_id} cancelado en Cantero ${riego.cante_id} (${inverLabel}) por desconexión ESP32 > 2 min | Duración: ${duracionMin.toFixed(1)} min | Volumen estimado: ${litrosEstimados} L`,
    );

    // d) Notificar por Telegram sin interrumpir el ciclo del watchdog
    try {
      notificarCriticos(
        'Ciclo de riego cancelado (Fail-Safe)',
        `${MENSAJE_ALERTA_RIEGO_CANCELADO_FAILSAFE}\n\n` +
          `<b>Invernadero:</b> ${inverLabel}\n` +
          `<b>Cantero:</b> ${canteLabel} (${riego.cante_id})\n` +
          `<b>Duración hasta el corte:</b> ${duracionMin.toFixed(1)} min · <b>Volumen estimado:</b> ${litrosEstimados} L`,
      );
    } catch (tgErr: any) {
      console.error(
        `[FAIL-SAFE][TELEGRAM] Error enviando alerta de cancelación de riego #${riego.rihri_id}:`,
        tgErr?.message || tgErr,
      );
    }
  }

  // Si no queda ningún otro riego activo en el sistema, asegurar BOMBA_ACTIVA = 'false' en TP_PARAM
  const riegosRestantes = await prisma.th_rihri.count({
    where: { OR: [{ rihri_ff: null }, { rihri_ff: { gt: ahora } }] },
  });
  if (riegosRestantes === 0) {
    await prisma.tp_param.updateMany({
      where: { param_cl: 'BOMBA_ACTIVA', param_vl: 'true' },
      data: { param_vl: 'false', param_um: ahora },
    });
  }

  return cancelados;
}

/**
 * Watchdog de comunicación IoT escalonado (1 min = Reconectando / 2 min = Desconectado).
 * - Tramo 1 (60.000 ms < inactividad <= 120.000 ms): genera alerta amarilla ("ESP32 en estado: Reconectando") sin duplicar.
 * - Tramo 2 (inactividad > 120.000 ms): escala la alerta abierta de Reconectando a crítica roja
 *   ("Sensor Desconectado - Pérdida de comunicación") o la crea si no existía, y marca Desconectado en TT_DISPO.
 */
export async function verificarSensoresInactivos(): Promise<{ revisados: number; alertasCreadas: number }> {
  if (watchdogEnEjecucion) return { revisados: 0, alertasCreadas: 0 };
  watchdogEnEjecucion = true;

  const ahora = new Date();
  const ahoraMs = ahora.getTime();
  let revisados = 0;
  let alertasCreadas = 0;

  try {
    const sensores = await prisma.tt_dispo.findMany({
      where: {
        deletedAt: null,
        dispo_et: { notIn: ['Mantenimiento', 'En Falla', 'Inactivo'] },
        OR: [
          { tm_tipod: { tipod_nm: { contains: 'Sensor', mode: 'insensitive' } } },
          { tt_lectu: { some: {} } },
        ],
      },
      include: {
        tm_inver: { select: { inver_id: true, inver_nm: true } },
        tm_cante: {
          select: {
            cante_nm: true,
            inver_id: true,
            tm_inver: { select: { inver_id: true, inver_nm: true } },
          },
        },
        tt_lectu: {
          orderBy: { lectu_fh: 'desc' },
          take: 1,
          select: { lectu_fh: true },
        },
        tt_logco: {
          where: { logco_ev: 'online' },
          orderBy: { logco_fh: 'desc' },
          take: 1,
          select: { logco_fh: true },
        },
      },
    });

    revisados = sensores.length;
    if (revisados === 0) return { revisados, alertasCreadas };

    let tipalAdvertenciaCache: number | null = null;
    let tipalCriticaCache: number | null = null;
    const telegramReconexPorInver = new Set<string>();
    const telegramDesconPorInver = new Set<string>();
    const invernaderosDesconectadosTramo2 = new Map<string, { inverNombre: string; fallbackDispoId: string }>();

    for (const dispo of sensores) {
      const ultimaLecturaMs = dispo.tt_lectu[0]?.lectu_fh
        ? new Date(dispo.tt_lectu[0].lectu_fh).getTime()
        : 0;
      const ultimoOnlineMs = dispo.tt_logco[0]?.logco_fh
        ? new Date(dispo.tt_logco[0].logco_fh).getTime()
        : 0;
      const ultimoHeartbeatMemMs = getUltimoHeartbeatPorDispo(dispo.dispo_id) ?? 0;

      const ultimaActividadMs = Math.max(ultimaLecturaMs, ultimoOnlineMs, ultimoHeartbeatMemMs);
      if (ultimaActividadMs === 0) continue;

      const inactividadMs = ahoraMs - ultimaActividadMs;
      if (inactividadMs <= LIMITE_RECONECTANDO_MS) continue;

      const { nombreBase, sectorTxt } = formatearContextoDispo(dispo);
      const inverId = dispo.inver_id || dispo.tm_cante?.inver_id || 'GLOBAL';
      const inverNombre = dispo.tm_inver?.inver_nm || dispo.tm_cante?.tm_inver?.inver_nm || inverId;

      // Consultar alertas abiertas de comunicación para evitar duplicados entre ambos tramos
      const alertasComAbiertas = await prisma.tt_alert.findMany({
        where: {
          dispo_id: dispo.dispo_id,
          alert_ea: { in: ESTADOS_ALERTA_ABIERTOS },
          OR: [
            { alert_ti: { contains: PREFIJO_ALERTA_RECONECTANDO } },
            { alert_ti: { contains: PREFIJO_ALERTA_PERDIDA_COM } },
          ],
        },
        orderBy: { alert_id: 'desc' },
        select: { alert_id: true, alert_ti: true },
      });

      // ── Tramo 1: 1 min < inactividad <= 2 min -> Advertencia amarilla ("ESP32 en estado: Reconectando") ──
      if (inactividadMs <= LIMITE_INACTIVIDAD_SENSOR_MS) {
        if (alertasComAbiertas.length > 0) continue;

        if (tipalAdvertenciaCache === null) {
          tipalAdvertenciaCache = await resolverTipalIdPorSeveridad('advertencia');
        }

        const creada = await crearAlertaDesconexionDedup({
          dispoId: dispo.dispo_id,
          tipalId: tipalAdvertenciaCache,
          prefijo: PREFIJO_ALERTA_RECONECTANDO,
          mensaje: `${PREFIJO_ALERTA_RECONECTANDO} (${nombreBase}${sectorTxt} · > 1 min sin reporte).`,
          fecha: ahora,
          notificarTelegram: false,
        });
        if (creada) {
          alertasCreadas++;
          // Despachar Telegram UNA sola vez por transición del invernadero cuando pasa a Reconectando (1 min)
          if (!telegramReconexPorInver.has(inverId)) {
            telegramReconexPorInver.add(inverId);
            const yaNotificadoInver = await prisma.tt_alert.findFirst({
              where: {
                dispo_id: { not: dispo.dispo_id },
                alert_ea: { in: ESTADOS_ALERTA_ABIERTOS },
                alert_ti: { contains: PREFIJO_ALERTA_RECONECTANDO },
                tt_dispo: {
                  OR: [
                    { inver_id: inverId },
                    { tm_cante: { inver_id: inverId } },
                  ],
                },
              },
              select: { alert_id: true },
            });
            if (!yaNotificadoInver) {
              notificarRolesTelegram(
                ['Administrador', 'Ingeniero', 'Supervisor'],
                '⚠️',
                PREFIJO_ALERTA_RECONECTANDO,
                `<b>${inverNombre}</b> · ${nombreBase}${sectorTxt}\nEl controlador ESP32 no reporta hace más de 1 minuto.`,
              );
            }
          }
        }
        continue;
      }

      // ── Tramo 2: inactividad > 2 min -> Escalar a crítica roja ("Sensor Desconectado - Pérdida de comunicación") ──
      if (tipalCriticaCache === null) {
        tipalCriticaCache = await resolverTipalIdPorSeveridad('critica');
      }

      const minutosInactivo = Math.floor(inactividadMs / 60000);
      const mensajeCritico = `${PREFIJO_ALERTA_PERDIDA_COM}: ${nombreBase}${sectorTxt} (${minutosInactivo} min sin reportar).`.slice(0, 255);
      const detalleTelegram = `<b>${inverNombre}</b> · <b>${nombreBase}</b>${sectorTxt}\nSin telemetría ni heartbeat desde hace ${minutosInactivo} min (> 2 min).`;

      const alertaCriticaExistente = alertasComAbiertas.find((a) =>
        a.alert_ti?.includes(PREFIJO_ALERTA_PERDIDA_COM),
      );
      const alertasReconectando = alertasComAbiertas.filter((a) =>
        a.alert_ti?.includes(PREFIJO_ALERTA_RECONECTANDO),
      );

      let debeNotificarCritica = false;
      if (alertaCriticaExistente) {
        if (alertasReconectando.length > 0) {
          await prisma.tt_alert.updateMany({
            where: { alert_id: { in: alertasReconectando.map((a) => a.alert_id) } },
            data: { alert_ea: 'resuelta' },
          });
        }
      } else if (alertasReconectando.length > 0) {
        const [principal, ...duplicadas] = alertasReconectando;
        await prisma.tt_alert.update({
          where: { alert_id: principal.alert_id },
          data: {
            tipal_id: tipalCriticaCache,
            alert_ti: mensajeCritico,
            alert_fd: ahora,
            alert_ea: 'activa',
          },
        });
        if (duplicadas.length > 0) {
          await prisma.tt_alert.updateMany({
            where: { alert_id: { in: duplicadas.map((a) => a.alert_id) } },
            data: { alert_ea: 'resuelta' },
          });
        }
        alertasCreadas++;
        debeNotificarCritica = true;
        console.warn(`[WATCHDOG-IOT][ESCALADA] Alerta #${principal.alert_id} escalada a Crítica -> ${mensajeCritico}`);
      } else {
        const creada = await crearAlertaDesconexionDedup({
          dispoId: dispo.dispo_id,
          tipalId: tipalCriticaCache,
          prefijo: PREFIJO_ALERTA_PERDIDA_COM,
          mensaje: mensajeCritico,
          fecha: ahora,
          notificarTelegram: false,
        });
        if (creada) {
          alertasCreadas++;
          debeNotificarCritica = true;
        }
      }

      if (debeNotificarCritica && !telegramDesconPorInver.has(inverId)) {
        telegramDesconPorInver.add(inverId);
        const yaCriticaInver = await prisma.tt_alert.findFirst({
          where: {
            dispo_id: { not: dispo.dispo_id },
            alert_ea: { in: ESTADOS_ALERTA_ABIERTOS },
            alert_ti: { contains: PREFIJO_ALERTA_PERDIDA_COM },
            tt_dispo: {
              OR: [
                { inver_id: inverId },
                { tm_cante: { inver_id: inverId } },
              ],
            },
          },
          select: { alert_id: true },
        });
        if (!yaCriticaInver) {
          notificarCriticos(PREFIJO_ALERTA_PERDIDA_COM, detalleTelegram);
        }
      }

      await marcarEstadoConexionDispo(dispo.dispo_id, dispo.dispo_et, 'Desconectado', 'offline', ahora);

      if (!invernaderosDesconectadosTramo2.has(inverId)) {
        invernaderosDesconectadosTramo2.set(inverId, {
          inverNombre,
          fallbackDispoId: dispo.dispo_id,
        });
      }
    }

    // ── Fail-Safe Activo: cancelar riegos en curso en invernaderos cuyo ESP32 superó 2 min offline ──
    for (const [inverId, ctx] of invernaderosDesconectadosTramo2.entries()) {
      if (tipalCriticaCache === null) {
        tipalCriticaCache = await resolverTipalIdPorSeveridad('critica');
      }
      const cancelados = await cancelarRiegosActivosPorDesconexionEsp32({
        inverId,
        inverNombre: ctx.inverNombre,
        fallbackDispoId: ctx.fallbackDispoId,
        tipalCriticaId: tipalCriticaCache,
        ahora,
      });
      alertasCreadas += cancelados;
    }

    if (alertasCreadas > 0) {
      console.warn(`[WATCHDOG-IOT] ${alertasCreadas} evento(s) de alerta de comunicación procesado(s).`);
    }
  } catch (error) {
    console.error('Error en el watchdog escalonado de sensores inactivos (1m/2m):', error);
  } finally {
    watchdogEnEjecucion = false;
  }

  return { revisados, alertasCreadas };
}

export const startCronJobs = () => {
  // ─── Tarea de Rollup de Telemetría y Purga TTL (Todos los días a las 23:59) ───
  cron.schedule('59 23 * * *', async () => {
    try {
      await ejecutarRollupYPurga();
    } catch (error) {
      console.error('Error en Cron Job de limpieza:', error);
    }
  });
  console.log('[CRON] Programado Rollup de Telemetría y Purga TTL diario a las 23:59.');

  // ─── Tarea de Cierre Diario Automático (Email + Telegram a las 23:59) ─────────
  iniciarCronCierreDiario();

  // ─── Mantenimientos programados (TT_MANPR -> TH_MANTE) ───────────────────────
  const processScheduledMaintenance = async () => {
    try {
      const now = new Date();
      const pendingSchedules = await prisma.tt_manpr.findMany({
        where: {
          manpr_st: true,
          manpr_nx: {
            lte: now
          }
        }
      });

      for (const schedule of pendingSchedules) {
        // 1. Crear el registro en el historial de mantenimiento (th_mante)
        await prisma.th_mante.create({
          data: {
            mante_ta: schedule.manpr_ta,
            usuar_id: schedule.usuar_id,
            dispo_id: schedule.dispo_id,
            mante_ob: schedule.manpr_ob,
            mante_fe: now,
            mante_re: false
          }
        });

        // 1b. Alerta de categoría Mantenimiento
        const tipalMant = await prisma.tm_tipal.findFirst({ where: { tipal_nm: 'Mantenimiento' } });
        if (tipalMant) {
          const nuevaAlerta = await prisma.tt_alert.create({
            data: {
              tipal_id: tipalMant.tipal_id,
              alert_ti: `Mantenimiento programado: ${schedule.manpr_ta}`,
              alert_ea: 'activa',
              ...(schedule.dispo_id ? { dispo_id: schedule.dispo_id } : {}),
            },
          });
          notificarCriticos(
            'Mantenimiento programado',
            `Se generó la tarea de mantenimiento <b>${schedule.manpr_ta}</b>` +
              (schedule.dispo_id ? `\nDispositivo: <code>${schedule.dispo_id}</code>` : '') +
              (schedule.manpr_ob ? `\n${schedule.manpr_ob}` : ''),
            nuevaAlerta.alert_id,
          );
        }

        // 2. Calcular la próxima fecha
        const nextDate = new Date(schedule.manpr_nx);
        if (schedule.manpr_rp === 'semanal') {
          nextDate.setDate(nextDate.getDate() + 7);
        } else if (schedule.manpr_rp === 'mensual') {
          nextDate.setMonth(nextDate.getMonth() + 1);
        } else {
          await prisma.tt_manpr.update({
            where: { manpr_id: schedule.manpr_id },
            data: { manpr_st: false }
          });
          continue;
        }

        // 3. Actualizar la fecha del próximo mantenimiento
        await prisma.tt_manpr.update({
          where: { manpr_id: schedule.manpr_id },
          data: { manpr_nx: nextDate }
        });
        
        console.log(`Mantenimiento recurrente generado: ${schedule.manpr_ta}`);
      }
    } catch (error) {
      console.error('Error procesando mantenimientos programados (Cron):', error);
    }
  };

  // ─── Motor de alertas hídricas/térmicas (cada 60 s) ─────────────────────────
  const runMotorAlertas = async () => {
    try {
      const r = await evaluarAlertas();
      if (r.creadas > 0) {
        console.log(`[ALERTAS] Ciclo: ${r.creadas} creada(s), ${r.criticas} crítica(s), ${r.resueltas} resuelta(s).`);
      }
    } catch (error) {
      console.error('Error en el motor de evaluación de alertas:', error);
    }
  };

  // Ejecutar inmediatamente al iniciar el servidor
  processScheduledMaintenance();
  runMotorAlertas();
  verificarSensoresInactivos().catch(() => {});
  RiegoService.sincronizarValvulasVencidas().catch(() => {});
  RiegoService.verificarProgramasRiego().catch(() => {});

  // Y luego periódicamente
  setInterval(processScheduledMaintenance, 3600 * 1000);
  setInterval(runMotorAlertas, 60 * 1000);
  setInterval(() => {
    verificarSensoresInactivos().catch(() => {});
  }, 15 * 1000); // Watchdog escalonado (1 min Reconectando / 2 min Desconectado) cada 15s
  setInterval(() => {
    RiegoService.sincronizarValvulasVencidas().catch(() => {});
  }, 10 * 1000); // Sincronizar válvulas vencidas cada 10s
  setInterval(() => {
    RiegoService.verificarProgramasRiego().catch(() => {});
  }, 30 * 1000); // Evaluar programas de riego cada 30s

  console.log("Motor cron de mantenimientos inicializado.");
  console.log("Motor de evaluación de alertas hídricas/térmicas inicializado (cada 60s).");
  console.log("Watchdog de pérdida de comunicación IoT inicializado (1 min Reconectando / 2 min Desconectado, cada 15s).");
  console.log("Motor de sincronización de válvulas y programas de riego inicializado (cada 10s/30s).");
};

export const iniciarCronJobs = startCronJobs;
