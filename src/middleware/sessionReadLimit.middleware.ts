import type { NextFunction, Request, Response } from 'express';
import type { AuthRequest } from './auth.middleware';

const WINDOW_MS = 10_000;
const MAX_PER_ACCOUNT = 12;
const MAX_PER_IP = 60;
const MAX_TOTAL = 120;
const requests = new Map<string, number>();
let resetsAt = 0;

function allow(res: Response, limits: [key: string, maximum: number][]) {
    const now = Date.now();
    if (now >= resetsAt) {
        requests.clear();
        resetsAt = now + WINDOW_MS;
    }

    if (limits.some(([key, maximum]) => (requests.get(key) ?? 0) >= maximum)) {
        res.setHeader('Retry-After', Math.ceil((resetsAt - now) / 1000));
        res.status(429).json({ message: 'Too many requests for active sessions' });
        return false;
    }

    for (const [key] of limits) {
        requests.set(key, (requests.get(key) ?? 0) + 1);
    }
    return true;
}

export function limitSessionReads(req: Request, res: Response, next: NextFunction) {
    const address = req.ip ?? req.socket.remoteAddress ?? 'unknown';
    if (allow(res, [['total', MAX_TOTAL], [`ip:${address}`, MAX_PER_IP]])) next();
}

export function limitAccountSessionReads(req: AuthRequest, res: Response, next: NextFunction) {
    if (!req.userId) {
        res.status(401).json({ message: 'Unauthorized' });
        return;
    }
    if (allow(res, [[`account:${req.userId}`, MAX_PER_ACCOUNT]])) next();
}
