import { CLIENT_ORIGIN, sessionCookie, stubSessionStore, writeHeaders } from './fixtures/session';
import { browserCors, protectBrowserWrites } from '../src/middleware/browser.middleware';
import { getSessionId } from '../src/utils/sessionCookie';
import { SessionModel } from '../src/models/Session.model';
import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test, type TestContext } from 'node:test';
import bcrypt from 'bcrypt';
import mongoose from 'mongoose';
import express from 'express';
import authRoutes from '../src/routes/auth.routes';
import { KeyModel } from '../src/models/Key.model';
import { UserModel } from '../src/models/User.model';
import { SESSION_MAX_AGE } from '../src/services/session.service';

const app = express();
app.use(browserCors(CLIENT_ORIGIN));
app.use(protectBrowserWrites(CLIENT_ORIGIN));
app.use(express.json());
app.use('/auth', authRoutes);
const server = createServer(app);
let baseURL: string;
const password = 'correct-password';
const user = {
    _id: '507f1f77bcf86cd799439011',
    login: 'chess_player',
    name: 'Test User',
    password: bcrypt.hashSync(password, 4),
    role: 'user',
};
const invite = { _id: 'invite-id', code: 'VALID-INVITE' };

before(async () => {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
    if (!server.listening) return;
    await new Promise<void>((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
    });
});

function assertAuthenticated(result: Awaited<ReturnType<typeof request>>) {
    assert.match(result.cookie ?? '', /; HttpOnly/i);
    assert.match(result.cookie ?? '', /; SameSite=Lax/i);
    assert.match(result.cookie ?? '', /; Path=\//i);
    assert.ok(getSessionId(result.cookie?.split(';')[0]));
    assert.equal('token' in result.body, false);
    assert.equal(result.body.user.id, user._id);
    assert.equal(result.body.user.login, user.login);
    assert.equal(result.body.user.boardTheme, 'water');
    assert.equal(result.body.user.pieceSet, 'default');
    assert.equal(result.body.user.menuBackground, 'default');
    assert.equal('password' in result.body.user, false);
}

async function request(path: string, body?: unknown, cookie?: string | null, signal?: AbortSignal, headers: Record<string, string> = writeHeaders) {
    const response = await fetch(`${baseURL}/auth${path}`, {
        signal,
        method: body === undefined ? 'GET' : 'POST',
        headers: {
            'Content-Type': 'application/json',
            ...headers,
            ...(cookie ? { Cookie: cookie.split(';')[0] } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return {
        status: response.status,
        body: [204, 404].includes(response.status) ? null : await response.json(),
        cookie: response.headers.get('Set-Cookie'),
        headers: response.headers,
    };
}

for (const endpoint of ['/login', '/register']) {
    test(`${endpoint} rejects invalid field types and MongoDB selectors`, async t => {
        const findUser = t.mock.method(UserModel, 'findOne', async () => null);
        const findKey = t.mock.method(KeyModel, 'findOne', async () => null);
        const fields = endpoint === '/login' ? ['login', 'password'] : ['login', 'password', 'key'];
        for (const field of fields) {
            for (const value of [{ $ne: null }, ['chess_player'], 42, null, '', '   ']) {
                if (endpoint === '/login' && field === 'password' && value === '   ') continue;
                const result = await request(endpoint, {
                    login: user.login, password, key: invite.code, [field]: value,
                });
                assert.equal(result.status, 400, `${field}=${JSON.stringify(value)}`);
                assert.equal('token' in result.body, false);
            }
        }
        assert.equal((await request(endpoint, {})).status, 400);
        assert.equal(findUser.mock.callCount(), 0);
        assert.equal(findKey.mock.callCount(), 0);
    });
}

test('login requires the correct password and returns a usable HttpOnly cookie for that user', async t => {
    stubSessionStore(t);
    t.mock.method(UserModel, 'findOne', async (query: unknown) => {
        assert.deepEqual(query, { login: user.login });
        return user;
    });
    t.mock.method(UserModel, 'findById', async (id: unknown) => {
        assert.equal(id, user._id);
        return user;
    });
    const result = await request('/login', { login: '  CHESS_Player ', password });
    assert.equal(result.status, 200);
    assertAuthenticated(result);
    const profile = await request('/me', undefined, result.cookie);
    assert.equal(profile.status, 200);
    assert.equal(profile.body.user.id, user._id);
    assert.equal('password' in profile.body.user, false);
});

test('login never issues a cookie for an incorrect password or unknown user', async t => {
    t.mock.method(console, 'log', () => {});
    t.mock.method(UserModel, 'findOne', async (query: { login: string }) =>
        query.login === user.login ? user : null);
    for (const [login, suppliedPassword, status] of [
        [user.login, 'wrong-password', 401],
        ['unknown_player', password, 401],
    ] as const) {
        const result = await request('/login', { login, password: suppliedPassword });
        assert.equal(result.status, status);
        assert.equal('token' in result.body, false);
        assert.equal('user' in result.body, false);
        assert.equal(result.cookie, null);
    }
});

test('login preserves existing password handling, including whitespace passwords', async t => {
    stubSessionStore(t);
    const whitespacePassword = '   ';
    t.mock.method(UserModel, 'findOne', async () => ({
        ...user, password: await bcrypt.hash(whitespacePassword, 4),
    }));
    const result = await request('/login', { login: user.login, password: whitespacePassword });
    assert.equal(result.status, 200);
    assertAuthenticated(result);
});

test('/me rejects missing, malformed, unknown and expired cookies, and rejects legacy Bearer JWTs', async t => {
    stubSessionStore(t);
    const findUser = t.mock.method(UserModel, 'findById', async () => user);
    for (const cookie of [undefined, 'chesshub_session=malformed', 'chesshub_session=' + 'A'.repeat(43), sessionCookie(user._id, -1)]) {
        const result = await request('/me', undefined, cookie);
        assert.equal(result.status, 401);
        assert.equal('user' in result.body, false);
    }
    const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const unsigned = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({ userId: user._id })}`;
    const signature = createHmac('sha256', 'legacy-test-key').update(unsigned).digest('base64url');
    const response = await fetch(`${baseURL}/auth/me`, { headers: { Authorization: `Bearer ${unsigned}.${signature}` } });
    assert.equal(response.status, 401);
    assert.equal(findUser.mock.callCount(), 0);
});

test('login blocks untrusted origins, missing proof headers and login CSRF', async t => {
    const findUser = t.mock.method(UserModel, 'findOne', async () => user);
    for (const headers of [{}, { Origin: CLIENT_ORIGIN }, { ...writeHeaders, Origin: 'https://other.example' }]) {
        const result = await request('/login', { login: user.login, password }, null, undefined, headers as typeof writeHeaders);
        assert.equal(result.status, 403);
        assert.equal(result.cookie, null);
    }
    assert.equal(findUser.mock.callCount(), 0);
});

test('signing in replaces the cookie and revokes the previous session', async t => {
    const { issued } = stubSessionStore(t);
    t.mock.method(mongoose.connection, 'transaction', async callback => callback({}));
    t.mock.method(UserModel, 'findOne', async () => user);
    t.mock.method(UserModel, 'findById', async () => user);
    const credentials = { login: user.login, password };
    const first = await request('/login', credentials);
    const second = await request('/login', credentials, first.cookie);
    assert.equal(first.status, 200);
    assert.equal(second.status, 200);
    assert.notEqual(first.cookie, second.cookie);
    assert.equal(issued.size, 1);
    assert.equal((await request('/me', undefined, first.cookie)).status, 401);
    assert.equal((await request('/me', undefined, second.cookie)).status, 200);
});

test('logout clears the cookie and revokes its server-side session', async t => {
    const { issued } = stubSessionStore(t);
    t.mock.method(UserModel, 'findOne', async () => user);
    const signedIn = await request('/login', { login: user.login, password });
    assert.equal(signedIn.status, 200);
    const id = getSessionId(signedIn.cookie?.split(';')[0]);
    assert.ok(id && issued.has(id));
    assert.ok(issued.get(id)!.expiresAt.getTime() > Date.now() + 6 * 24 * 60 * 60 * 1000);
    const rejected = await request('/logout', {}, signedIn.cookie, undefined, {
        ...writeHeaders, Origin: 'https://other.example',
    });
    assert.equal(rejected.status, 403);
    assert.ok(issued.has(id));
    const signedOut = await request('/logout', {}, signedIn.cookie);
    assert.equal(signedOut.status, 204);
    assert.match(signedOut.cookie ?? '', /chesshub_session=; Path=\//);
    assert.equal(issued.has(id), false);
    assert.equal((await request('/me', undefined, signedIn.cookie)).status, 401);
});

test('registration creates a normalized login and consumes the invite in the same transaction', async t => {
    stubSessionStore(t);
    const session = {};
    t.mock.method(mongoose.connection, 'transaction', async callback => callback(session));
    t.mock.method(KeyModel, 'exists', async () => ({ _id: invite._id }));
    t.mock.method(KeyModel, 'findOneAndDelete', async (filter, options) => {
        assert.deepEqual(filter, { code: invite.code });
        assert.equal(options.session, session);
        return invite;
    });
    t.mock.method(UserModel.prototype, 'save', async function (this: InstanceType<typeof UserModel>, options) {
        assert.equal(options.session, session);
        assert.equal(this.login, user.login);
        assert.notEqual(this.password, password);
        assert.equal(await bcrypt.compare(password, this.password), true);
        return new UserModel({ ...this.toObject(), _id: user._id });
    });

    const result = await request('/register', { login: ' CHESS_Player ', password, key: invite.code });
    assert.equal(result.status, 201);
    assertAuthenticated(result);
    assert.equal('email' in result.body.user, false);
});

test('registration rejects a missing or already consumed invite', async t => {
    t.mock.method(mongoose.connection, 'transaction', async callback => callback({}));
    t.mock.method(KeyModel, 'exists', async ({ code }) => code === invite.code ? invite : null);
    t.mock.method(KeyModel, 'findOneAndDelete', async () => null);
    const save = t.mock.method(UserModel.prototype, 'save', async () => user);

    for (const key of ['INVALID', invite.code]) {
        const result = await request('/register', { login: user.login, password, key });
        assert.equal(result.status, 400);
        assert.deepEqual(result.body, { message: 'Invalid invite key' });
    }
    assert.equal(save.mock.callCount(), 0);
});

async function connectAuthTestDatabase(t: TestContext) {
    const dbName = `chesshub_test_auth_${randomUUID().replaceAll('-', '')}`;
    await mongoose.connect(process.env.TEST_MONGO_URI!, { dbName, serverSelectionTimeoutMS: 5000 });
    t.after(async () => {
        assert.equal(mongoose.connection.name, dbName);
        try { await mongoose.connection.dropDatabase(); }
        finally { await mongoose.disconnect(); }
    });
}

test('concurrent registrations with one invite create exactly one account', {
    skip: !process.env.TEST_MONGO_URI,
    timeout: 15_000,
}, async t => {
    await connectAuthTestDatabase(t);
    await Promise.all([KeyModel.init(), UserModel.init(), SessionModel.init()]);
    await KeyModel.create({ code: invite.code });

    // Both requests must see the active invite before either can consume it.
    const exists = KeyModel.exists.bind(KeyModel);
    const bothChecked = Promise.withResolvers<void>();
    let checks = 0;
    t.signal.addEventListener('abort', () => bothChecked.resolve(), { once: true });
    t.mock.method(KeyModel, 'exists', async (filter: Parameters<typeof KeyModel.exists>[0]) => {
        const found = await exists(filter);
        assert.ok(found);
        if (++checks === 2) bothChecked.resolve();
        await bothChecked.promise;
        return found;
    });

    const results = await Promise.all(['first_player', 'second_player'].map(login =>
        request('/register', { login, password, key: invite.code }, undefined, t.signal),
    ));

    assert.deepEqual(results.map(result => result.status).sort(), [201, 400]);
    assert.deepEqual(results.find(result => result.status === 400)?.body, { message: 'Invalid invite key' });
    const saved = await UserModel.find().select('login').lean();
    assert.equal(saved.length, 1);
    const winner = results.find(result => result.status === 201)!;
    assert.equal(winner.body.user.login, saved[0].login);
    const session = await SessionModel.findById(getSessionId(winner.cookie?.split(';')[0])).lean();
    assert.equal(String(session?.userId), String(saved[0]._id));
    assert.equal(await SessionModel.countDocuments(), 1);
    assert.equal((await request('/me', undefined, winner.cookie)).status, 200);
    assert.equal(await KeyModel.countDocuments({ code: invite.code }), 0);
});

test('active sessions are private and logout-all revokes only the authenticated account', {
    skip: !process.env.TEST_MONGO_URI,
    timeout: 15_000,
}, async t => {
    await connectAuthTestDatabase(t);
    const otherId = '507f1f77bcf86cd799439012';
    const otherLogin = 'another_player';
    await UserModel.create([user, { ...user, _id: otherId, login: otherLogin }]);

    const credentials = { login: user.login, password };
    const login = (loginCredentials: typeof credentials, agent: string) =>
        request('/login', loginCredentials, undefined, t.signal, { ...writeHeaders, 'User-Agent': agent });
    const first = await login(credentials, 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/130.0.0.0 Safari/537.36');
    const second = await login(credentials, 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Firefox/130.0');
    const other = await login({ login: otherLogin, password }, 'Mozilla/5.0 (X11; Linux x86_64) Chrome/130.0.0.0');
    assert.deepEqual([first.status, second.status, other.status], [200, 200, 200]);
    assert.notEqual(first.cookie, second.cookie);

    const legacyExpiresAt = new Date(Date.now() + 60_000);
    await SessionModel.create([
        { _id: 'legacy-session', userId: user._id, expiresAt: legacyExpiresAt },
        { _id: 'expired-session', userId: user._id, expiresAt: new Date(Date.now() - 60_000) },
    ]);

    assert.equal((await request('/sessions')).status, 401);
    assert.equal((await request('/logout-all', {})).status, 401);
    const active = await request('/sessions', undefined, first.cookie);
    assert.equal(active.status, 200);
    assert.equal(active.headers.get('Cache-Control'), 'no-store');
    const { sessions } = active.body;
    assert.equal(sessions.length, 3);
    const byDevice = Object.fromEntries(sessions.map(session => [session.device, session]));
    assert.deepEqual(Object.keys(byDevice).sort(), ['Chrome on macOS', 'Firefox on Windows', 'Unknown browser']);
    assert.deepEqual(sessions.filter(session => session.isCurrent).map(session => session.device), ['Chrome on macOS']);
    assert.equal(byDevice['Unknown browser'].createdAt, new Date(legacyExpiresAt.getTime() - SESSION_MAX_AGE).toISOString());
    for (const session of sessions) {
        assert.deepEqual(Object.keys(session).sort(), ['createdAt', 'device', 'expiresAt', 'isCurrent']);
        assert.equal(Date.parse(session.expiresAt) - Date.parse(session.createdAt), SESSION_MAX_AGE);
    }
    const remoteView = await request('/sessions', undefined, second.cookie);
    assert.deepEqual(remoteView.body.sessions.filter(session => session.isCurrent).map(session => session.device), ['Firefox on Windows']);

    for (let i = 0; i < 10; i++) {
        const cookie = i % 2 === 0 ? first.cookie : second.cookie;
        assert.equal((await request('/sessions', undefined, cookie)).status, 200);
    }
    const limited = await request('/sessions', undefined, first.cookie);
    assert.equal(limited.status, 429);
    assert.match(limited.headers.get('Retry-After') ?? '', /^[1-9]\d?$/);
    assert.equal(limited.headers.get('Access-Control-Expose-Headers'), 'Retry-After');
    assert.equal((await request('/sessions', undefined, other.cookie)).status, 200);

    const rejected = await request('/logout-all', {}, first.cookie, undefined, { ...writeHeaders, Origin: 'https://other.example' });
    assert.equal(rejected.status, 403);
    assert.equal((await request('/me', undefined, first.cookie)).status, 200);
    const signedOut = await request('/logout-all', { userId: otherId }, first.cookie);
    assert.equal(signedOut.status, 204);
    assert.match(signedOut.cookie ?? '', /chesshub_session=; Path=\//);
    assert.equal(await SessionModel.countDocuments({ userId: user._id }), 0);
    assert.equal(await SessionModel.countDocuments({ userId: otherId }), 1);
    for (const oldCookie of [first.cookie, second.cookie]) {
        assert.equal((await request('/me', undefined, oldCookie)).status, 401);
        assert.equal((await request('/sessions', undefined, oldCookie)).status, 401);
    }
    assert.equal((await request('/me', undefined, other.cookie)).status, 200);
    assert.equal((await login(credentials, 'Unknown')).status, 200);
});

test('registration rejects duplicate logins without issuing a session', async t => {
    t.mock.method(mongoose.connection, 'transaction', async callback => callback({}));
    t.mock.method(KeyModel, 'exists', async () => invite);
    t.mock.method(KeyModel, 'findOneAndDelete', async () => invite);
    t.mock.method(UserModel.prototype, 'save', async () => {
        throw Object.assign(new Error('duplicate key'), { code: 11000, keyPattern: { login: 1 } });
    });

    const result = await request('/register', { login: user.login, password, key: invite.code });
    assert.equal(result.status, 409);
    assert.deepEqual(result.body, { message: 'Login already taken' });
});

test('mail-only registration routes are removed', async () => {
    for (const [path, body] of [
        ['/register/start', {}],
        ['/register/resend', {}],
        ['/register/status', undefined],
        ['/register/verify/expired', undefined],
    ] as const) {
        assert.equal((await request(path, body)).status, 404);
    }
});
