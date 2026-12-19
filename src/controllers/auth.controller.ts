import { Request, Response } from 'express';
import { AuthRequest } from '../middleware/auth.middleware';
import { authService } from '../services/auth.service';
import { userService } from '../services/user.service';
import { parseLogin } from '../utils/login';

import { clearSessionCookie, getSessionId, setSessionCookie } from '../utils/sessionCookie';
import { EXPECTED_USER_HEADER } from '../config/session';
import { findActiveSession, listActiveSessions, revokeSession, revokeUserSessions } from '../services/session.service';
import { disconnectSession, disconnectUserSessions, publishSessionChange } from '../socket/socket';
import { describeSessionDevice } from '../utils/sessionDevice';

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
            const userId = await revokeSession(id);
            disconnectSession(id);
            if (userId) publishSessionChange(userId);
        }
        clearSessionCookie(res);
        return res.sendStatus(204);
    } catch {
        return res.status(500).json({ message: 'Unable to end the session' });
    }
}

export async function listSessions(req: AuthRequest, res: Response) {
    const userId = req.userId;
    if (!userId) return res.status(401).json({ message: 'Unauthorized' });

    try {
        const sessions = await listActiveSessions(userId, getSessionId(req.headers.cookie));
        return res.json({ sessions });
    } catch {
        return res.status(500).json({ message: 'Unable to load active sessions' });
    }
}

export async function logoutAll(req: AuthRequest, res: Response) {
    const userId = req.userId;
    if (!userId) return res.status(401).json({ message: 'Unauthorized' });

    try {
        await revokeUserSessions(userId);
        disconnectUserSessions(userId);
        clearSessionCookie(res);
        return res.sendStatus(204);
    } catch {
        return res.status(500).json({ message: 'Unable to sign out of all devices' });
    }
}

function isNonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && value.trim().length > 0;
}

function publishSignIn(userId: string, previousId: string | null, previousUserId: string | null) {
    if (previousId) disconnectSession(previousId);
    if (previousUserId && previousUserId !== userId) publishSessionChange(previousUserId);
    publishSessionChange(userId);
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
        const device = describeSessionDevice(req.get('User-Agent'));
        const result = await authService.register(login, password, key.trim(), device, previousId ?? undefined);

        publishSignIn(String(result.user.id), previousId, result.session.previousUserId);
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
        const device = describeSessionDevice(req.get('User-Agent'));
        const result = await authService.login(login, password, device, previousId ?? undefined);

        publishSignIn(String(result.user.id), previousId, result.session.previousUserId);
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
