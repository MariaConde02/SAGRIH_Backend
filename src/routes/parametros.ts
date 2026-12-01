import { Router } from 'express';
import { prisma } from '../db/prismaClient.js';
import { authMiddleware, checkRole, verificarPermiso } from '../middleware/auth.js';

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

const actualizarParametrosHandler = async (req: any, res: any) => {
  try {
    const userId = req.user?.id ?? null;
    const flat: Record<string, string> = {};

    for (const [group, fields] of Object.entries(req.body || {})) {
      if (!fields || typeof fields !== 'object') continue;
      for (const [key, value] of Object.entries(fields as any)) {
        const cl = STRUCTURE[group]?.[key];
        if (!cl) continue;
        const num = Number(value);
        if (value === '' || value === null || value === undefined || !Number.isFinite(num)) {
          return res.status(400).json({ error: `Valor numérico inválido para ${group}.${key}` });
        }
        flat[cl] = String(num);
      }
    }

    const entries = Object.entries(flat);
    if (entries.length === 0) {
      return res.status(400).json({ error: 'No se recibieron parámetros válidos para actualizar' });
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

    const updated = await fetchStructuredParams();
    res.json(updated);
  } catch (error: any) {
    console.error('Error al actualizar parámetros:', error.message);
    res.status(500).json({ error: 'Error al actualizar parámetros en base de datos' });
  }
};

router.put('/', checkRole(['Administrador', 'Supervisor']), verificarPermiso('parametros.configurar'), actualizarParametrosHandler);
router.patch('/', checkRole(['Administrador', 'Supervisor']), verificarPermiso('parametros.configurar'), actualizarParametrosHandler);

router.post('/reset', checkRole(['Administrador']), async (req: any, res) => {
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
