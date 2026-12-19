import cors from 'cors';
import type { RequestHandler } from 'express';
import { CSRF_HEADER, EXPECTED_USER_HEADER } from '../config/session';

export function browserCors(clientOrigin: string) {
    return cors({
        origin: (origin, done) => done(null, origin === clientOrigin),
        credentials: true,
        allowedHeaders: ['Content-Type', CSRF_HEADER, EXPECTED_USER_HEADER],
        exposedHeaders: ['Retry-After'],
    });
}

export function protectBrowserWrites(clientOrigin: string): RequestHandler {
    return (req, res, next) => {
        if (['GET', 'HEAD', 'OPTIONS'].includes(req.method) ||
            (req.get('Origin') === clientOrigin && req.get(CSRF_HEADER) === '1')) {
            next();
            return;
        }
        res.status(403).json({ message: 'Invalid request origin or missing CSRF header' });
    };
}
