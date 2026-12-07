import { Router } from 'express';
import { prisma } from '../db/prismaClient.js';
import { authMiddleware, checkRole } from '../middleware/auth.js';
import { notificarRolesTelegram } from '../services/telegramService.js';

async function verifyDeviceImpact(dispo: any, isDeleted: boolean, newState?: string) {
  const isOperative = !isDeleted && newState === 'Operativo';
  
  // Register an alert for the device failure/deletion itself
  if (!isOperative) {
    try {
      let tipalId = 1;
      const tipal = await prisma.tm_tipal.findFirst({ where: { tipal_nm: { contains: 'media', mode: 'insensitive' } } });
      if (tipal) tipalId = tipal.tipal_id;
      
      const actionStr = isDeleted ? 'eliminado' : (newState === 'En Falla' ? 'reportado con falla' : 'puesto en mantenimiento');
      
      await prisma.tt_alert.create({
        data: {
          dispo_id: dispo.dispo_id,
          tipal_id: tipalId,
          alert_ti: `Dispositivo ${dispo.dispo_id} ha sido ${actionStr}.`,
          alert_ea: 'activa'
        }
      });
    } catch (e) {
      console.error("Error creating device alert:", e);
    }
  }

  // We removed the early return if (isOperative) return null; so that we can evaluate if we need to reactivate a greenhouse.

  const tipod = await prisma.tm_tipod.findUnique({ where: { tipod_id: dispo.tipod_id } });
  if (!tipod) return null;
  const tName = tipod.tipod_nm.toLowerCase();

  let warningMsg = null;
  const reasonStr = isDeleted ? 'ha sido eliminado' : `está en ${newState ? newState.toLowerCase() : 'estado inoperativo'}`;

  if (tName.includes('controlador') || tName.includes('micro')) {
    if (dispo.inver_id) {
      const count = await prisma.tt_dispo.count({
        where: {
          inver_id: dispo.inver_id,
          dispo_id: { not: dispo.dispo_id },
          dispo_et: 'Operativo',
          deletedAt: null,
          tipod_id: dispo.tipod_id
        }
      });
      if (count === 0 && !isOperative) {
        await prisma.tm_inver.update({
          where: { inver_id: dispo.inver_id },
          data: { inver_est: 'inactivo' }
        });
        warningMsg = `Para que el invernadero opere debe tener un microcontrolador en buen estado y asignado.`;
      } else if (isOperative) {
        // If it's operative, make sure the greenhouse is active
        const prevInver = await prisma.tm_inver.findUnique({
          where: { inver_id: dispo.inver_id }
        });
        
        if (prevInver && prevInver.inver_est === 'inactivo') {
          await prisma.tm_inver.update({
            where: { inver_id: dispo.inver_id },
            data: { inver_est: 'activo' }
          });
          
          // Find the tipal_id for "info"
          const tipalInfo = await prisma.tm_tipal.findFirst({
            where: { tipal_nm: 'info' }
          });
          const tipalId = tipalInfo ? tipalInfo.tipal_id : 1;
          
          // Generate notification
          await prisma.tt_alert.create({
            data: {
              dispo_id: dispo.dispo_id,
              tipal_id: tipalId,
              alert_ti: `El invernadero ${prevInver.inver_nm || prevInver.inver_id} ha sido reactivado exitosamente tras asignar un microcontrolador operativo.`,
              alert_fd: new Date(),
              alert_ea: 'activa'
            }
          });
        }
      }
    }
  } else if (tName.includes('valvula') || tName.includes('válvula') || tName.includes('humedad')) {
    if (dispo.cante_id) {
      const count = await prisma.tt_dispo.count({
        where: {
          cante_id: dispo.cante_id,
          dispo_id: { not: dispo.dispo_id },
          dispo_et: 'Operativo',
          deletedAt: null,
          tipod_id: dispo.tipod_id
        }
      });
      if (count === 0 && !isOperative) {
        try {
          await prisma.tm_cante.update({
            where: { cante_id: dispo.cante_id },
            data: { cante_est: false } as any
          });
        } catch (e) {
          console.error("Error inactivando cantero:", e);
        }
        warningMsg = `El cantero ${dispo.cante_id} se ha desactivado porque el dispositivo ${dispo.dispo_id} ${reasonStr}. Asigne un reemplazo para que vuelva a estar operativo.`;
      } else if (isOperative) {
        try {
          await prisma.tm_cante.update({
            where: { cante_id: dispo.cante_id },
            data: { cante_est: true } as any
          });
        } catch (e) {}
      }
    }
  } else if (tName.includes('ambiente') || tName.includes('ambiental')) {
    if (dispo.inver_id) {
      const count = await prisma.tt_dispo.count({
        where: {
          inver_id: dispo.inver_id,
          dispo_id: { not: dispo.dispo_id },
          dispo_et: 'Operativo',
          deletedAt: null,
          tipod_id: dispo.tipod_id
        }
      });
      if (count === 0 && !isOperative) {
        warningMsg = `Advertencia: El sensor ambiental ${dispo.dispo_id} ${reasonStr}. El invernadero se ha quedado sin sensores ambientales operativos.`;
      }
    }
  }

  if (warningMsg) {
    try {
      let tipalIdCrit = 1;
      const tipalCrit = await prisma.tm_tipal.findFirst({ where: { tipal_nm: { contains: 'crítica', mode: 'insensitive' } } });
      if (tipalCrit) tipalIdCrit = tipalCrit.tipal_id;

      await prisma.tt_alert.create({
        data: {
          dispo_id: dispo.dispo_id,
          tipal_id: tipalIdCrit,
          alert_ti: warningMsg,
          alert_ea: 'activa'
        }
      });
    } catch (e) {
      console.error("Error creating warning alert:", e);
    }
  }

  return warningMsg;
}

const router = Router();
router.use(authMiddleware);

router.get('/', async (_req, res) => {
  try {
    const dispositivos = await prisma.tt_dispo.findMany({
      where: { deletedAt: null },
      include: {
        tm_tipod: true,
        tm_cante: true
      },
      orderBy: { dispo_id: 'asc' }
    });
    res.json(dispositivos.map(r => ({
      id: r.dispo_id,
      tipo: r.tm_tipod?.tipod_nm,
      tipoId: r.tipod_id,
      modelo: r.dispo_tg,
      asignacion: r.tm_cante?.cante_nm || 'Sin asignar',
      canteroId: r.cante_id,
      estado: r.dispo_et,
      invernaderoId: r.inver_id,
      simulado: r.dispo_sm,
    })));
  } catch (error: any) {
    console.error('Error al listar dispositivos:', error.message);
    res.status(500).json({ error: 'Error al listar dispositivos' });
  }
});

router.get('/tipos', async (_req, res) => {
  try {
    const tipos = await prisma.tm_tipod.findMany({
      orderBy: { tipod_id: 'asc' }
    });
    res.json(tipos.map(r => ({ id: r.tipod_id, nombre: r.tipod_nm })));
  } catch (error: any) {
    console.error('Error al listar tipos:', error.message);
    res.status(500).json({ error: 'Error al listar tipos' });
  }
});

// ─── Actuadores (Ventilador / Luces) — estado y override manual ──────────────
const ACTUADORES: Record<string, { dispoId: string; prefijo: 'VENT' | 'LUZ' }> = {
  'VENT-01': { dispoId: 'INV-01-VENT', prefijo: 'VENT' },
  'LUZ-01': { dispoId: 'INV-01-LUZ', prefijo: 'LUZ' },
};

async function estadoActuador(prefijo: 'VENT' | 'LUZ', dispoId: string) {
  const claves = [`${prefijo}_MODO`, `${prefijo}_ESTADO`, `${prefijo}_TEMP_ON`, `${prefijo}_TEMP_OFF`];
  const [dispo, filas] = await Promise.all([
    prisma.tt_dispo.findUnique({ where: { dispo_id: dispoId } }),
    prisma.tp_param.findMany({ where: { param_cl: { in: claves } } }),
  ]);
  const mapa = Object.fromEntries(filas.map(r => [r.param_cl, r.param_vl]));
  return {
    id: dispoId,
    tag: dispo?.dispo_tg ?? null,
    modo: (mapa[`${prefijo}_MODO`] || 'auto').toLowerCase(),
    estado: (mapa[`${prefijo}_ESTADO`] || 'off').toLowerCase() === 'on',
    umbralEncendido: parseFloat(mapa[`${prefijo}_TEMP_ON`] || '0') || 0,
    umbralApagado: parseFloat(mapa[`${prefijo}_TEMP_OFF`] || '0') || 0,
    operativo: !!dispo && dispo.dispo_et === 'Operativo' && !dispo.deletedAt,
  };
}

router.get('/actuadores', async (_req, res) => {
  try {
    const [ventilador, luz] = await Promise.all([
      estadoActuador('VENT', 'INV-01-VENT'),
      estadoActuador('LUZ', 'INV-01-LUZ'),
    ]);
    res.json({ ventilador, luz });
  } catch (error: any) {
    console.error('Error al leer actuadores:', error.message);
    res.status(500).json({ error: 'Error al leer actuadores' });
  }
});

router.post('/actuadores/:tag/estado', checkRole(['Administrador', 'Supervisor']), async (req, res) => {
  try {
    const { modo, estado } = req.body;
    const tag = String(req.params.tag || '').toUpperCase();
    const def = ACTUADORES[tag];
    if (!def) return res.status(404).json({ error: 'Actuador no encontrado' });
    if (modo !== 'auto' && modo !== 'manual') {
      return res.status(400).json({ error: "modo debe ser 'auto' o 'manual'" });
    }
    if (modo === 'manual' && typeof estado !== 'boolean') {
      return res.status(400).json({ error: 'estado (boolean) requerido en modo manual' });
    }

    const pref = def.prefijo;
    const ahora = new Date();
    await prisma.$transaction([
      prisma.tp_param.upsert({
        where: { param_cl: `${pref}_MODO` },
        update: { param_vl: modo, param_um: ahora },
        create: { param_cl: `${pref}_MODO`, param_vl: modo, param_ds: `Modo de control ${tag} (auto|manual)` },
      }),
      ...(modo === 'manual'
        ? [prisma.tp_param.upsert({
            where: { param_cl: `${pref}_ESTADO` },
            update: { param_vl: estado ? 'on' : 'off', param_um: ahora },
            create: { param_cl: `${pref}_ESTADO`, param_vl: estado ? 'on' : 'off', param_ds: `Estado actual ${tag} (on|off)` },
          })]
        : []),
    ]);

    await prisma.th_audit.create({
      data: {
        usuar_id: (req as any).user.id,
        audit_ac: 'Control de Actuador',
        audit_ds: `${tag} → modo ${modo}${modo === 'manual' ? ` (${estado ? 'ENCENDIDO' : 'APAGADO'})` : ' (control automático reanudado)'}`,
      },
    });

    // ── Push inmediato cuando se abandona el modo automático (Gestión por Excepción) ──
    if (modo === 'manual') {
      const quien = (req as any).user?.nombre ?? (req as any).user?.email ?? 'un operario';
      const estadoStr = estado ? '🟢 ENCENDIDO' : '🔴 APAGADO';
      notificarRolesTelegram(
        ['Administrador', 'Ingeniero'],
        '⚠️',
        `Modo manual activado en ${tag}`,
        `El actuador <b>${tag}</b> ha sido puesto en <b>modo manual</b> por <i>${quien}</i>.\n` +
        `Estado forzado: <b>${estadoStr}</b>.\n\n` +
        `El control automático está <b>suspendido</b> hasta que se restablezca el modo auto.`,
      );
    }

    res.json(await estadoActuador(pref, def.dispoId));
  } catch (error: any) {
    console.error('Error al cambiar estado del actuador:', error.message);
    res.status(500).json({ error: 'Error al cambiar estado del actuador' });
  }
});

router.get('/:id/lecturas', async (req, res) => {
  try {
    const lecturas = await prisma.tt_lectu.findMany({
      where: { dispo_id: req.params.id },
      include: {
        tm_unidm: true
      },
      orderBy: { lectu_fh: 'desc' },
      take: 100
    });
    res.json(lecturas.map(r => ({
      id: r.lectu_id,
      valor: r.lectu_vl,
      unidad: r.tm_unidm?.unidm_ab,
      fecha: r.lectu_fh
    })));
  } catch (error: any) {
    console.error('Error al listar lecturas:', error.message);
    res.status(500).json({ error: 'Error al listar lecturas' });
  }
});

router.post('/', checkRole(['Administrador', 'Ingeniero', 'Supervisor']), async (req, res) => {
  try {
    const { tipoId, modelo, canteroId, invernaderoId, estado, codigo, dispoId } = req.body;
    const parsedTipoId = Number(tipoId);
    if (!parsedTipoId || Number.isNaN(parsedTipoId)) {
      return res.status(400).json({ error: 'Tipo de dispositivo válido requerido (TIPOD_ID)' });
    }

    const invId = invernaderoId && String(invernaderoId).trim() !== '' ? String(invernaderoId).trim() : 'INV-MAESTRO';
    const rawCante = canteroId !== undefined ? canteroId : req.body?.cante_id;
    const canteId = rawCante !== null && rawCante !== undefined && String(rawCante).trim() !== ''
      ? String(rawCante).trim()
      : null;

    // Validar tipo existente en TM_TIPOD
    const tipod = await prisma.tm_tipod.findUnique({ where: { tipod_id: parsedTipoId } });
    if (!tipod) {
      return res.status(400).json({ error: `El tipo de dispositivo TIPOD_ID=${parsedTipoId} no existe.` });
    }

    // Si viene un cantero asignado, validar que exista (normalmente será null desde Crear Dispositivo)
    if (canteId !== null) {
      const canteroExiste = await prisma.tm_cante.findFirst({
        where: { cante_id: canteId, deletedAt: null },
        select: { cante_id: true },
      });
      if (!canteroExiste) {
        return res.status(404).json({ error: `El cantero "${canteId}" no existe.` });
      }
    }

    // Determinar prefijo automático
    let prefix = "D";
    const nm = tipod.tipod_nm.toLowerCase();
    if (nm.includes('valvula') || nm.includes('válvula')) prefix = "V";
    else if (nm.includes('humedad') || nm.includes('suelo')) prefix = "H";
    else if (nm.includes('ambiente') || nm.includes('ambiental')) prefix = "AMB";
    else if (nm.includes('controlador') || nm.includes('micro')) prefix = "CTRL";
    else if (nm.includes('tanque') || nm.includes('nivel')) prefix = "TANK";

    // Generar DISPO_ID evitando colisiones incluso si existen registros previos o eliminados lógicamente
    let newId = (codigo || dispoId) ? String(codigo || dispoId).trim() : '';
    if (!newId) {
      const basePrefix = `${invId}-${prefix}`;
      const existentes = await prisma.tt_dispo.findMany({
        where: { dispo_id: { startsWith: basePrefix } },
        select: { dispo_id: true },
      });
      let maxNum = 0;
      for (const e of existentes) {
        const suffix = e.dispo_id.slice(basePrefix.length);
        const n = parseInt(suffix, 10);
        if (!Number.isNaN(n) && n > maxNum) maxNum = n;
      }
      newId = `${basePrefix}${maxNum + 1}`;
    }

    const createdDispo = await prisma.tt_dispo.create({
      data: {
        dispo_id: newId,
        dispo_tg: modelo ? String(modelo).trim() : null,
        tipod_id: parsedTipoId,
        cante_id: canteId,
        inver_id: invId,
        dispo_et: estado || 'Operativo'
      },
      include: { tm_tipod: true, tm_cante: true }
    });

    const warning = await verifyDeviceImpact(createdDispo, false, createdDispo.dispo_et || undefined);

    await prisma.th_audit.create({
      data: {
        usuar_id: req.user.id,
        audit_ac: 'Alta de Hardware',
        audit_ds: `Dispositivo ${newId} (Tipo: ${tipod.tipod_nm}, Modelo: ${modelo || 'N/A'}) registrado en ${invId}. Cantero: ${canteId || 'Sin asignar (null)'}`
      }
    });

    res.status(201).json({
      id: newId,
      dispositivo: {
        id: createdDispo.dispo_id,
        tipo: createdDispo.tm_tipod?.tipod_nm,
        tipoId: createdDispo.tipod_id,
        modelo: createdDispo.dispo_tg,
        asignacion: createdDispo.tm_cante?.cante_nm || 'Sin asignar',
        canteroId: createdDispo.cante_id,
        estado: createdDispo.dispo_et,
        invernaderoId: createdDispo.inver_id,
        simulado: createdDispo.dispo_sm,
      },
      warning,
    });
  } catch (error: any) {
    console.error('Error al crear dispositivo:', error.message);
    if (error?.code === 'P2002') {
      return res.status(409).json({ error: 'Ya existe un dispositivo con ese identificador.' });
    }
    res.status(500).json({ error: 'Error al crear dispositivo' });
  }
});

router.patch('/:id/asignacion', checkRole(['Administrador', 'Ingeniero', 'Supervisor']), async (req, res) => {
  try {
    const dispoId = String(req.params.id || '').trim();
    const rawCanteroId = req.body?.canteroId !== undefined ? req.body.canteroId : req.body?.cante_id;
    const targetCanteroId =
      rawCanteroId === null || rawCanteroId === undefined || String(rawCanteroId).trim() === ''
        ? null
        : String(rawCanteroId).trim();

    const actual = await prisma.tt_dispo.findFirst({
      where: { dispo_id: dispoId, deletedAt: null },
      include: { tm_tipod: true, tm_cante: true },
    });

    if (!actual) {
      return res.status(404).json({ error: `Dispositivo "${dispoId}" no encontrado.` });
    }

    let canteroDestino: { cante_id: string; cante_nm: string; inver_id: string | null } | null = null;
    if (targetCanteroId !== null) {
      canteroDestino = await prisma.tm_cante.findFirst({
        where: { cante_id: targetCanteroId, deletedAt: null },
        select: { cante_id: true, cante_nm: true, inver_id: true },
      });
      if (!canteroDestino) {
        return res.status(404).json({ error: `El cantero destino "${targetCanteroId}" no existe o fue eliminado.` });
      }
    }

    const origenDesc = actual.tm_cante
      ? `${actual.tm_cante.cante_nm} (${actual.cante_id})`
      : actual.cante_id || 'Sin asignar';
    const destinoDesc = canteroDestino
      ? `${canteroDestino.cante_nm} (${canteroDestino.cante_id})`
      : 'Sin asignar';

    const actualizado = await prisma.$transaction(async (tx) => {
      const updated = await tx.tt_dispo.update({
        where: { dispo_id: dispoId },
        data: {
          cante_id: targetCanteroId,
          inver_id: canteroDestino?.inver_id ?? actual.inver_id,
        },
        include: { tm_tipod: true, tm_cante: true },
      });

      await tx.th_audit.create({
        data: {
          usuar_id: req.user?.id ?? null,
          audit_ac: 'Configuración de Sensores',
          audit_ds: `Dispositivo ${dispoId} reasignado en TT_DISPO.CANTE_ID: ${origenDesc} -> ${destinoDesc}`,
        },
      });

      return updated;
    });

    res.json({
      dispositivo: {
        id: actualizado.dispo_id,
        tipo: actualizado.tm_tipod?.tipod_nm,
        tipoId: actualizado.tipod_id,
        modelo: actualizado.dispo_tg,
        asignacion: actualizado.tm_cante?.cante_nm || 'Sin asignar',
        canteroId: actualizado.cante_id,
        estado: actualizado.dispo_et,
        invernaderoId: actualizado.inver_id,
        simulado: actualizado.dispo_sm,
      },
      mensaje: `Sensor ${dispoId} ${targetCanteroId ? `asignado a ${destinoDesc}` : 'dejado sin cantero asignado'}.`,
    });
  } catch (error: any) {
    console.error('Error al reasignar dispositivo en TT_DISPO:', error.message);
    res.status(500).json({ error: 'Error al actualizar la asignación del dispositivo' });
  }
});

router.put('/:id', checkRole(['Administrador', 'Ingeniero', 'Supervisor']), async (req, res) => {
  try {
    const { tipoId, modelo, canteroId, estado, invernaderoId } = req.body;
    
    const dispo = await prisma.tt_dispo.update({
      where: { dispo_id: req.params.id },
      data: {
        tipod_id: tipoId !== undefined ? Number(tipoId) : undefined,
        dispo_tg: modelo !== undefined ? modelo : undefined,
        cante_id: canteroId !== undefined ? (canteroId || null) : undefined,
        dispo_et: estado !== undefined ? estado : undefined,
        inver_id: invernaderoId !== undefined ? invernaderoId : undefined
      }
    });
    
    const warning = await verifyDeviceImpact(dispo, false, dispo.dispo_et || undefined);
    
    res.json({ message: 'Dispositivo actualizado', warning });
  } catch (error: any) {
    console.error('Error al actualizar dispositivo:', error.message);
    res.status(500).json({ error: 'Error al actualizar dispositivo' });
  }
});

router.delete('/:id', checkRole(['Administrador']), async (req, res) => {
  try {
    // Verificación de dependencias de seguridad (programas activos)
    const dispo = await prisma.tt_dispo.findUnique({
      where: { dispo_id: req.params.id },
      include: { tm_cante: { include: { tt_progr: { where: { progr_at: true } } } } }
    });

    if (dispo?.cante_id && dispo.tm_cante && dispo.tm_cante.tt_progr.length > 0) {
      return res.status(403).json({ error: 'Operación denegada. Este dispositivo está asignado a un cantero con programas de riego activos. Por favor, detenga o reasigne los programas primero.' });
    }

    const dispoDeleted = await prisma.tt_dispo.update({
      where: { dispo_id: req.params.id },
      data: { deletedAt: new Date() }
    });

    await prisma.th_audit.create({
      data: {
        usuar_id: req.user.id,
        audit_ac: 'Baja de Hardware',
        audit_ds: `Dispositivo ${req.params.id} dado de baja (eliminación lógica)`
      }
    });

    const warning = await verifyDeviceImpact(dispoDeleted, true);

    res.json({ success: true, warning });
  } catch (error: any) {
    if (error.code === 'P2025') {
       return res.json({ success: true }); // already deleted
    }
    console.error('Error al eliminar dispositivo:', error.message);
    res.status(500).json({ error: 'Error al eliminar dispositivo' });
  }
});

export default router;
