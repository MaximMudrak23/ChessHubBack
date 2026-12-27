import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import express from 'express';
import mongoose from 'mongoose';
import { protectBrowserWrites } from '../src/middleware/browser.middleware';
import { UserModel } from '../src/models/User.model';
import { BotModel } from '../src/models/Bot.model';
import { AvatarCleanupModel } from '../src/models/AvatarCleanup.model';
import { adminService } from '../src/services/admin.service';
import { AvatarCleanupService, avatarCleanupService, getAvatarPublicId } from '../src/services/avatarCleanup.service';
import { uploadAvatarToCloudinary } from '../src/utils/uploadAvatar';
import cloudinary from '../src/config/cloudinary';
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

const avatarOwner = '507f1f77bcf86cd799439011';
const botPublicId = `chesshub/avatars/bots/${avatarOwner}`;

function avatarEnvironment(t: import('node:test').TestContext) {
    const previous = process.env.CLOUDINARY_CLOUD_NAME;
    process.env.CLOUDINARY_CLOUD_NAME = 'avatar-fixture';
    t.after(() => {
        if (previous === undefined) delete process.env.CLOUDINARY_CLOUD_NAME;
        else process.env.CLOUDINARY_CLOUD_NAME = previous;
    });
}

test('replacing a cropped avatar overwrites the same asset without a backup and refreshes the version URL', async t => {
    avatarEnvironment(t);
    const original = `https://res.cloudinary.com/avatar-fixture/image/upload/v1750000000/${botPublicId}.png`;
    const upload = t.mock.method(cloudinary.uploader, 'upload_stream', (_options, done) => ({
        end: () => done(undefined, { secure_url: original, version: 1750000000 }),
    }));

    const url = await uploadAvatarToCloudinary(`bots/${avatarOwner}`, Buffer.from('fake image'), undefined, original);
    assert.deepEqual(upload.mock.calls[0].arguments[0], {
        public_id: botPublicId, overwrite: true, invalidate: true, backup: false, resource_type: 'image',
        allowed_formats: undefined,
    });
    assert.notEqual(url, original);
    assert.equal(getAvatarPublicId(url, `bots/${avatarOwner}`), botPublicId);
    assert.equal(getAvatarPublicId(url.replace('avatar-fixture', 'another-cloud'), `bots/${avatarOwner}`), null);
    assert.equal(getAvatarPublicId(url, avatarOwner), null);
});

test('avatar cleanup keeps a referenced original and retries deletion with the saved backup IDs', async t => {
    avatarEnvironment(t);
    const worker = new AvatarCleanupService();
    const job: { _id: string; deleteAsset: boolean; backup?: { assetId: string; versionIds: string[] } } = {
        _id: botPublicId, deleteAsset: true,
    };
    t.mock.method(AvatarCleanupModel, 'find', () => ({ sort: () => ({ limit: async () => [job] }) }));
    const done = t.mock.method(AvatarCleanupModel, 'deleteOne', async () => ({ deletedCount: 1 }));
    const updated = t.mock.method(AvatarCleanupModel, 'updateOne', async (_filter, update) => {
        if (update.$set?.backup) job.backup = update.$set.backup;
        return { matchedCount: 1 };
    });
    t.mock.method(UserModel, 'exists', async () => null);
    const reference = t.mock.method(BotModel, 'exists', async () => ({ _id: avatarOwner }));
    const remote = t.mock.method(cloudinary.api, 'resource', async () => ({
        asset_id: 'asset-id', versions: [{ version_id: 'old-version' }],
    }));
    const destroy = t.mock.method(cloudinary.uploader, 'destroy', async () => ({ result: 'ok' }));
    const api = cloudinary.api as typeof cloudinary.api & {
        delete_backed_up_assets(id: string, versions: string[]): Promise<unknown>;
    };
    const purge = t.mock.method(api, 'delete_backed_up_assets', async () => ({}));
    t.mock.method(console, 'error', () => {});

    await worker.tick();
    assert.equal(done.mock.callCount(), 1);
    assert.equal(destroy.mock.callCount(), 0);
    assert.equal(purge.mock.callCount(), 0);

    reference.mock.mockImplementation(async () => null);
    purge.mock.mockImplementationOnce(async () => { throw new Error('Temporary provider error'); });
    await worker.tick();
    assert.equal(done.mock.callCount(), 1);
    assert.ok(job.backup);
    assert.ok(updated.mock.calls.some(call => call.arguments[1].nextAttemptAt instanceof Date));
    assert.deepEqual(destroy.mock.calls[0].arguments, [botPublicId, { resource_type: 'image', type: 'upload', invalidate: true }]);

    await worker.tick();
    assert.equal(remote.mock.callCount(), 1, 'saved backup IDs are reused after deleting the original');
    assert.equal(done.mock.callCount(), 2);
    assert.deepEqual(purge.mock.calls[1].arguments, ['asset-id', ['old-version']]);

    job.backup = undefined;
    remote.mock.mockImplementation(async () => { throw { error: { http_code: 404 } }; });
    destroy.mock.mockImplementation(async () => ({ result: 'not found' }));
    await worker.tick();
    assert.equal(done.mock.callCount(), 3);
    assert.equal(purge.mock.callCount(), 2);
});

test('deleting users and bots commits their avatar cleanup jobs with the deleted accounts', {
    skip: !process.env.TEST_MONGO_URI,
    timeout: 15_000,
}, async t => {
    avatarEnvironment(t);
    const dbName = `chesshub_test_avatar_${randomUUID().replaceAll('-', '')}`;
    await mongoose.connect(process.env.TEST_MONGO_URI!, { dbName, serverSelectionTimeoutMS: 5000 });
    t.after(async () => {
        assert.equal(mongoose.connection.name, dbName);
        try { await mongoose.connection.dropDatabase(); }
        finally { await mongoose.disconnect(); }
    });
    await AvatarCleanupModel.init();
    const ownerId = new mongoose.Types.ObjectId(avatarOwner);
    const userPublicId = `chesshub/avatars/${avatarOwner}`;
    const source = 'https://res.cloudinary.com/avatar-fixture/image/upload/v1750000000';
    await UserModel.create({ _id: ownerId, name: 'Owner', login: 'owner', password: 'pass', avatarURL: `${source}/${userPublicId}.png` });
    await BotModel.create({ _id: ownerId, name: 'Dragon', botType: 'classic', engine: 'dragon', skillLevel: 20, avatarURL: `${source}/${botPublicId}.png` });
    const tick = t.mock.method(avatarCleanupService, 'tick', async () => {});

    await adminService.deleteUser(avatarOwner);
    await adminService.deleteBot(avatarOwner);

    assert.equal(await UserModel.exists({ _id: ownerId }), null);
    assert.equal(await BotModel.exists({ _id: ownerId }), null);
    const jobs = await AvatarCleanupModel.find({ deleteAsset: true }).sort({ _id: 1 }).lean();
    assert.deepEqual(jobs.map(job => job._id), [userPublicId, botPublicId]);
    assert.equal(tick.mock.callCount(), 2);
});
