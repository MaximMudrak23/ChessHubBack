import type { Response } from 'express';
import { hashSessionSecret } from '../services/session.service';

function cookieName() {
    return process.env.NODE_ENV === 'production' ? '__Host-chesshub_session' : 'chesshub_session';
}

function cookieOptions() {
    return {
        httpOnly: true,
        secure: process.env.NODE_ENV === 'production',
        sameSite: 'lax' as const,
        path: '/',
    };
}

export function getSessionId(header: string | undefined) {
    const prefix = `${cookieName()}=`;
    const cookies = header?.split(';').map(part => part.trim()).filter(part => part.startsWith(prefix));
    if (cookies?.length !== 1) return null;
    const secret = cookies[0].slice(prefix.length);
    return /^[A-Za-z0-9_-]{43}$/.test(secret) ? hashSessionSecret(secret) : null;
}

export function setSessionCookie(res: Response, session: { secret: string; expiresAt: Date }) {
    res.cookie(cookieName(), session.secret, { ...cookieOptions(), expires: session.expiresAt });
}

export function clearSessionCookie(res: Response) {
    res.clearCookie(cookieName(), cookieOptions());
}
