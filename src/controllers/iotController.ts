import type { Request, Response } from 'express';
import { consultarEstadoEsp32Invernadero } from '../services/iotFailSafeService.js';

/**
 * GET /api/iot/status?invernaderoId=...
 * Devuelve el último timestamp real (max LECTU_FH en TT_LECTU) asociado a dispositivos
 * del invernadero activo sin filtrar por ventana de vigencia de 2 minutos.
 */
export async function obtenerEstadoIot(req: Request, res: Response) {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const rawInverId = req.query?.invernaderoId ?? req.query?.inver_id;
    const targetInverId =
      typeof rawInverId === 'string' && rawInverId.trim().length > 0
        ? rawInverId.trim()
        : undefined;

    const resultado = await consultarEstadoEsp32Invernadero(targetInverId);

    return res.status(200).json({
      ultimo_heartbeat: resultado.ultimoHeartbeat ? resultado.ultimoHeartbeat.toISOString() : null,
      estado: resultado.estado,
    });
  } catch (error: any) {
    console.error('[GET /api/iot/status] Error consultando último heartbeat:', error?.message || error);
    return res.status(500).json({ error: 'Error al consultar estado IoT del invernadero' });
  }
}
