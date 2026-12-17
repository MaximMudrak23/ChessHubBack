import { randomBytes } from 'node:crypto';
import type { TestContext } from 'node:test';
import { SessionModel } from '../../src/models/Session.model';
import { UserModel } from '../../src/models/User.model';
import { hashSessionSecret } from '../../src/services/session.service';

export const CLIENT_ORIGIN = 'http://localhost:5173';
export const writeHeaders = { Origin: CLIENT_ORIGIN, 'X-ChessHub-Request': '1' };

type FixtureSession = { _id: string; userId: string; expiresAt: Date };
const fixtures = new Map<string, FixtureSession>();

export function sessionCookie(userId: string, durationMs = 60 * 60 * 1000) {
    const secret = randomBytes(32).toString('base64url');
    const id = hashSessionSecret(secret);
    fixtures.set(id, { _id: id, userId, expiresAt: new Date(Date.now() + durationMs) });
    return `chesshub_session=${secret}`;
}

export function stubSessionStore(t: TestContext) {
    const issued = new Map<string, FixtureSession>();
    t.mock.method(SessionModel.collection, 'findOne', async (filter: { _id: string; expiresAt: { $gt: Date } }) => {
        const session = issued.get(filter._id) ?? fixtures.get(filter._id);
        return session && session.expiresAt > filter.expiresAt.$gt ? session : null;
    });
    t.mock.method(SessionModel.collection, 'insertOne', async (session: FixtureSession) => {
        issued.set(session._id, session);
        return { acknowledged: true, insertedId: session._id };
    });
    t.mock.method(SessionModel.collection, 'deleteOne', async (filter: { _id: string }) =>
        ({ acknowledged: true, deletedCount: Number(issued.delete(filter._id) || fixtures.delete(filter._id)) }));
    const userExists = t.mock.method(UserModel, 'exists', async ({ _id }) => ({ _id }));
    return { issued, userExists };
}
