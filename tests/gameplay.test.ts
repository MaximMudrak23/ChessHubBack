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

test('new users receive the default and the model rejects unsupported modes', async () => {
    const user = new UserModel(account);
    await user.validate();
    assert.equal(user.pieceDisplayMode, 'missing-pieces');
    await assert.rejects(new UserModel({ ...account, pieceDisplayMode: 'invalid' }).validate(), {
        name: 'ValidationError',
        message: /pieceDisplayMode/,
    });
});

test('a legacy account gets the default and can persist either mode for later logins', async t => {
    let stored: typeof account & { pieceDisplayMode?: string } = { ...account };
    t.mock.method(UserModel.collection, 'findOne', async () => stored);
    const updateUser = t.mock.method(UserModel.collection, 'findOneAndUpdate', async (
        filter: { _id: Types.ObjectId },
        update: { $set: { pieceDisplayMode: string; updatedAt: Date } },
        options: { returnDocument: string },
    ) => {
        assert.deepEqual(filter, { _id: account._id });
        assert.equal(options.returnDocument, 'after');
        const { updatedAt, ...settings } = update.$set;
        assert.ok(updatedAt instanceof Date);
        assert.deepEqual(Object.keys(settings), ['pieceDisplayMode']);
        stored = { ...stored, ...settings };
        return stored;
    });

    const login = () => request('POST', '/auth/login', { email: account.email, password }, null);
    const me = () => request('GET', '/auth/me');
    for (const result of [await login(), await me()]) {
        assert.equal(result.status, 200);
        assert.equal(result.body.user.pieceDisplayMode, 'missing-pieces');
    }

    for (const pieceDisplayMode of ['net-difference', 'missing-pieces']) {
        const patch = await request('PATCH', '/users/gameplay', {
            pieceDisplayMode,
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
            assert.equal(result.body.user.pieceDisplayMode, pieceDisplayMode);
        }
    }
    assert.equal(updateUser.mock.callCount(), 2);
});

test('unauthorized and invalid gameplay requests are rejected before reaching MongoDB', async t => {
    const updateUser = t.mock.method(UserModel.collection, 'findOneAndUpdate', async () => null);
    for (const authToken of [null, 'invalid', jwt.sign({}, secret)]) {
        const result = await request('PATCH', '/users/gameplay', { pieceDisplayMode: 'net-difference' }, authToken);
        assert.equal(result.status, 401);
    }

    for (const pieceDisplayMode of [undefined, null, '', 'NET-DIFFERENCE', 1, ['missing-pieces'], { $ne: null }]) {
        const result = await request('PATCH', '/users/gameplay', { pieceDisplayMode });
        assert.deepEqual(result, {
            status: 400,
            body: { message: 'pieceDisplayMode must be missing-pieces or net-difference' },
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
