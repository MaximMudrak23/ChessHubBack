import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import bcrypt from 'bcrypt';
import express from 'express';
import jwt from 'jsonwebtoken';
import { Types } from 'mongoose';
import { UserModel } from '../src/models/User.model';
import authRoutes from '../src/routes/auth.routes';
import userRoutes from '../src/routes/user.routes';
import type { GameplaySettings } from '../src/utils/gameplay';

const app = express();
app.use(express.json());
app.use('/auth', authRoutes);
app.use('/users', userRoutes);

const server = createServer(app);
const secret = 'gameplay-test-secret';
const originalJwtSecret = process.env.JWT_SECRET;
const password = 'gameplay-test-password';
const account = {
    _id: new Types.ObjectId(),
    email: 'gameplay@example.test',
    name: 'Gameplay User',
    password: bcrypt.hashSync(password, 4),
};
const token = jwt.sign({ userId: account._id.toString() }, secret);

before(async () => {
    process.env.JWT_SECRET = secret;
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
});

after(async () => {
    if (originalJwtSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = originalJwtSecret;
    if (!server.listening) return;
    await new Promise<void>((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve());
    });
});

async function request(method: string, path: string, body?: unknown, authToken: string | null = token) {
    const { port } = server.address() as AddressInfo;
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
        method,
        headers: {
            'Content-Type': 'application/json',
            ...(authToken === null ? {} : { Authorization: `Bearer ${authToken}` }),
        },
        body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
}

test('new users receive gameplay defaults and the model rejects unsupported modes', async () => {
    const user = new UserModel(account);
    await user.validate();
    assert.equal(user.pieceDisplayMode, 'missing-pieces');
    assert.equal(user.annotationClearMode, 'outside-click');
    assert.equal(user.annotationStyle, 'chess-com');
    assert.equal(user.premoveMode, 'single');
    assert.equal(user.squareHoverMode, 'always');
    for (const field of ['pieceDisplayMode', 'annotationClearMode', 'annotationStyle', 'squareHoverMode', 'premoveMode'] as const) {
        await assert.rejects(new UserModel({ ...account, [field]: 'invalid' }).validate(), {
            name: 'ValidationError',
            message: new RegExp(field),
        });
    }
});

test('a legacy account gets defaults and can update gameplay settings independently or together', async t => {
    type Settings = Partial<GameplaySettings>;
    let stored: typeof account & Settings = { ...account };
    const writes: Settings[] = [];
    t.mock.method(UserModel.collection, 'findOne', async () => stored);
    t.mock.method(UserModel.collection, 'findOneAndUpdate', async (
        filter: { _id: Types.ObjectId },
        update: { $set: Settings & { updatedAt: Date } },
        options: { returnDocument: string },
    ) => {
        assert.deepEqual(filter, { _id: account._id });
        assert.equal(options.returnDocument, 'after');
        const { updatedAt, ...settings } = update.$set;
        assert.ok(updatedAt instanceof Date);
        writes.push(settings);
        stored = { ...stored, ...settings };
        return stored;
    });

    const login = () => request('POST', '/auth/login', { email: account.email, password }, null);
    const me = () => request('GET', '/auth/me');
    for (const result of [await login(), await me()]) {
        assert.equal(result.status, 200);
        assert.equal(result.body.user.pieceDisplayMode, 'missing-pieces');
        assert.equal(result.body.user.annotationClearMode, 'outside-click');
        assert.equal(result.body.user.annotationStyle, 'chess-com');
        assert.equal(result.body.user.premoveMode, 'single');
        assert.equal(result.body.user.squareHoverMode, 'always');
    }

    const updates: Settings[] = [
        { pieceDisplayMode: 'net-difference' },
        { annotationClearMode: 'clicks-and-moves' },
        { annotationStyle: 'lichess' },
        { squareHoverMode: 'while-dragging' },
        { premoveMode: 'off' },
        { premoveMode: 'single' },
        { premoveMode: 'unlimited' },
        { pieceDisplayMode: 'missing-pieces' },
        { annotationStyle: 'chess-com', squareHoverMode: 'off' },
        { pieceDisplayMode: 'net-difference', annotationClearMode: 'outside-click', squareHoverMode: 'always' },
    ];
    let expected: GameplaySettings = {
        pieceDisplayMode: 'missing-pieces',
        annotationClearMode: 'outside-click',
        annotationStyle: 'chess-com',
        squareHoverMode: 'always',
        premoveMode: 'single',
    };
    for (const settings of updates) {
        expected = { ...expected, ...settings };
        const patch = await request('PATCH', '/users/gameplay', {
            ...settings,
            userId: new Types.ObjectId().toString(),
            role: 'admin',
        });
        assert.equal(patch.status, 200);
        assert.deepEqual(Object.keys(patch.body), ['user']);
        assert.equal(patch.body.user.id, account._id.toString());
        assert.equal(patch.body.user.role, 'user');
        assert.equal('password' in patch.body.user, false);

        for (const result of [patch, await login(), await me()]) {
            assert.equal(result.status, 200);
            assert.equal(result.body.user.pieceDisplayMode, expected.pieceDisplayMode);
            assert.equal(result.body.user.annotationClearMode, expected.annotationClearMode);
            assert.equal(result.body.user.annotationStyle, expected.annotationStyle);
            assert.equal(result.body.user.premoveMode, expected.premoveMode);
            assert.equal(result.body.user.squareHoverMode, expected.squareHoverMode);
        }
    }
    assert.deepEqual(writes, updates);
});

test('unauthorized and invalid gameplay requests are rejected before reaching MongoDB', async t => {
    const updateUser = t.mock.method(UserModel.collection, 'findOneAndUpdate', async () => null);
    for (const premoveMode of ['invalid', null, [], true, 1]) {
        assert.equal((await request('PATCH', '/users/gameplay', { premoveMode })).status, 400);
    }
    for (const authToken of [null, 'invalid', jwt.sign({}, secret)]) {
        const result = await request('PATCH', '/users/gameplay', { squareHoverMode: 'off' }, authToken);
        assert.equal(result.status, 401);
    }

    for (const body of [undefined, {}, { role: 'admin' }]) {
        assert.deepEqual(await request('PATCH', '/users/gameplay', body), {
            status: 400,
            body: { message: 'At least one gameplay setting is required' },
        });
    }

    for (const pieceDisplayMode of [null, '', 'NET-DIFFERENCE', 1, ['missing-pieces'], { $ne: null }]) {
        const result = await request('PATCH', '/users/gameplay', { pieceDisplayMode, annotationClearMode: 'outside-click' });
        assert.deepEqual(result, {
            status: 400,
            body: { message: 'pieceDisplayMode must be missing-pieces or net-difference' },
        });
    }
    for (const annotationClearMode of [null, '', 'OUTSIDE-CLICK', 1, ['outside-click'], { $ne: null }]) {
        const result = await request('PATCH', '/users/gameplay', { pieceDisplayMode: 'missing-pieces', annotationClearMode });
        assert.deepEqual(result, {
            status: 400,
            body: { message: 'annotationClearMode must be outside-click or clicks-and-moves' },
        });
    }
    for (const annotationStyle of [null, '', 'LICHESS', 1, ['lichess'], { $ne: null }]) {
        const result = await request('PATCH', '/users/gameplay', { annotationClearMode: 'outside-click', annotationStyle });
        assert.deepEqual(result, {
            status: 400,
            body: { message: 'annotationStyle must be chess-com or lichess' },
        });
    }
    for (const squareHoverMode of [null, '', 'ALWAYS', 1, ['off'], { $ne: null }]) {
        const result = await request('PATCH', '/users/gameplay', { annotationStyle: 'lichess', squareHoverMode });
        assert.deepEqual(result, {
            status: 400,
            body: { message: 'squareHoverMode must be always, while-dragging or off' },
        });
    }
    assert.equal(updateUser.mock.callCount(), 0);
});

test('gameplay updates handle missing accounts and database failures', async t => {
    t.mock.method(console, 'log', () => {});
    const write = t.mock.method(UserModel.collection, 'findOneAndUpdate', async () => null);
    const body = { pieceDisplayMode: 'net-difference' };
    assert.deepEqual(await request('PATCH', '/users/gameplay', body), {
        status: 404,
        body: { message: 'User not found' },
    });

    write.mock.mockImplementation(async () => { throw new Error('private database details'); });
    assert.deepEqual(await request('PATCH', '/users/gameplay', body), {
        status: 500,
        body: { message: 'Server error' },
    });
});
