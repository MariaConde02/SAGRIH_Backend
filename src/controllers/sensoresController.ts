import * as sensoresService from '../services/sensoresService.js';

export async function obtenerNivel(req, res) {
  try {
    const result = await sensoresService.obtenerNivelTanque();
    res.json(result);
  } catch (error) {
    console.error('Error al obtener datos del tanque:', error);
    res.status(500).json({ error: 'Error al obtener datos del tanque' });
  }
}

export async function obtenerAmbiente(req, res) {
  try {
    const result = await sensoresService.obtenerAmbiente();
    res.json(result);
  } catch (error) {
    console.error('Error al obtener datos ambientales:', error);
    res.status(500).json({ error: 'Error al obtener datos ambientales' });
  }
}

export async function insertarLecturas(req, res) {
  try {
    let lecturas = req.body?.lecturas || req.body;
    if (!lecturas) {
      return res.status(400).json({
        error: 'El cuerpo de la petición debe contener un arreglo de lecturas',
        insertadas: 0
      });
    }

    if (!Array.isArray(lecturas)) {
      lecturas = [lecturas];
    }

    if (lecturas.length === 0) {
      return res.status(400).json({
        error: 'El arreglo de lecturas no puede estar vacío',
        insertadas: 0
      });
    }

    const result = await sensoresService.insertarLecturas(lecturas);

    if (result.insertadas === 0 && (result.desconectadas ?? 0) === 0) {
      return res.status(400).json({
        error: 'No se insertaron lecturas: ninguna contiene un dispositivo válido registrado ni campos obligatorios válidos (dispo_id, lectu_vl numérico, unidm_id numérico)',
        insertadas: 0,
        desconectadas: 0,
        dbHost: result.dbHost
      });
    }

    res.status(201).json(result);
  } catch (error: any) {
    console.error('❌ [POST /api/sensores/lecturas] Fallo en controlador:');
    console.error(' - Código:', error?.code || 'SIN_CODIGO');
    console.error(' - Mensaje:', error?.message || error);
    if (error?.meta) {
      console.error(' - Metadatos Prisma:', JSON.stringify(error.meta));
    }

    // Violación de clave foránea (P2003): dispo_id no existe en TT_DISPO o unidm_id no existe en TM_UNIDM
    if (error?.code === 'P2003') {
      return res.status(400).json({
        error: 'Error de integridad referencial: el dispositivo (dispo_id) o la unidad de medida (unidm_id) no existen en la base de datos',
        code: error.code,
        meta: error.meta,
        insertadas: 0
      });
    }

    // Violación de restricción única (P2002)
    if (error?.code === 'P2002') {
      return res.status(400).json({
        error: 'Conflicto de clave única en la base de datos',
        code: error.code,
        meta: error.meta,
        insertadas: 0
      });
    }

    res.status(500).json({
      error: 'Error interno del servidor al persistir lecturas de sensores en base de datos',
      detalles: error?.message || 'Error desconocido',
      code: error?.code,
      insertadas: 0
    });
  }
}

export async function obtenerRed(req, res) {
  try {
    const result = await sensoresService.obtenerRed();
    res.json(result);
  } catch (error) {
    console.error('Error al obtener estado de red:', error);
    res.status(500).json({ error: 'Error al obtener estado de red' });
  }
}
