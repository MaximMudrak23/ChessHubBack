import type { Request, Response, NextFunction } from 'express';
import { EXPECTED_USER_HEADER } from '../config/session';
import { findActiveSession } from '../services/session.service';
import { getSessionId } from '../utils/sessionCookie';

export interface AuthRequest extends Request {
    userId?: string;
}

export async function authMiddleware(req: AuthRequest, res: Response, next: NextFunction) {
    res.setHeader('Cache-Control', 'no-store');
    const id = getSessionId(req.headers.cookie);
    if (!id) {
        res.status(401).json({ message: 'Unauthorized' });
        return;
    }

    try {
        const session = await findActiveSession(id);
        const expectedUser = req.get(EXPECTED_USER_HEADER);
        if (!session || (expectedUser && expectedUser !== String(session.userId))) {
            res.status(401).json({ message: 'Unauthorized' });
            return;
        }

        req.userId = String(session.userId);
        next();
    } catch {
        res.status(503).json({ message: 'Session check unavailable' });
    }
}
