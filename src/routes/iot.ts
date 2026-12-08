import { Router } from 'express';
import { authMiddleware } from '../middleware/auth.js';
import { obtenerEstadoIot } from '../controllers/iotController.js';

const router = Router();
router.use(authMiddleware);

router.get('/status', obtenerEstadoIot);

export default router;
