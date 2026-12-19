import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import express from 'express';
import { protectBrowserWrites } from '../src/middleware/browser.middleware';
import { UserModel } from '../src/models/User.model';
import userRoutes from '../src/routes/user.routes';
import { CLIENT_ORIGIN, sessionCookie, stubSessionStore, writeHeaders } from './fixtures/session';

test('only the account with a frame grant can equip it and clear it', async t => {
    const ownerId = '507f1f77bcf86cd799439011';
    const otherId = '507f1f77bcf86cd799439012';
    const frame = 'https://example.test/owned-frame.png';
    const users = new Map([
        [ownerId, new UserModel({ _id: ownerId, name: 'Owner', login: 'owner', password: 'pass', unlockedFrames: [frame] }).toObject()],
        [otherId, new UserModel({ _id: otherId, name: 'Other', login: 'other', password: 'pass' }).toObject()],
    ]);
    stubSessionStore(t);
    t.mock.method(UserModel, 'findById', async (id: string) => UserModel.hydrate(users.get(id)!));
    const write = t.mock.method(UserModel.collection, 'updateOne', async (filter: { _id: unknown }, update: { $set: object }) => {
        const id = String(filter._id);
        users.set(id, { ...users.get(id)!, ...update.$set });
        return { acknowledged: true, matchedCount: 1, modifiedCount: 1 };
    });

    const app = express();
    app.use(protectBrowserWrites(CLIENT_ORIGIN));
    app.use('/users', userRoutes);
    const server = createServer(app).listen(0, '127.0.0.1');
    t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
    await once(server, 'listening');
    const { port } = server.address() as AddressInfo;

    async function selectFrame(id: string, url: string) {
        const body = new FormData();
        body.set('avatarFrameURL', url);
        return fetch(`http://127.0.0.1:${port}/users/avatar`, {
            method: 'PATCH', headers: { ...writeHeaders, Cookie: sessionCookie(id) }, body,
        });
    }

    assert.equal((await selectFrame(otherId, frame)).status, 403);
    assert.equal((await selectFrame(ownerId, 'https://example.test/unowned.png')).status, 403);
    assert.equal((await selectFrame(otherId, '')).status, 200);
    assert.equal(write.mock.callCount(), 0);

    const equipped = await selectFrame(ownerId, frame);
    assert.equal(equipped.status, 200);
    assert.equal((await equipped.json()).user.avatarFrameURL, frame);
    assert.equal(users.get(ownerId)?.avatarFrameURL, frame);

    const cleared = await selectFrame(ownerId, '');
    assert.equal(cleared.status, 200);
    assert.equal((await cleared.json()).user.avatarFrameURL, '');
    assert.equal(users.get(ownerId)?.avatarFrameURL, '');
    assert.deepEqual(users.get(ownerId)?.unlockedFrames, [frame]);
    assert.equal(users.get(otherId)?.avatarFrameURL, '');
    assert.equal(write.mock.callCount(), 2);
});
