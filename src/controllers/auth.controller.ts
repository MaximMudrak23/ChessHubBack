import { Request, Response } from 'express';
import { AuthRequest } from '../middleware/auth.middleware';
import { authService } from '../services/auth.service';
import { userService } from '../services/user.service';
import { parseLogin } from '../utils/login';

import { clearSessionCookie, getSessionId, setSessionCookie } from '../utils/sessionCookie';
import { EXPECTED_USER_HEADER } from '../config/session';
import { findActiveSession, revokeSession } from '../services/session.service';
import { disconnectSession } from '../socket/socket';

export async function logout(req: Request, res: Response) {
    try {
        const id = getSessionId(req.headers.cookie);
        const expectedUser = req.get(EXPECTED_USER_HEADER);
        if (id && expectedUser) {
            const session = await findActiveSession(id);
            if (session && String(session.userId) !== expectedUser) {
                return res.status(401).json({ message: 'Unauthorized' });
            }
        }
        if (id) {
            await revokeSession(id);
            disconnectSession(id);
        }
        clearSessionCookie(res);
        return res.sendStatus(204);
    } catch {
        return res.status(500).json({ message: 'Unable to end the session' });
    }
}

function isNonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && value.trim().length > 0;
}

export async function register(req: Request, res: Response) {
    try {
        const { login: value, password, key } = req.body ?? {};
        const login = parseLogin(value);

        if (!login || typeof password !== 'string' || !password.trim() ||
            Buffer.byteLength(password, 'utf8') > 72 || !isNonEmptyString(key)) {
            return res.status(400).json({
                message: 'Enter a login (3–24 letters, digits or underscores), a password up to 72 bytes and an invite key',
            });
        }

        const previousId = getSessionId(req.headers.cookie);
        const result = await authService.register(login, password, key.trim(), previousId ?? undefined);

        if (previousId) disconnectSession(previousId);
        setSessionCookie(res, result.session);
        return res.status(201).json({
            message: 'User created',
            user: result.user,
        });
    } catch (error: any) {
        if (error.message === 'INVALID KEY') {
            return res.status(400).json({ message: 'Invalid invite key' });
        }
        if (error.code === 11000 && error.keyPattern?.login === 1) {
            return res.status(409).json({ message: 'Login already taken' });
        }

        return res.status(500).json({ message: 'Server error' });
    }
}

export async function login(req: Request, res: Response) {
    try {
        const { login: value, password } = req.body ?? {};
        const login = parseLogin(value);

        if (!login || typeof password !== 'string' || !password) {
            return res.status(400).json({
                message: 'Enter a valid login and password',
            });
        }

        const previousId = getSessionId(req.headers.cookie);
        const result = await authService.login(login, password, previousId ?? undefined);

        if (previousId) disconnectSession(previousId);
        setSessionCookie(res, result.session);
        return res.status(200).json({
            message: 'Login success',
            user: result.user,
        });
    } catch (error: any) {
        if (error.message === 'INVALID CREDENTIALS') {
            return res.status(401).json({ message: 'Invalid login or password' });
        }

        return res.status(500).json({ message: 'Server error' });
    }
}

export async function me(req: AuthRequest, res: Response) {
    try {
        const existingUserID = req.userId;

        if (!existingUserID) {
            return res.status(401).json({
                message: 'Unauthorized',
            });
        }

        const existingUser = await userService.getUserService(existingUserID);

        return res.status(200).json({
            user: existingUser,
        });
    } catch (error: any) {
        console.log('Me error:', error);

        if (error.message === 'USER NOT FOUND') {
            return res.status(404).json({ message: 'User not found' });
        }

        return res.status(500).json({
            message: 'Server error',
        });
    }
}
