import type { Request, Response } from 'express';
import { prisma } from '../db/prismaClient.js';

/**
 * GET /api/iot/status?invernaderoId=...
 * Devuelve el último timestamp real (max LECTU_FH en TT_LECTU) asociado a dispositivos
 * del invernadero activo sin filtrar por ventana de vigencia de 2 minutos.
 */
export async function obtenerEstadoIot(req: Request, res: Response) {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const rawInverId = req.query?.invernaderoId ?? req.query?.inver_id;
    let targetInverId = typeof rawInverId === 'string' && rawInverId.trim().length > 0
      ? rawInverId.trim()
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
      return res.status(200).json({
        ultimo_heartbeat: null,
        estado: 'SIN_DATOS',
      });
    }

    const elapsedMs = Math.max(0, Date.now() - maxFecha.getTime());
    const estado =
      elapsedMs < 60_000
        ? 'ONLINE'
        : elapsedMs <= 120_000
          ? 'RECONECTANDO'
          : 'DESCONECTADO';

    return res.status(200).json({
      ultimo_heartbeat: maxFecha.toISOString(),
      estado,
    });
  } catch (error: any) {
    console.error('[GET /api/iot/status] Error consultando último heartbeat:', error?.message || error);
    return res.status(500).json({ error: 'Error al consultar estado IoT del invernadero' });
  }
}
