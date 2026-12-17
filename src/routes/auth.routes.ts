import { Router } from 'express';
import { register, login, logout, me } from '../controllers/auth.controller';
import { authMiddleware } from '../middleware/auth.middleware';

const router = Router();

router.use((_, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
});

router.get('/me', authMiddleware, me);

router.post('/login', login);
router.post('/logout', logout);
router.post('/register', register);

export default router;
