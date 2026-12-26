import assert from 'node:assert/strict';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, test } from 'node:test';
import express from 'express';
import { protectBrowserWrites } from '../src/middleware/browser.middleware';
import { UserModel } from '../src/models/User.model';
import adminRoutes from '../src/routes/admin.routes';
import { CLIENT_ORIGIN, sessionCookie, stubSessionStore, writeHeaders } from './fixtures/session';

const app = express();
app.use(protectBrowserWrites(CLIENT_ORIGIN), express.json());
app.use('/admin', adminRoutes);
const server = app.listen(0, '127.0.0.1');
const http = globalThis.fetch;
const admin = '507f1f77bcf86cd799439011';
const profile = 'https://www.chess.com/uk/member/Example_1/?ref=test';
let root: string;

before(async () => {
    if (!server.listening) await once(server, 'listening');
    root = `http://127.0.0.1:${(server.address() as AddressInfo).port}/admin/tools/chesscom`;
});
after(() => server.close());
beforeEach(t => {
    stubSessionStore(t);
    t.mock.method(UserModel, 'findById', async (id: string) => ({ role: id === admin ? 'admin' : 'user' }));
});

function post(route: string, data: object, user = admin) {
    return http(root + '/' + route, {
        method: 'POST',
        headers: { ...writeHeaders, 'Content-Type': 'application/json', Cookie: user ? sessionCookie(user) : '' },
        body: JSON.stringify(data),
    });
}

test('both endpoints require an admin session before contacting Chess.com', async t => {
    const remote = t.mock.method(globalThis, 'fetch', async () => Response.json({}));
    for (const route of ['archives', 'games']) {
        assert.equal((await post(route, { profile }, '')).status, 401);
        assert.equal((await post(route, { profile }, '507f1f77bcf86cd799439012')).status, 403);
    }
    assert.equal(remote.mock.callCount(), 0);
});

test('rejects invalid URLs, months and limits before fetching', async t => {
    const remote = t.mock.method(globalThis, 'fetch', async () => Response.json({}));
    for (const value of ['https://chess.com.attacker.test/member/user', 'https://localhost/member/foo',
        'https://chess.com/member/foo%2Fbar', 'https://chess.com/member/a/b', '..', {}, '']) {
        assert.equal((await post('archives', { profile: value })).status, 400);
    }
    for (const month of ['2025/13', '2020/00', '../../', {}, null]) {
        assert.equal((await post('games', { profile, month })).status, 400);
    }
    for (const limit of [0, -1, 0.5, '2', null, Number.MAX_SAFE_INTEGER + 1]) {
        assert.equal((await post('games', { profile, month: '2025/01', limit })).status, 400);
    }
    assert.equal(remote.mock.callCount(), 0);
});

test('uses the fixed API host and returns each archive once, newest first', async t => {
    const remote = t.mock.method(globalThis, 'fetch', async () => Response.json({
        archives: ['2024/01', '2025/02', '2024/01'].map(month => 'https://api.chess.com/pub/player/example_1/games/' + month),
    }));
    const response = await post('archives', { profile });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { username: 'example_1', months: ['2025/02', '2024/01'] });
    const [url, options] = remote.mock.calls[0].arguments;
    assert.equal(url, 'https://api.chess.com/pub/player/example_1/games/archives');
    assert.equal(options.redirect, 'error');
});

test('selects the latest games with complete PGN and preserves comments and ordering', async t => {
    const first = '[Event "A"]\n\n1. e4 *';
    const last = '[Event "B"]\n\n1. d4 {[%clk 0:05:00]} *';
    const remote = t.mock.method(globalThis, 'fetch', async () => Response.json({
        games: [{ pgn: first }, { pgn: last + '\n' }, { pgn: '  ' }, {}],
    }));
    const body = { profile: 'Example_1', month: '2025/02' };
    assert.deepEqual(await (await post('games', { ...body, limit: 1 })).json(), { count: 1, skipped: 2, pgn: last });
    assert.deepEqual(await (await post('games', body)).json(), { count: 2, skipped: 2, pgn: first + '\n\n' + last });
    assert.equal(remote.mock.calls[0].arguments[0], 'https://api.chess.com/pub/player/example_1/games/2025/02');
});

test('distinguishes empty archives, unknown players, rate limits and invalid upstream responses', async t => {
    const remote = t.mock.method(globalThis, 'fetch', async () => Response.json({ archives: [] }));
    assert.deepEqual(await (await post('archives', { profile })).json(), { username: 'example_1', months: [] });
    remote.mock.mockImplementation(async () => new Response(null, { status: 410 }));
    const removed = await post('games', { profile, month: '2021/12' });
    assert.deepEqual(await removed.json(), { count: 0, skipped: 0, pgn: '', unavailable: true });
    for (const [status, expected] of [[404, 404], [429, 429], [503, 502], [200, 502]]) {
        remote.mock.mockImplementation(async () => new Response('private upstream details', { status }));
        const response = await post('archives', { profile });
        assert.equal(response.status, expected);
        assert.doesNotMatch(await response.text(), /private upstream details/);
    }
});
