import { createHash, randomBytes } from 'node:crypto';
import type { ClientSession, Types } from 'mongoose';
import { SessionModel } from '../models/Session.model';
import { UserModel } from '../models/User.model';

export const SESSION_MAX_AGE = 7 * 24 * 60 * 60 * 1000;

export async function issueSession(userId: Types.ObjectId, transaction?: ClientSession, previousId?: string) {
    const secret = randomBytes(32).toString('base64url');
    const expiresAt = new Date(Date.now() + SESSION_MAX_AGE);
    await new SessionModel({ _id: hashSessionSecret(secret), userId, expiresAt }).save({ session: transaction });
    if (previousId) await SessionModel.deleteOne({ _id: previousId }, { session: transaction });
    return { secret, expiresAt };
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

export async function revokeSession(id: string) {
    await SessionModel.deleteOne({ _id: id });
}
