import * as dashboardService from '../services/dashboardService.js';

export async function obtenerTendenciaAnual(req, res) {
  try {
    const result = await dashboardService.obtenerTendenciaAnual();
    res.json(result);
  } catch (error) {
    console.error('Error al obtener tendencia anual:', error);
    res.status(500).json({ error: 'Error al obtener tendencia anual' });
  }
}

export async function obtenerTendenciaMensual(req, res) {
  try {
    const result = await dashboardService.obtenerTendenciaMensual();
    res.json(result);
  } catch (error) {
    console.error('Error al obtener tendencia mensual:', error);
    res.status(500).json({ error: 'Error al obtener tendencia mensual' });
  }
}

export async function obtenerEficiencia(req, res) {
  try {
    const result = await dashboardService.obtenerEficiencia();
    res.json(result);
  } catch (error) {
    console.error('Error al obtener eficiencia:', error);
    res.status(500).json({ error: 'Error al obtener eficiencia' });
  }
}

export async function obtenerConsumoHoy(req, res) {
  try {
    const rawInver = req.query?.invernaderoId ?? req.query?.inver_id;
    const invernaderoId = typeof rawInver === 'string' && rawInver.trim().length > 0
      ? rawInver.trim()
      : undefined;
    const result = await dashboardService.obtenerConsumoHoy(invernaderoId);
    res.json(result);
  } catch (error) {
    console.error('Error al obtener consumo de hoy:', error);
    res.status(500).json({ error: 'Error al obtener consumo de hoy' });
  }
}
