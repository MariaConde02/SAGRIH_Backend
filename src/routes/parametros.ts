import { Router } from 'express';
import { prisma } from '../db/prismaClient.js';
import { authMiddleware, checkRole } from '../middleware/auth.js';
import { notificarCriticos } from '../services/telegramService.js';

const router = Router();
router.use(authMiddleware);

const STRUCTURE: any = {
  humedad: { minimoCritico: 'HUMEDAD_MIN_CRITICO', optimoInferior: 'HUMEDAD_OPTIMO_INFERIOR', optimoSuperior: 'HUMEDAD_OPTIMO_SUPERIOR' },
  riego: { duracionDefecto: 'RIEGO_DURACION_DEFECTO', caudalNominal: 'RIEGO_CAUDAL_NOMINAL', tiempoEntreRiegos: 'RIEGO_TIEMPO_ENTRE' },
  tanque: { capacidad: 'TANQUE_CAPACIDAD', alertaBaja: 'TANQUE_ALERTA_BAJA', alertaCritica: 'TANQUE_ALERTA_CRITICA' },
  comunicacion: { intervaloLectura: 'COMUNICACION_INTERVALO', timeoutSensor: 'COMUNICACION_TIMEOUT', reintentos: 'COMUNICACION_REINTENTOS' },
};

const DEFAULTS = {
  HUMEDAD_MIN_CRITICO: '35', HUMEDAD_OPTIMO_INFERIOR: '55', HUMEDAD_OPTIMO_SUPERIOR: '85',
  RIEGO_DURACION_DEFECTO: '10', RIEGO_CAUDAL_NOMINAL: '1.2', RIEGO_TIEMPO_ENTRE: '6',
  TANQUE_CAPACIDAD: '10000', TANQUE_ALERTA_BAJA: '20', TANQUE_ALERTA_CRITICA: '10',
  COMUNICACION_INTERVALO: '5', COMUNICACION_TIMEOUT: '30', COMUNICACION_REINTENTOS: '3',
};

function structure(flat: any) {
  const s: any = {};
  for (const [group, fields] of Object.entries(STRUCTURE)) {
    s[group] = {};
    for (const [key, cl] of Object.entries(fields as any)) {
      const raw = flat[cl as string];
      s[group][key] = raw !== undefined && raw !== null && raw !== '' ? Number(raw) : null;
    }
  }
  return s;
}

async function fetchStructuredParams() {
  const params = await prisma.tp_param.findMany({
    orderBy: { param_id: 'asc' },
  });
  const flat: any = {};
  for (const r of params) flat[r.param_cl] = r.param_vl;
  return structure(flat);
}

router.get('/', async (_req, res) => {
  try {
    res.set('Cache-Control', 'no-store');
    const data = await fetchStructuredParams();
    res.json(data);
  } catch (error: any) {
    console.error('Error al obtener parámetros:', error.message);
    res.status(500).json({ error: 'Error al obtener parámetros' });
  }
});

async function registrarAlertaTanqueCritico(mensaje: string): Promise<boolean> {
  try {
    const tipalCritica = await prisma.tm_tipal.findFirst({
      where: { tipal_nm: { in: ['crítica', 'critica'] } },
      select: { tipal_id: true },
    });
    if (!tipalCritica) return false;

    const sensorTanque = await prisma.tt_dispo.findFirst({
      where: { tm_tipod: { tipod_nm: 'Sensor Nivel Tanque' }, deletedAt: null },
      select: { dispo_id: true },
    });

    const titulo = mensaje.slice(0, 255);
    const yaExiste = await prisma.tt_alert.findFirst({
      where: {
        alert_ea: 'activa',
        alert_ti: titulo,
      },
      select: { alert_id: true },
    });
    if (yaExiste) return true;

    const nueva = await prisma.tt_alert.create({
      data: {
        tipal_id: tipalCritica.tipal_id,
        dispo_id: sensorTanque?.dispo_id ?? null,
        alert_ti: titulo,
        alert_ea: 'activa',
      },
      select: { alert_id: true },
    });
    notificarCriticos('Advertencia: Nivel de tanque crítico', titulo, nueva.alert_id);
    return true;
  } catch (err: any) {
    console.error('[TP_PARAM] Error registrando alerta crítica de tanque:', err?.message || err);
    return false;
  }
}

const actualizarParametrosHandler = async (req: any, res: any) => {
  try {
    const userId = req.user?.id ?? null;
    const flat: Record<string, string> = {};
    const numValues: Record<string, number> = {};

    for (const [group, fields] of Object.entries(req.body || {})) {
      if (!fields || typeof fields !== 'object') continue;
      for (const [key, value] of Object.entries(fields as any)) {
        const cl = STRUCTURE[group]?.[key];
        if (!cl) continue;
        const num = Number(value);
        if (value === '' || value === null || value === undefined || !Number.isFinite(num)) {
          return res.status(400).json({ error: `Valor numérico inválido para ${group}.${key}` });
        }
        if (num < 0) {
          return res.status(400).json({
            error: `No se permiten valores negativos en TP_PARAM (${group}.${key}: ${num}).`,
          });
        }
        flat[cl] = String(num);
        numValues[cl] = num;
      }
    }

    const entries = Object.entries(flat);
    if (entries.length === 0) {
      return res.status(400).json({ error: 'No se recibieron parámetros válidos para actualizar' });
    }

    // Validación estricta de capacidad/nivel de tanque: nunca puede ser 0 ni negativo
    if (numValues.TANQUE_CAPACIDAD !== undefined && numValues.TANQUE_CAPACIDAD <= 0) {
      await registrarAlertaTanqueCritico(
        'Advertencia: Nivel de tanque crítico — Se intentó configurar capacidad del tanque en 0 L.'
      );
      return res.status(400).json({
        error: 'La capacidad del tanque no puede ser 0 L ni negativa.',
        alertaCritica: true,
      });
    }

    // Detección de umbrales/capacidad de tanque peligrosamente bajos (< 100 L o < 10%)
    const alertasTanque: string[] = [];
    if (numValues.TANQUE_CAPACIDAD !== undefined && numValues.TANQUE_CAPACIDAD < 100) {
      alertasTanque.push(`capacidad configurada en ${numValues.TANQUE_CAPACIDAD} L (< 100 L)`);
    }
    if (numValues.TANQUE_ALERTA_CRITICA !== undefined && numValues.TANQUE_ALERTA_CRITICA < 10) {
      alertasTanque.push(`alerta crítica del tanque en ${numValues.TANQUE_ALERTA_CRITICA}% (< 10%)`);
    }
    if (numValues.TANQUE_ALERTA_BAJA !== undefined && numValues.TANQUE_ALERTA_BAJA < 10) {
      alertasTanque.push(`alerta baja del tanque en ${numValues.TANQUE_ALERTA_BAJA}% (< 10%)`);
    }

    const ahora = new Date();
    await prisma.$transaction(
      entries.map(([cl, vl]) =>
        prisma.tp_param.upsert({
          where: { param_cl: cl },
          update: { param_vl: vl, param_um: ahora, param_iu: userId },
          create: { param_cl: cl, param_vl: vl, param_um: ahora, param_iu: userId },
        })
      )
    );

    let alertaMsg: string | null = null;
    if (alertasTanque.length > 0) {
      alertaMsg = `Advertencia: Nivel de tanque crítico (${alertasTanque.join('; ')}).`;
      await registrarAlertaTanqueCritico(alertaMsg);
    }

    const updated = await fetchStructuredParams();
    res.json(alertaMsg ? { ...updated, alertaCritica: alertaMsg } : updated);
  } catch (error: any) {
    console.error('Error al actualizar parámetros:', error.message);
    res.status(500).json({ error: 'Error al actualizar parámetros en base de datos' });
  }
};

router.put('/', checkRole(['Administrador', 'Ingeniero', 'Supervisor']), actualizarParametrosHandler);
router.patch('/', checkRole(['Administrador', 'Ingeniero', 'Supervisor']), actualizarParametrosHandler);

router.post('/reset', checkRole(['Administrador', 'Ingeniero']), async (req: any, res) => {
  try {
    const userId = req.user?.id ?? null;
    const ahora = new Date();
    await prisma.$transaction(
      Object.entries(DEFAULTS).map(([cl, vl]) =>
        prisma.tp_param.upsert({
          where: { param_cl: cl },
          update: { param_vl: vl, param_um: ahora, param_iu: userId },
          create: { param_cl: cl, param_vl: vl, param_um: ahora, param_iu: userId },
        })
      )
    );
    const resetData = await fetchStructuredParams();
    res.json(resetData);
  } catch (error: any) {
    console.error('Error al restablecer parámetros:', error.message);
    res.status(500).json({ error: 'Error al restablecer parámetros' });
  }
});

export default router;
