import { Router } from 'express';
import { register, login, logout, logoutAll, listSessions, me } from '../controllers/auth.controller';
import { authMiddleware } from '../middleware/auth.middleware';
import { limitAccountSessionReads, limitSessionReads } from '../middleware/sessionReadLimit.middleware';

const router = Router();

router.use((_, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
});

router.get('/me', authMiddleware, me);
router.get('/sessions', limitSessionReads, authMiddleware, limitAccountSessionReads, listSessions);

router.post('/login', login);
router.post('/logout', logout);
router.post('/logout-all', authMiddleware, logoutAll);
router.post('/register', register);

export default router;
