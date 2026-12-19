import { createHash, randomBytes } from 'node:crypto';
import type { ClientSession, Types } from 'mongoose';
import { SessionModel } from '../models/Session.model';
import { UserModel } from '../models/User.model';

export const SESSION_MAX_AGE = 7 * 24 * 60 * 60 * 1000;

type SessionOptions = {
    device: string;
    previousId?: string;
    transaction?: ClientSession;
};

export async function issueSession(userId: Types.ObjectId, { device, previousId, transaction }: SessionOptions) {
    const secret = randomBytes(32).toString('base64url');
    const createdAt = new Date();
    const expiresAt = new Date(createdAt.getTime() + SESSION_MAX_AGE);
    await new SessionModel({ _id: hashSessionSecret(secret), userId, device, createdAt, expiresAt }).save({ session: transaction });
    const previousUserId = previousId ? await revokeSession(previousId, transaction) : null;
    return { secret, expiresAt, previousUserId };
}

export function hashSessionSecret(secret: string) {
    return createHash('sha256').update(secret).digest('hex');
}

export async function findActiveSession(id: string) {
    const session = await SessionModel.findOne({ _id: id, expiresAt: { $gt: new Date() } }).lean();
    if (!session || !await UserModel.exists({ _id: session.userId }) || session.expiresAt.getTime() <= Date.now()) {
        return null;
    }
    return session;
}

export async function revokeSession(id: string, transaction?: ClientSession) {
    const session = await SessionModel.findOneAndDelete({ _id: id }, { session: transaction })
        .select('userId').lean();
    return session ? String(session.userId) : null;
}

export async function listActiveSessions(userId: string, currentId: string | null) {
    const sessions = await SessionModel.find({ userId, expiresAt: { $gt: new Date() } })
        .select('_id device createdAt expiresAt')
        .sort({ expiresAt: -1 })
        .lean();

    return sessions.map(session => ({
        device: session.device ?? 'Unknown browser',
        createdAt: session.createdAt ?? new Date(session.expiresAt.getTime() - SESSION_MAX_AGE),
        expiresAt: session.expiresAt,
        isCurrent: session._id === currentId,
    }));
}

export async function revokeUserSessions(userId: string) {
    await SessionModel.deleteMany({ userId });
}
