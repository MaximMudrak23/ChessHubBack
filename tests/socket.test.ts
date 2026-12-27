import { CLIENT_ORIGIN, sessionCookie, stubSessionStore, writeHeaders } from './fixtures/session';
import { protectBrowserWrites } from '../src/middleware/browser.middleware';
import authRoutes from '../src/routes/auth.routes';
import mongoose from 'mongoose';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test, type TestContext } from 'node:test';
import bcrypt from 'bcrypt';
import express from 'express';
import { UserModel } from '../src/models/User.model';
import { BotModel } from '../src/models/Bot.model';
import { adminService } from '../src/services/admin.service';
import { botQueueService } from '../src/services/botQueue.service';
import { GameModel } from '../src/models/Game.model';
import { MatchTicketModel } from '../src/models/MatchTicket.model';
import { gameService } from '../src/services/game.service';
import { initialPieces } from '../src/chess/initialPieces';
import gameRoutes from '../src/routes/game.routes';
import playerRoutes from '../src/routes/player.routes';
import { getMatchmakingRoom, getPlayerRoom, getUserRoom, initSocket } from '../src/socket/socket';

const ids = {
    game: '507f1f77bcf86cd799439010',
    owner: '507f1f77bcf86cd799439011',
    viewer: '507f1f77bcf86cd799439012',
    opponent: '507f1f77bcf86cd799439013',
};
const app = express();
app.use(protectBrowserWrites(CLIENT_ORIGIN));
app.use(express.json());
app.use('/auth', authRoutes);
app.use('/game', gameRoutes);
app.use('/players', playerRoutes);
const server = createServer(app);
let io: ReturnType<typeof initSocket>;
let baseURL: string;

before(async () => {
    io = initSocket(server);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
    await new Promise<void>(resolve => io.close(() => resolve()));
});

function fixture(t: TestContext) {
    t.mock.method(console, 'log', () => {});
    return stubSessionStore(t).userExists;
}

function auth(userId = ids.owner, ttl?: number) {
    return { cookie: sessionCookie(userId, ttl), userId };
}

async function openSocket(t: TestContext, credentials?: { cookie?: string; userId?: string; token?: unknown }, query = '') {
    const { cookie, ...claim } = credentials ?? {};
    const client = new WebSocket(`${baseURL.replace('http:', 'ws:')}/socket.io/?EIO=4&transport=websocket${query}`, {
        headers: { Origin: CLIENT_ORIGIN, ...(cookie ? { Cookie: cookie } : {}) },
    });
    const packets: string[] = [];
    client.addEventListener('message', event => {
        const packet = String(event.data);
        packets.push(packet);
        if (packet === '2') client.send('3');
    });
    t.after(() => client.close());

    function waitForPacket(predicate: (packet: string) => boolean): Promise<string> {
        const found = packets.find(predicate);
        if (found !== undefined) return Promise.resolve(found);
        return new Promise((resolve, reject) => {
            const timeout = setTimeout(() => {
                client.removeEventListener('message', onMessage);
                reject(new Error('Socket.IO test packet timed out'));
            }, 2000);
            function onMessage(event: MessageEvent) {
                const packet = String(event.data);
                if (!predicate(packet)) return;
                clearTimeout(timeout);
                client.removeEventListener('message', onMessage);
                resolve(packet);
            }
            client.addEventListener('message', onMessage);
        });
    }

    await once(client, 'open');
    client.send(`40${credentials === undefined ? '' : JSON.stringify(claim)}`);
    const handshake = await waitForPacket(packet => packet.startsWith('40') || packet.startsWith('44'));
    let sequence = 0;
    return {
        client,
        handshake,
        waitForPacket,
        get socket() {
            assert.ok(handshake.startsWith('40'), handshake);
            return io.sockets.sockets.get(JSON.parse(handshake.slice(2)).sid)!;
        },
        async emit(event: string, value: unknown) {
            const socket = this.socket;
            const received = once(socket, 'test:barrier');
            client.send(`42${JSON.stringify([event, value])}`);
            client.send('42["test:barrier"]');
            await received;
        },
        async flush() {
            const marker = `test:flush:${sequence++}`;
            this.socket.emit(marker);
            await waitForPacket(packet => packet === `42${JSON.stringify([marker])}`);
        },
        events() {
            return packets.filter(packet => packet.startsWith('42['))
                .map(packet => JSON.parse(packet.slice(2)))
                .filter(([event]) => !event.startsWith('test:'));
        },
    };
}

test('anonymous visitors can watch a profile and spectate a game', async t => {
    fixture(t);
    const viewer = await openSocket(t);
    await viewer.emit('player:watch', ids.owner);
    await viewer.emit('game:join', ids.game);
    io.to(getPlayerRoom(ids.owner)).emit('player:active-game:update', ids.game);
    io.to(ids.game).emit('game:update', { _id: ids.game, currentTurn: 'black' });
    io.to(getPlayerRoom(ids.owner)).emit('player:active-game:update', null);
    await viewer.flush();
    assert.deepEqual(viewer.events(), [
        ['player:active-game:update', ids.game],
        ['game:update', { _id: ids.game, currentTurn: 'black' }],
        ['player:active-game:update', null],
    ]);
});

test('anonymous visitors cannot subscribe to personal matchmaking events', async t => {
    fixture(t);
    const viewer = await openSocket(t);
    await viewer.emit('matchmaking:join', ids.owner);
    assert.equal(viewer.socket.rooms.has(getMatchmakingRoom(ids.owner)), false);
});

test('game:join cannot access private rooms by passing a room name', async t => {
    fixture(t);
    const viewer = await openSocket(t);
    for (const room of [getMatchmakingRoom(ids.owner), getUserRoom(ids.owner), getPlayerRoom(ids.owner)]) {
        await viewer.emit('game:join', room);
        assert.equal(viewer.socket.rooms.has(room), false);
    }
});

test('malformed cookies, expired cookies and legacy auth tokens do not authenticate sockets', async t => {
    const exists = fixture(t);
    for (const credentials of [
        { cookie: 'chesshub_session=invalid', userId: ids.owner },
        auth(ids.owner, -1),
        { token: 'legacy-bearer' },
    ]) {
        const client = await openSocket(t, credentials);
        assert.equal(client.handshake, '44{"message":"Unauthorized"}');
    }
    assert.equal(exists.mock.callCount(), 0);
});

for (const failure of ['deleted user', 'database failure']) {
    test(`personal authentication fails closed for ${failure}`, async t => {
        const exists = fixture(t);
        if (failure === 'deleted user') exists.mock.mockImplementation(async () => null);
        else exists.mock.mockImplementation(async () => { throw new Error('private database details'); });
        const client = await openSocket(t, auth());
        assert.equal(client.handshake, failure === 'deleted user'
            ? '44{"message":"Unauthorized"}' : '44{"message":"Session check unavailable"}');
    });
}

test('the socket rejects a claimed user without a matching session cookie', async t => {
    fixture(t);
    const anonymous = await openSocket(t, { userId: ids.owner }, `&token=legacy&userId=${ids.owner}`);
    assert.equal(anonymous.handshake, '44{"message":"Unauthorized"}');

    const viewer = await openSocket(t, { ...auth(ids.viewer), userId: ids.owner });
    assert.equal(viewer.handshake, '44{"message":"Unauthorized"}');
});

test('Engine.IO blocks a foreign Origin for polling and WebSocket', async () => {
    const headers = { Origin: 'https://other.example', Cookie: auth().cookie };
    const response = await fetch(`${baseURL}/socket.io/?EIO=4&transport=polling`, { headers });
    assert.equal(response.status, 400);
    const socket = new WebSocket(`${baseURL.replace('http:', 'ws:')}/socket.io/?EIO=4&transport=websocket`, { headers });
    const [closed] = await new Promise<[CloseEvent]>(resolve => {
        socket.addEventListener('close', event => resolve([event]), { once: true });
    });
    assert.equal(closed.code, 1006);
});

test('HTTP logout disconnects the session socket and its cookie cannot reconnect', async t => {
    fixture(t);
    const credentials = auth();
    const client = await openSocket(t, credentials);
    const disconnected = once(client.socket, 'disconnect');
    const response = await fetch(`${baseURL}/auth/logout`, {
        method: 'POST', headers: { ...writeHeaders, Cookie: credentials.cookie },
    });
    assert.equal(response.status, 204);
    await disconnected;
    assert.equal((await openSocket(t, credentials)).handshake, '44{"message":"Unauthorized"}');
});

test('HTTP logout-all disconnects every account socket and leaves other accounts connected', { timeout: 5000 }, async t => {
    fixture(t);
    const first = auth();
    const second = auth();
    const unrelated = await openSocket(t, auth(ids.viewer));
    const clients = await Promise.all([openSocket(t, first), openSocket(t, second)]);
    const disconnected = Promise.all(clients.map(client => once(client.socket, 'disconnect', { signal: t.signal })));

    const response = await fetch(`${baseURL}/auth/logout-all`, {
        method: 'POST', headers: { ...writeHeaders, Cookie: first.cookie },
    });
    assert.equal(response.status, 204);
    await disconnected;
    await unrelated.flush();
    for (const credentials of [first, second]) {
        assert.equal((await openSocket(t, credentials)).handshake, '44{"message":"Unauthorized"}');
    }
});

test('only subscribed sockets of the affected account receive session changes', async t => {
    fixture(t);
    const [watching, idle, other, guest] = await Promise.all([
        openSocket(t, auth()), openSocket(t, auth()), openSocket(t, auth(ids.viewer)), openSocket(t),
    ]);
    await watching.emit('sessions:watch', null);
    await other.emit('sessions:watch', ids.owner);
    await guest.emit('sessions:watch', ids.owner);

    const password = 'test-session-password';
    const user = new UserModel({ _id: ids.owner, login: 'chess_player', password: await bcrypt.hash(password, 4) });
    t.mock.method(UserModel, 'findOne', async () => user);
    t.mock.method(mongoose.connection, 'transaction', async callback => callback({}));
    const login = async (previousCookie?: string) => {
        const response = await fetch(`${baseURL}/auth/login`, {
            method: 'POST',
            headers: {
                ...writeHeaders, 'Content-Type': 'application/json',
                ...(previousCookie ? { Cookie: previousCookie } : {}),
            },
            body: JSON.stringify({ login: user.login, password }),
        });
        assert.equal(response.status, 200);
        const cookie = response.headers.get('Set-Cookie');
        assert.ok(cookie);
        return cookie.split(';')[0];
    };

    const cookie = await login(await login());
    const logout = await fetch(`${baseURL}/auth/logout`, {
        method: 'POST', headers: { ...writeHeaders, Cookie: cookie },
    });
    assert.equal(logout.status, 204);
    const changes = () => watching.events().filter(([event]) => event === 'sessions:changed');
    await Promise.all([watching, idle, other, guest].map(client => client.flush()));
    assert.deepEqual(changes(), [['sessions:changed'], ['sessions:changed'], ['sessions:changed']]);
    for (const client of [idle, other, guest]) {
        assert.ok(!client.events().some(([event]) => event === 'sessions:changed'));
    }

    await watching.emit('sessions:unwatch', null);
    await login();
    await watching.flush();
    assert.equal(changes().length, 3);
});

for (const event of ['game:join', 'game:leave', 'player:watch', 'player:unwatch', 'player:presence:watch', 'player:presence:unwatch', 'matchmaking:join', 'matchmaking:leave']) {
    test(`${event} validates IDs including arrays and room prefixes`, async t => {
        fixture(t);
        const owner = await openSocket(t, auth());
        const before = [...owner.socket.rooms];
        for (const value of [null, '', 7, {}, { $ne: null }, [], [ids.game], [getUserRoom(ids.viewer)], getMatchmakingRoom(ids.viewer)]) {
            await owner.emit(event, value);
        }
        assert.deepEqual([...owner.socket.rooms], before);
    });
}

test('watching another profile never subscribes to its private search status', async t => {
    fixture(t);
    const owner = await openSocket(t, auth());
    const viewer = await openSocket(t, auth(ids.viewer));
    const anonymous = await openSocket(t);
    for (const client of [owner, viewer, anonymous]) await client.emit('player:watch', ids.owner);

    t.mock.method(mongoose.connection, 'transaction', async (fn: any) => fn({}));
    t.mock.method(UserModel, 'findByIdAndUpdate', async () => ({ _id: ids.owner, elo: 1000 }));
    t.mock.method(GameModel, 'findOne', async () => null);
    const started = new Date();
    const ticket = { _id: 'ticket', ownerId: ids.owner, ownerType: 'user', elo: 1000, mode: 'rapid', searchStartedAt: started };
    t.mock.method(MatchTicketModel, 'findOneAndUpdate', async () => ticket);
    t.mock.method(MatchTicketModel, 'findOne', () => ({ session: async () => null }));
    t.mock.method(MatchTicketModel, 'aggregate', async () => []);
    t.mock.method(MatchTicketModel, 'exists', async () => ({ _id: ticket._id }));
    t.mock.method(MatchTicketModel, 'deleteMany', async () => ({}));

    assert.equal((await gameService.findGame(ids.owner)).status, 'searching');
    await gameService.cancelSearch(ids.owner);
    io.to(getPlayerRoom(ids.owner)).emit('player:active-game:update', ids.game);
    for (const client of [owner, viewer, anonymous]) await client.flush();
    assert.deepEqual(owner.events(), [
        ['matchmaking:status:update', { searching: true, eloRange: 200, mode: 'rapid', searchStartedAt: started.toISOString() }],
        ['matchmaking:status:update', { searching: false, eloRange: null, searchStartedAt: null }],
        ['player:active-game:update', ids.game],
    ]);
    for (const client of [viewer, anonymous]) {
        assert.deepEqual(client.events(), [['player:active-game:update', ids.game]]);
    }
});

test('finding a match notifies spectators publicly and only each player personally', async t => {
    fixture(t);
    const owner = await openSocket(t, auth());
    const opponent = await openSocket(t, auth(ids.opponent));
    const viewer = await openSocket(t, auth(ids.viewer));
    await owner.emit('matchmaking:join', ids.owner.toUpperCase());
    await opponent.emit('matchmaking:join', ids.opponent);
    await viewer.emit('player:watch', ids.owner);
    await viewer.emit('matchmaking:join', ids.owner);
    await viewer.emit('game:join', getMatchmakingRoom(ids.owner));
    const ticket = { _id: 'first-ticket', ownerId: ids.owner, ownerType: 'user', elo: 1000, mode: 'rapid', searchStartedAt: new Date() };
    const otherTicket = { ...ticket, _id: 'second-ticket', ownerId: ids.opponent };
    t.mock.method(UserModel, 'findByIdAndUpdate', async () => ({ _id: ids.owner, elo: 1000 }));
    t.mock.method(UserModel, 'findById', (id: string) => {
        const user = { _id: id, elo: 1000 };
        return { then: (resolve: any) => resolve(user), session: async () => user };
    });
    t.mock.method(mongoose.connection, 'transaction', async (fn: any) => fn({}));
    t.mock.method(UserModel, 'updateOne', async () => ({ matchedCount: 1 }));
    t.mock.method(GameModel, 'exists', () => ({ session: async () => null }));
    t.mock.method(MatchTicketModel, 'find', () => ({ sort: () => ({ session: async () => [ticket, otherTicket] }) }));
    t.mock.method(GameModel, 'findOne', async () => null);
    t.mock.method(MatchTicketModel, 'findOneAndUpdate', async () => ticket);
    t.mock.method(MatchTicketModel, 'findOne', () => ({ session: async () => null }));
    t.mock.method(MatchTicketModel, 'aggregate', async () => [otherTicket]);
    const game = new GameModel({
        _id: ids.game,
        white: { playerType: 'user', playerId: ids.owner },
        black: { playerType: 'user', playerId: ids.opponent },
    });
    t.mock.method(GameModel, 'create', async () => [game]);
    t.mock.method(MatchTicketModel, 'deleteMany', async () => ({}));

    assert.equal((await gameService.findGame(ids.owner)).status, 'matched');
    for (const client of [owner, opponent, viewer]) await client.flush();
    const expected = [
        ['match:found', ids.game],
        ['matchmaking:status:update', { searching: false, eloRange: null, searchStartedAt: null }],
    ];
    assert.deepEqual(owner.events(), expected);
    assert.deepEqual(opponent.events(), expected);
    assert.deepEqual(viewer.events(), [['player:active-game:update', ids.game]]);
});

test('queue subscribers receive aggregate counts on entry and after a search is cancelled', async t => {
    fixture(t);
    const owner = await openSocket(t, auth());
    const anonymous = await openSocket(t);
    let blitzCount = 2;
    const aggregate = t.mock.method(MatchTicketModel, 'aggregate', async () => [{ _id: 'blitz', count: blitzCount }]);
    t.mock.method(mongoose.connection, 'transaction', async (fn: any) => fn({}));
    t.mock.method(UserModel, 'findByIdAndUpdate', async () => ({ _id: ids.owner }));
    t.mock.method(MatchTicketModel, 'deleteMany', async () => ({ deletedCount: 1 }));

    await anonymous.emit('matchmaking:counts:watch', null);
    assert.equal(aggregate.mock.callCount(), 0);
    await owner.emit('matchmaking:counts:watch', null);
    await owner.waitForPacket(packet => packet.startsWith('42["matchmaking:counts:update"'));
    assert.deepEqual(owner.events(), [['matchmaking:counts:update', { bullet: 0, blitz: 2, rapid: 0 }]]);

    blitzCount = 1;
    await gameService.cancelSearch(ids.owner);
    await owner.waitForPacket(packet => packet === '42["matchmaking:counts:update",{"bullet":0,"blitz":1,"rapid":0}]');
    await anonymous.flush();
    assert.deepEqual(anonymous.events(), []);

    await owner.emit('matchmaking:counts:unwatch', null);
    await gameService.cancelSearch(ids.owner);
    assert.equal(aggregate.mock.callCount(), 2);
});

test('unwatching a profile or leaving matchmaking does not remove personal status access', async t => {
    fixture(t);
    const owner = await openSocket(t, auth());
    await owner.emit('player:watch', ids.owner);
    await owner.emit('matchmaking:join', ids.owner);
    await owner.emit('player:unwatch', ids.owner);
    await owner.emit('matchmaking:leave', ids.owner);
    assert.equal(owner.socket.rooms.has(getPlayerRoom(ids.owner)), false);
    assert.equal(owner.socket.rooms.has(getMatchmakingRoom(ids.owner)), false);
    assert.equal(owner.socket.rooms.has(getUserRoom(ids.owner)), true);
    io.to(getUserRoom(ids.owner)).emit('matchmaking:status:update', { searching: false });
    await owner.flush();
    assert.deepEqual(owner.events(), [['matchmaking:status:update', { searching: false }]]);
});

test('a spectator can load a profile, open its game and receive real moves without mutation rights', async t => {
    fixture(t);
    t.mock.method(UserModel, 'find', () => ({ lean: async () => [] }));
    t.mock.method(BotModel, 'find', () => ({ lean: async () => [] }));
    const game = new GameModel({
        _id: ids.game,
        white: { playerType: 'user', playerId: ids.owner },
        black: { playerType: 'user', playerId: ids.opponent },
        pieces: structuredClone(initialPieces),
    });
    t.mock.method(GameModel, 'findById', async () => game);
    t.mock.method(GameModel, 'findOne', async () => game);
    t.mock.method(UserModel, 'findById', async () => ({ _id: ids.owner, name: 'Player' }));
    t.mock.method(game, 'save', async () => game);
    const viewer = await openSocket(t, auth(ids.viewer));
    const headers = { ...writeHeaders, Cookie: auth(ids.viewer).cookie };
    const profile = await fetch(`${baseURL}/players/profile/${ids.owner}`, { headers });
    assert.equal(profile.status, 200);
    assert.equal((await profile.json()).user.id, ids.owner);
    const active = await fetch(`${baseURL}/players/active-game/${ids.owner}`, { headers });
    assert.equal(active.status, 200);
    assert.equal((await active.json()).game._id, ids.game);
    await viewer.emit('player:watch', ids.owner);
    const snapshot = await fetch(`${baseURL}/game/by-id/${ids.game}`);
    assert.equal(snapshot.status, 200);
    assert.equal((await snapshot.json()).game._id, ids.game);
    await viewer.emit('game:join', ids.game);

    const body = { gameId: ids.game, pieceID: 'wp5', targetSquare: 'e4' };
    const forbidden = await fetch(`${baseURL}/game/move`, {
        method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    assert.equal(forbidden.status, 403);
    const played = await fetch(`${baseURL}/game/move`, {
        method: 'POST',
        headers: { ...writeHeaders, Cookie: auth().cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    });
    assert.equal(played.status, 200);
    await viewer.flush();
    const [[event, update]] = viewer.events();
    assert.equal(event, 'game:update');
    assert.equal(update.currentTurn, 'black');
    assert.equal(update.pieces.find((piece: any) => piece.id === 'wp5').square, 'e4');
    await viewer.emit('game:leave', ids.game);
    await viewer.emit('player:unwatch', ids.owner);
    assert.equal(viewer.socket.rooms.has(ids.game), false);
    assert.equal(viewer.socket.rooms.has(getPlayerRoom(ids.owner)), false);
});

test('reconnection reauthenticates private rooms and permits public resubscriptions', async t => {
    const exists = fixture(t);
    const first = await openSocket(t, auth());
    await first.emit('player:watch', ids.opponent);
    await first.emit('game:join', ids.game);
    await first.emit('matchmaking:join', ids.owner);
    const oldSocket = first.socket;
    const disconnected = once(oldSocket, 'disconnect');
    first.client.close();
    await disconnected;
    assert.equal(oldSocket.rooms.size, 0);
    const second = await openSocket(t, auth());
    assert.equal(exists.mock.callCount(), 4);
    assert.equal(second.socket.rooms.has(getUserRoom(ids.owner)), true);
    assert.equal(second.socket.rooms.has(getMatchmakingRoom(ids.owner)), false);
    await second.emit('player:watch', ids.opponent);
    await second.emit('game:join', ids.game);
    await second.emit('matchmaking:join', ids.owner);
    io.to(ids.game).emit('game:update', { _id: ids.game, currentTurn: 'black' });
    io.to(getUserRoom(ids.owner)).emit('matchmaking:status:update', { searching: false });
    await second.flush();
    assert.deepEqual(second.events(), [
        ['game:update', { _id: ids.game, currentTurn: 'black' }],
        ['matchmaking:status:update', { searching: false }],
    ]);
});

test('switching accounts cannot carry over another account\'s private rooms', async t => {
    fixture(t);
    const first = await openSocket(t, auth());
    await first.emit('matchmaking:join', ids.owner);
    const disconnected = once(first.socket, 'disconnect');
    first.client.close();
    await disconnected;
    const second = await openSocket(t, auth(ids.viewer));
    await second.emit('matchmaking:join', ids.owner);
    assert.equal(second.socket.rooms.has(getUserRoom(ids.owner)), false);
    assert.equal(second.socket.rooms.has(getMatchmakingRoom(ids.owner)), false);
    assert.equal(second.socket.rooms.has(getUserRoom(ids.viewer)), true);
    io.to(getUserRoom(ids.owner)).emit('matchmaking:status:update', { searching: true });
    io.to(getMatchmakingRoom(ids.owner)).emit('match:found', ids.game);
    await second.flush();
    assert.deepEqual(second.events(), []);
});

test('reconnection cannot restore private access for a deleted account', async t => {
    const exists = fixture(t);
    const first = await openSocket(t, auth());
    const disconnected = once(first.socket, 'disconnect');
    first.client.close();
    await disconnected;
    exists.mock.mockImplementation(async () => null);
    const second = await openSocket(t, auth());
    assert.equal(second.handshake, '44{"message":"Unauthorized"}');
});

test('expired sessions are disconnected and lose both personal rooms', async t => {
    fixture(t);
    const credentials = auth(ids.owner, 500);
    const client = await openSocket(t, credentials);
    const socket = client.socket;
    await client.emit('matchmaking:join', ids.owner);
    assert.equal(socket.rooms.has(getMatchmakingRoom(ids.owner)), true);
    const [reason] = await once(socket, 'disconnect');
    assert.equal(reason, 'server namespace disconnect');
    assert.equal(socket.rooms.size, 0);
    assert.equal(io.sockets.adapter.rooms.has(getUserRoom(ids.owner)), false);
    assert.equal(io.sockets.adapter.rooms.has(getMatchmakingRoom(ids.owner)), false);
    const reconnected = await openSocket(t, credentials);
    assert.equal(reconnected.handshake, '44{"message":"Unauthorized"}');
});

test('only the waiting player may queue moves, with no public preview or extra clock delay', async t => {
    fixture(t);
    const game = new GameModel({
        _id: ids.game, __v: 0, pieces: initialPieces,
        white: { playerType: 'user', playerId: ids.owner },
        black: { playerType: 'user', playerId: ids.opponent },
        clock: { whiteMs: 20000, blackMs: 10000, deadlineAt: new Date(Date.now() + 20000) },
    });
    t.mock.method(GameModel, 'findById', async () => game);
    t.mock.method(game, 'save', async () => { game.__v++; return game; });
    let mode = 'single';
    t.mock.method(UserModel, 'findById', async () => ({ premoveMode: mode }));
    const white = await openSocket(t, auth());
    const black = await openSocket(t, auth(ids.opponent));
    const spectator = await openSocket(t, auth(ids.viewer));
    const guest = await openSocket(t);
    let seq = 0;
    const e5 = { pieceID: 'bp5', from: 'e7', targetSquare: 'e5' };
    const nc6 = { pieceID: 'bn1', from: 'b8', targetSquare: 'c6' };
    async function queue(client: typeof black, moves: unknown[], version = 0) {
        const id = ++seq;
        client.client.send(`42${id}${JSON.stringify(['game:premoves', { gameId: ids.game, version, moves }])}`);
        const response = await client.waitForPacket(packet => packet.startsWith(`43${id}[`));
        return JSON.parse(response.slice(2 + String(id).length))[0];
    }
    assert.equal(await queue(black, [e5]), false);
    for (const client of [white, black, spectator, guest]) await client.emit('game:join', ids.game);
    for (const client of [white, spectator, guest]) assert.equal(await queue(client, [e5]), false);
    assert.equal(await queue(black, [e5], 1), false);
    assert.equal(await queue(black, [{ ...e5, promotion: 'k' }]), false);
    assert.equal(await queue(black, [{ ...e5, requiresOccupiedTarget: 'true' }]), false);
    assert.equal(await queue(black, [{ ...e5, targetSquare: 'e9' }]), false);
    assert.equal(await queue(black, [{ pieceID: 'wp5', from: 'e2', targetSquare: 'e4' }]), false);
    assert.equal(await queue(black, [e5, nc6]), false);
    mode = 'off';
    assert.equal(await queue(black, [e5]), false);
    mode = 'unlimited';
    assert.equal(await queue(black, [e5, nc6]), true);
    for (const client of [white, spectator, guest]) {
        await client.flush();
        assert.deepEqual(client.events(), []);
    }
    const first = await gameService.makeMove(ids.owner, ids.game, 'wp5', 'e4');
    assert.deepEqual(first.game.moves, [{
        whiteMove: 'e4', blackMove: 'e5', whiteClockMs: game.clock?.whiteMs, blackClockMs: 9900,
    }]);
    assert.equal(game.currentTurn, 'white');
    assert.equal(game.clock?.blackMs, 9900);
    assert.equal(game.positionHistory.length, 2);
    for (const client of [white, spectator, guest]) {
        await client.flush();
        assert.equal(client.events().length, 1);
        assert.doesNotMatch(JSON.stringify(client.events()), /premoves|targetSquare|Nc6/);
    }
    const next = await gameService.makeMove(ids.owner, ids.game, 'wn2', 'f3');
    assert.equal(next.game.moves[1].blackMove, 'Nc6');
    assert.equal(game.clock?.blackMs, 9800);
    assert.equal(game.positionHistory.length, 4);
    assert.equal(await queue(black, [{ pieceID: 'bp4', from: 'd7', targetSquare: 'd5' }], 2), true);
    assert.equal(await queue(black, [], 2), true);
    await gameService.makeMove(ids.owner, ids.game, 'wp4', 'd4');
    assert.equal(game.currentTurn, 'black');
    assert.equal(game.positionHistory.length, 5);
});

test('only authenticated presence watchers see first connect and last disconnect', async t => {
    fixture(t);
    const viewer = await openSocket(t, auth(ids.viewer));
    const guest = await openSocket(t);
    for (const client of [viewer, guest]) await client.emit('player:presence:watch', ids.opponent);
    const first = await openSocket(t, auth(ids.opponent));
    const second = await openSocket(t, auth(ids.opponent));
    const headers = { Cookie: sessionCookie(ids.viewer) };
    const url = `${baseURL}/players/presence/${ids.opponent}`;
    assert.equal((await fetch(url)).status, 401);
    assert.deepEqual(await (await fetch(url, { headers })).json(), { playerId: ids.opponent, online: true });
    for (const tab of [first, second]) {
        const closed = once(tab.socket, 'disconnect');
        tab.client.close();
        await closed;
        await viewer.flush();
        assert.equal(viewer.events().length, tab === first ? 1 : 2);
    }
    await viewer.emit('player:presence:unwatch', ids.opponent);
    await openSocket(t, auth(ids.opponent));
    await viewer.flush();
    await guest.flush();
    assert.deepEqual(guest.events(), []);
    assert.deepEqual(viewer.events(), [
        ['player:presence:update', { playerId: ids.opponent, online: true }],
        ['player:presence:update', { playerId: ids.opponent, online: false }],
    ]);
});

test('bot presence follows disabling and reactivation in snapshots and live updates', async t => {
    fixture(t);
    const viewer = await openSocket(t, auth(ids.viewer));
    const bot = { _id: ids.opponent, status: 'searching', save: async () => {} };
    t.mock.method(BotModel, 'findById', async () => bot);
    t.mock.method(BotModel, 'exists', async filter => {
        assert.deepEqual(filter, { _id: ids.opponent, status: { $ne: 'disabled' } });
        return bot.status === 'disabled' ? null : bot;
    });
    t.mock.method(MatchTicketModel, 'deleteMany', async () => ({ deletedCount: 0 }));
    t.mock.method(botQueueService, 'scheduleBotSearch', () => {});
    const headers = { Cookie: sessionCookie(ids.viewer) };
    const snapshot = async () => (await fetch(`${baseURL}/players/presence/${ids.opponent}`, { headers })).json();

    await viewer.emit('player:presence:watch', ids.opponent);
    assert.equal((await snapshot()).online, true);
    await adminService.disableBot(ids.opponent);
    assert.equal((await snapshot()).online, false);
    await adminService.activateBot(ids.opponent);
    assert.equal((await snapshot()).online, true);
    await viewer.flush();
    assert.deepEqual(viewer.events(), [
        ['player:presence:update', { playerId: ids.opponent, online: false }],
        ['player:presence:update', { playerId: ids.opponent, online: true }],
    ]);
});
