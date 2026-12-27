import { protectBrowserWrites } from '../src/middleware/browser.middleware';
import { sessionCookie, stubSessionStore, CLIENT_ORIGIN, writeHeaders } from './fixtures/session';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, beforeEach, test, type TestContext } from 'node:test';
import express from 'express';
import mongoose from 'mongoose';
import gameRoutes from '../src/routes/game.routes';
import adminRoutes from '../src/routes/admin.routes';
import { GameSettingsModel } from '../src/models/GameSettings.model';
import { GameModel } from '../src/models/Game.model';
import { MatchTicketModel } from '../src/models/MatchTicket.model';
import { UserModel } from '../src/models/User.model';
import { BotModel } from '../src/models/Bot.model';
import { initialPieces } from '../src/chess/initialPieces';
import { setPremoves, cancelPremoves } from '../src/services/premove.service';
import { gameService } from '../src/services/game.service';
import { botService } from '../src/services/bot.service';
import { botQueueService } from '../src/services/botQueue.service';
import { StockfishEngine } from '../src/engines/StockfishEngine';
import { initSocket } from '../src/socket/socket';

const ids = {
    game: '507f1f77bcf86cd799439010',
    white: '507f1f77bcf86cd799439011',
    black: '507f1f77bcf86cd799439012',
    outsider: '507f1f77bcf86cd799439013',
};
const app = express();
app.set('env', 'test');
app.use(protectBrowserWrites(CLIENT_ORIGIN));
app.use(express.json());
app.use('/game', gameRoutes);
app.use('/admin', adminRoutes);
const server = createServer(app);
let baseURL: string;
let io: ReturnType<typeof initSocket>;

beforeEach(t => {
    stubSessionStore(t);
    t.mock.method(UserModel, 'find', () => ({ lean: async () => [] }));
    t.mock.method(BotModel, 'find', () => ({ lean: async () => [] }));
});

before(async () => {
    io = initSocket(server);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    baseURL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
    await new Promise<void>(resolve => io.close(() => resolve()));
});

function fixture(t: TestContext, overrides: Record<string, unknown> = {}) {
    const game = new GameModel({
        _id: ids.game,
        white: { playerType: 'user', playerId: ids.white },
        black: { playerType: 'user', playerId: ids.black },
        pieces: structuredClone(initialPieces),
        __v: 0,
        ...overrides,
    });
    t.mock.method(mongoose.connection, 'transaction', async (fn: any) => fn({}));
    t.mock.method(MatchTicketModel, 'deleteMany', async () => ({ deletedCount: 0 }));
    t.mock.method(GameModel, 'exists', () => ({ session: async () => ({ _id: ids.game }) }));
    const save = t.mock.method(game, 'save', async () => game);
    const find = t.mock.method(GameModel, 'findById', async () => game);
    const elo = t.mock.method(UserModel, 'findByIdAndUpdate', async () => null);
    const gameSettings = t.mock.method(GameSettingsModel.collection, 'findOne', async () => null);
    const findUser = t.mock.method(UserModel, 'findById', async () => null);
    const broadcast = t.mock.fn();
    const emit = t.mock.method(io, 'to', () => ({ emit: broadcast }));
    const botTurn = t.mock.method(botService, 'makeBotMove');
    const findAndUpdate = t.mock.method(GameModel, 'findOneAndUpdate', (_filter: any, update: any) => {
        if (update.$inc) {
            game.set(update.$set);
            game.__v += update.$inc.__v;
            return Promise.resolve(game);
        }
        return { select: () => ({ lean: async () =>
            game.status === 'active' && game[game.currentTurn].playerType === 'bot' ? game.toObject() : null,
        }) };
    });
    t.mock.method(console, 'log', () => {});
    return { game, save, find, findUser, findAndUpdate, elo, emit, broadcast, botTurn, gameSettings };
}

async function request(path: string, body?: unknown, userId?: string) {
    const response = await fetch(`${baseURL}/game${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
            ...writeHeaders, 'Content-Type': 'application/json',
            ...(userId ? { Cookie: sessionCookie(userId) } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const content = await response.text();
    return {
        status: response.status,
        body: response.headers.get('content-type')?.includes('application/json') ? JSON.parse(content) : content,
    };
}

const move = { gameId: ids.game, pieceID: 'wp5', targetSquare: 'e4' };
const finish = { gameId: ids.game, winner: 'white', finishedReason: 'checkmate', moves: [] };

test('outsider cannot move a piece in another game', async t => {
    const { game, save, elo, emit, botTurn } = fixture(t);
    const before = game.toObject();
    const result = await request('/move', move, ids.outsider);
    assert.equal(result.status, 403);
    assert.deepEqual(game.toObject(), before);
    assert.equal(save.mock.callCount(), 0);
    assert.equal(elo.mock.callCount(), 0);
    assert.equal(emit.mock.callCount(), 0);
    assert.equal(botTurn.mock.callCount(), 0);
});

test('outsider cannot finish another game by claiming checkmate', async t => {
    const { game, save, elo, emit } = fixture(t);
    const before = game.toObject();
    const result = await request('/finish', finish, ids.outsider);
    assert.equal(result.status, 403);
    assert.deepEqual(game.toObject(), before);
    assert.equal(save.mock.callCount(), 0);
    assert.equal(elo.mock.callCount(), 0);
    assert.equal(emit.mock.callCount(), 0);
});

for (const reason of ['resignation', 'stalemate', 'fifty-move-draw', 'threefold-repetition-draw', 'insufficient-material-draw', 'timeout', 'anything']) {
    test(`outsider cannot finish a game using ${reason}`, async t => {
        const { game, save, elo, emit } = fixture(t);
        const before = game.toObject();
        const result = await request('/finish', { ...finish, finishedReason: reason }, ids.outsider);
        assert.equal(result.status, 403);
        assert.deepEqual(game.toObject(), before);
        assert.equal(save.mock.callCount(), 0);
        assert.equal(elo.mock.callCount(), 0);
        assert.equal(emit.mock.callCount(), 0);
    });
}

for (const [path, body] of [['/move', move], ['/finish', finish]] as const) {
    test(`${path} requires a valid session cookie`, async t => {
        const { find } = fixture(t);
        assert.equal((await request(path, body)).status, 401);
        for (const token of [
            'invalid-token',
            'chesshub_session=invalid',
            sessionCookie(ids.white, -1),
            'chesshub_session=malformed',
        ]) {
            const response = await fetch(`${baseURL}/game${path}`, {
                method: 'POST',
                headers: { ...writeHeaders, 'Content-Type': 'application/json', Cookie: token },
                body: JSON.stringify(body),
            });
            assert.equal(response.status, 401);
        }
        assert.equal(find.mock.callCount(), 0);
    });

    test(`${path} ignores a participant identity supplied in the body`, async t => {
        const { save, emit } = fixture(t);
        const result = await request(path, { ...body, userId: ids.white, userID: ids.white, playerId: ids.white }, ids.outsider);
        assert.equal(result.status, 403);
        assert.equal(save.mock.callCount(), 0);
        assert.equal(emit.mock.callCount(), 0);
    });

    test(`${path} rejects missing games`, async t => {
        const { find, save } = fixture(t);
        find.mock.mockImplementation(async () => null);
        assert.equal((await request(path, body, ids.white)).status, 404);
        assert.equal(save.mock.callCount(), 0);
    });

    test(`${path} preserves the stored result of finished games`, async t => {
        const { game, save, elo, emit } = fixture(t, { status: 'finished', winner: 'black', finishedReason: 'resignation' });
        const before = game.toObject();
        const result = await request(path, body, ids.white);
        assert.equal(result.status, path === '/finish' ? 200 : 400);
        if (path === '/finish') assert.equal(result.body.game.winner, 'black');
        assert.deepEqual(game.toObject(), before);
        assert.equal(save.mock.callCount(), 0);
        assert.equal(elo.mock.callCount(), 0);
        assert.equal(emit.mock.callCount(), 0);
    });

    test(`${path} reports database failures without emitting updates`, async t => {
        const { find, emit } = fixture(t);
        find.mock.mockImplementation(async () => { throw new Error('database unavailable'); });
        const result = await request(path, body, ids.white);
        assert.deepEqual(result, { status: 500, body: { message: 'Server error' } });
        assert.equal(emit.mock.callCount(), 0);
    });
}

for (const [turn, user, attemptedMove] of [
    ['white', ids.black, move],
    ['black', ids.white, { ...move, pieceID: 'bp5', targetSquare: 'e5' }],
] as const) {
    test(`${user} cannot act during ${turn}'s turn even using the active side's piece`, async t => {
        const { game, save, emit } = fixture(t, { currentTurn: turn });
        const before = game.toObject();
        assert.equal((await request('/move', attemptedMove, user)).status, 403);
        assert.deepEqual(game.toObject(), before);
        assert.equal(save.mock.callCount(), 0);
        assert.equal(emit.mock.callCount(), 0);
    });
}

for (const [turn, user, attemptedMove] of [
    ['white', ids.white, { ...move, pieceID: 'bp5', targetSquare: 'e5' }],
    ['black', ids.black, move],
] as const) {
    test(`${turn} cannot move the opponent's piece on their own turn`, async t => {
        const { game, save, emit } = fixture(t, { currentTurn: turn });
        const before = game.toObject();
        assert.equal((await request('/move', attemptedMove, user)).status, 400);
        assert.deepEqual(game.toObject(), before);
        assert.equal(save.mock.callCount(), 0);
        assert.equal(emit.mock.callCount(), 0);
    });
}

test('both participants can make legal moves in turn', async t => {
    const { game, save, emit, broadcast, botTurn } = fixture(t);
    const white = await request('/move', move, ids.white);
    assert.equal(white.status, 200);
    assert.equal(white.body.game.currentTurn, 'black');
    assert.equal(white.body.game.pieces.find((p: any) => p.id === 'wp5').square, 'e4');
    assert.equal(white.body.gameStatus, 'playing');
    assert.equal(typeof white.body.game.moveMeta.isCapture, 'boolean');
    assert.equal((await request('/move', { ...move, pieceID: 'wp4', targetSquare: 'd4' }, ids.white)).status, 403);
    const black = await request('/move', { ...move, pieceID: 'bp5', targetSquare: 'e5' }, ids.black);
    assert.equal(black.status, 200);
    assert.equal(black.body.game.currentTurn, 'white');
    assert.equal(game.moves.length, 1);
    const expectedHistory = [
        'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3',
        'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq e6',
    ];
    assert.deepEqual(white.body.game.positionHistory, expectedHistory.slice(0, 1));
    assert.deepEqual(black.body.game.positionHistory, expectedHistory);
    assert.deepEqual(broadcast.mock.calls.map(call => [call.arguments[0], call.arguments[1].positionHistory]), [
        ['game:update', expectedHistory.slice(0, 1)],
        ['game:update', expectedHistory],
    ]);
    assert.equal(save.mock.callCount(), 2);
    assert.equal(emit.mock.callCount(), 2);
    assert.equal(botTurn.mock.callCount(), 0);
});

for (const [user, winner] of [[ids.white, 'black'], [ids.black, 'white']] as const) {
    test(`${user} may resign out of turn but cannot select the winner or overwrite move history`, async t => {
        const history = [{ whiteMove: 'e4', blackMove: 'e5' }];
        const { game, save, elo } = fixture(t, { currentTurn: user === ids.white ? 'black' : 'white', moves: history });
        const result = await request('/finish', {
            ...finish, finishedReason: 'resignation', winner: user === ids.white ? 'white' : 'black', moves: [{ whiteMove: 'forged' }],
        }, user);
        assert.equal(result.status, 200);
        assert.equal(result.body.game.winner, winner);
        assert.deepEqual(result.body.game.moves, history);
        assert.equal(game.status, 'finished');
        assert.ok(game.finishedAt instanceof Date);
        assert.equal(result.body.game.finishedAt, game.finishedAt.toISOString());
        const finishedAt = game.finishedAt.getTime();
        assert.equal(save.mock.callCount(), 1);
        assert.deepEqual(elo.mock.calls.map(call => call.arguments.slice(0, 2)), [
            [game[winner].playerId, { $inc: { elo: 24 } }],
            [game[winner === 'white' ? 'black' : 'white'].playerId, { $inc: { elo: -24 } }],
        ]);
        assert.equal((await request('/finish', { ...finish, finishedReason: 'resignation' }, user)).status, 200);
        assert.equal(game.finishedAt.getTime(), finishedAt);
        assert.equal(save.mock.callCount(), 1);
        assert.equal(elo.mock.callCount(), 2);
    });
}

const gameSettingsRoute = '/admin/tools/game-settings';

function settingsRequest(userId?: string, body?: unknown) {
    return fetch(baseURL + gameSettingsRoute, {
        method: body === undefined ? 'GET' : 'PATCH',
        headers: {
            ...writeHeaders, 'Content-Type': 'application/json',
            ...(userId ? { Cookie: sessionCookie(userId) } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
}

test('game settings require an admin session and a boolean value', async t => {
    const { findUser, gameSettings } = fixture(t);
    const write = t.mock.method(GameSettingsModel.collection, 'updateOne', async () => ({ acknowledged: true }));
    findUser.mock.mockImplementation(async id => ({ role: id === ids.white ? 'admin' : 'user' }));

    for (const body of [undefined, { unratedGames: true }]) {
        assert.equal((await settingsRequest(undefined, body)).status, 401);
        assert.equal((await settingsRequest(ids.black, body)).status, 403);
    }
    for (const body of [{}, { unratedGames: null }, { unratedGames: 'true' }]) {
        assert.equal((await settingsRequest(ids.white, body)).status, 400);
    }
    assert.equal(gameSettings.mock.callCount(), 0);
    assert.equal(write.mock.callCount(), 0);
});

test('the admin switch suppresses rating writes on completion and turning it off restores them', async t => {
    const { game, save, find, findUser, elo, broadcast, gameSettings } = fixture(t, {
        mode: 'blitz',
        moves: [{ whiteMove: 'e4', blackMove: 'e5' }],
        black: { playerType: 'bot', playerId: ids.black, engine: 'stockfish', elo: 1000 },
    });
    let unratedGames: boolean | undefined;
    findUser.mock.mockImplementation(async () => ({ role: 'admin' }));
    gameSettings.mock.mockImplementation(async ({ _id }) => {
        assert.equal(_id, 'global');
        return unratedGames === undefined ? null : { _id, unratedGames };
    });
    t.mock.method(GameSettingsModel.collection, 'updateOne', async (filter, update, options) => {
        assert.deepEqual(filter, { _id: 'global' });
        assert.equal(options.upsert, true);
        unratedGames = update.$set.unratedGames;
        return { acknowledged: true };
    });
    const botSave = t.mock.fn(async () => {});
    const bot = { _id: game.black.playerId, status: 'playing', save: botSave };
    t.mock.method(BotModel, 'findById', async () => bot);
    const botRating = t.mock.method(BotModel, 'findByIdAndUpdate', async () => null);
    t.mock.method(botQueueService, 'scheduleBotSearch', () => {});

    const initial = await settingsRequest(ids.white);
    assert.equal(initial.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await initial.json(), { unratedGames: false });
    assert.deepEqual(await (await settingsRequest(ids.white, { unratedGames: true })).json(), { unratedGames: true });
    assert.deepEqual(await (await settingsRequest(ids.white)).json(), { unratedGames: true });

    const resignation = { gameId: ids.game, finishedReason: 'resignation' };
    const result = await request('/finish', resignation, ids.white);
    assert.equal(result.status, 200);
    assert.equal(result.body.game.status, 'finished');
    assert.equal(result.body.game.winner, 'black');
    assert.ok(game.finishedAt instanceof Date);
    assert.deepEqual(result.body.game.moves, [{ whiteMove: 'e4', blackMove: 'e5' }]);
    assert.equal('unratedGames' in result.body.game, false);
    assert.equal(save.mock.callCount(), 1);
    assert.equal(bot.status, 'idle');
    assert.equal(botSave.mock.callCount(), 1);
    assert.equal(elo.mock.callCount(), 0);
    assert.equal(botRating.mock.callCount(), 0);
    assert.equal(broadcast.mock.calls.some(call => call.arguments[0] === 'user:ratings:update'), false);

    assert.deepEqual(await (await settingsRequest(ids.white, { unratedGames: false })).json(), { unratedGames: false });
    assert.equal((await request('/finish', resignation, ids.white)).status, 200);
    assert.equal(elo.mock.callCount(), 0);

    const nextGame = new GameModel({
        _id: ids.game, white: game.white, black: game.black, mode: 'blitz', pieces: initialPieces,
    });
    t.mock.method(nextGame, 'save', async () => nextGame);
    find.mock.mockImplementation(async () => nextGame);
    bot.status = 'playing';
    assert.equal((await request('/finish', resignation, ids.white)).status, 200);
    assert.equal(elo.mock.callCount(), 1);
    assert.equal(botRating.mock.callCount(), 1);
});

test('finishing a game persists its date and keeps the starting player ratings', async t => {
    const { game, save, elo } = fixture(t, {
        white: { playerType: 'user', playerId: ids.white, name: 'White', elo: 1200, avatarURL: '/white.png' },
        black: { playerType: 'user', playerId: ids.black, name: 'Black', elo: 1300, avatarURL: '/black.png' },
    });
    const snapshots = { white: game.white.toObject(), black: game.black.toObject() };
    const startedAt = Date.now();
    save.mock.mockImplementation(async () => {
        assert.ok(game.finishedAt instanceof Date);
        assert.equal(elo.mock.callCount(), 0);
        return game;
    });
    const result = await request('/finish', { gameId: ids.game, finishedReason: 'resignation' }, ids.white);
    assert.equal(result.status, 200);
    assert.ok(game.finishedAt!.getTime() >= startedAt && game.finishedAt!.getTime() <= Date.now());
    assert.deepEqual({ white: game.white.toObject(), black: game.black.toObject() }, snapshots);
    assert.equal(save.mock.callCount(), 1);
    assert.equal(elo.mock.callCount(), 2);
});

for (const reason of ['checkmate', 'stalemate', 'fifty-move-draw', 'threefold-repetition-draw', 'insufficient-material-draw', 'timeout', 'agreement', 'playing']) {
    test(`participant cannot invent a ${reason} result in a playing position`, async t => {
        const { game, save, elo, emit } = fixture(t);
        const before = game.toObject();
        assert.equal((await request('/finish', { ...finish, finishedReason: reason }, ids.white)).status, 400);
        assert.deepEqual(game.toObject(), before);
        assert.equal(save.mock.callCount(), 0);
        assert.equal(elo.mock.callCount(), 0);
        assert.equal(emit.mock.callCount(), 0);
    });
}

test('checkmate is detected and finalized by the server after a legal move', async t => {
    const { game, elo } = fixture(t);
    for (const [user, pieceID, targetSquare] of [
        [ids.white, 'wp6', 'f3'], [ids.black, 'bp5', 'e5'], [ids.white, 'wp7', 'g4'], [ids.black, 'bq1', 'h4'],
    ]) {
        const result = await request('/move', { gameId: ids.game, pieceID, targetSquare }, user);
        assert.equal(result.status, 200);
    }
    assert.equal(game.status, 'finished');
    assert.equal(game.winner, 'black');
    assert.equal(game.finishedReason, 'checkmate');
    assert.ok(game.finishedAt instanceof Date);
    assert.equal(elo.mock.callCount(), 2);
    const repeatedFinish = await request('/finish', finish, ids.white);
    assert.equal(repeatedFinish.status, 200);
    assert.equal(repeatedFinish.body.game.winner, 'black');
    assert.equal(elo.mock.callCount(), 2);
});

const checkmatePieces = [
    { id: 'wk1', piece: 'wk', square: 'a1' },
    { id: 'bq1', piece: 'bq', square: 'b2' },
    { id: 'bk1', piece: 'bk', square: 'c3' },
];
const kingsOnly = [
    { id: 'wk1', piece: 'wk', square: 'a1' },
    { id: 'bk1', piece: 'bk', square: 'h8' },
];

for (const [reason, overrides, winner] of [
    ['checkmate', { pieces: checkmatePieces }, 'black'],
    ['stalemate', { pieces: [checkmatePieces[0], { id: 'bq1', piece: 'bq', square: 'b3' }, checkmatePieces[2]] }, 'draw'],
    ['insufficient-material-draw', { pieces: kingsOnly }, 'draw'],
    ['fifty-move-draw', { halfmoveClock: 100 }, 'draw'],
    ['threefold-repetition-draw', { positionHistory: ['position', 'position', 'position'] }, 'draw'],
] as const) {
    test(`participant can finalize a server-confirmed ${reason} without trusting submitted result/history`, async t => {
        const history = [{ whiteMove: 'stored move' }];
        const { elo, save } = fixture(t, { ...overrides, moves: history });
        const result = await request('/finish', { ...finish, finishedReason: reason, winner: 'white', moves: [{ whiteMove: 'forged' }] }, ids.white);
        assert.equal(result.status, 200);
        assert.equal(result.body.game.winner, winner);
        assert.equal(result.body.game.finishedReason, reason);
        assert.ok(!Number.isNaN(Date.parse(result.body.game.finishedAt)));
        assert.deepEqual(result.body.game.moves, history);
        assert.equal(save.mock.callCount(), 1);
        assert.equal(elo.mock.callCount(), winner === 'draw' ? 0 : 2);
    });
}

for (const overrides of [
    { pieces: checkmatePieces },
    { white: { playerType: 'bot', playerId: ids.white, engine: 'stockfish' } },
]) {
    test('public game lookup never finishes a game or schedules bot moves', async t => {
        const { game, save, elo, emit, botTurn } = fixture(t, overrides);
        const before = game.toObject();
        for (const user of [undefined, ids.outsider]) {
            assert.equal((await request(`/by-id/${ids.game}`, undefined, user)).status, 200);
        }
        assert.deepEqual(game.toObject(), before);
        assert.equal(save.mock.callCount(), 0);
        assert.equal(elo.mock.callCount(), 0);
        assert.equal(emit.mock.callCount(), 0);
        assert.equal(botTurn.mock.callCount(), 0);
    });
}

for (const [path, body] of [['/move', move], ['/finish', { ...finish, finishedReason: 'resignation' }]] as const) {
    test(`${path} cannot impersonate a bot even if the JWT user ID matches its ID`, async t => {
        const { save, emit } = fixture(t, { white: { playerType: 'bot', playerId: ids.white } });
        assert.equal((await request(path, body, ids.white)).status, 403);
        assert.equal(save.mock.callCount(), 0);
        assert.equal(emit.mock.callCount(), 0);
    });
}

test('participant cannot submit a human move during the bot turn', async t => {
    const { save } = fixture(t, { currentTurn: 'black', black: { playerType: 'bot', playerId: ids.black } });
    assert.equal((await request('/move', { ...move, pieceID: 'bp5', targetSquare: 'e5' }, ids.white)).status, 403);
    assert.equal(save.mock.callCount(), 0);
});

test('opening an old game uses current avatar and frame URLs, with defaults for missing players', async t => {
    fixture(t, {
        status: 'finished',
        white: { playerType: 'user', playerId: ids.white, avatarURL: '/old-user.png', avatarFrameURL: '/old-frame.png' },
        black: { playerType: 'bot', playerId: ids.black, avatarURL: '/deleted-bot.png', avatarFrameURL: '/deleted-frame.png' },
    });
    t.mock.method(UserModel, 'find', () => ({
        lean: async () => [{ _id: ids.white, avatarURL: '/new-user.png', avatarFrameURL: '/new-frame.png' }],
    }));
    const result = await request(`/by-id/${ids.game}`);
    assert.equal(result.status, 200);
    assert.equal(result.body.game.avatarsCurrent, true);
    assert.equal(result.body.game.white.avatarURL, '/new-user.png');
    assert.equal(result.body.game.white.avatarFrameURL, '/new-frame.png');
    assert.equal(result.body.game.black.avatarURL, null);
    assert.equal(result.body.game.black.avatarFrameURL, null);
});

test('authenticated active-game lookup only reads the requesting user game', async t => {
    const { game, botTurn } = fixture(t, { currentTurn: 'black', black: { playerType: 'bot', playerId: ids.black } });
    const find = t.mock.method(GameModel, 'findOne', async () => game);
    assert.equal((await request('/active-game', undefined, ids.white)).status, 200);
    assert.deepEqual(find.mock.calls[0].arguments[0], {
        status: 'active',
        $or: [
            { 'white.playerType': 'user', 'white.playerId': ids.white },
            { 'black.playerType': 'user', 'black.playerId': ids.white },
        ],
    });
    assert.equal(botTurn.mock.callCount(), 0);
    find.mock.mockImplementation(async () => null);
    assert.equal((await request('/active-game', undefined, ids.outsider)).body.game, null);
    assert.equal(botTurn.mock.callCount(), 0);
});

test('bot still applies a legal engine move through its internal service', async t => {
    const { game, save, find, findAndUpdate, broadcast } = fixture(t, { black: { playerType: 'bot', playerId: ids.black, engine: 'stockfish' } });
    assert.equal((await request('/move', move, ids.white)).status, 200);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const engine = t.mock.method(StockfishEngine.prototype, 'getBestMove', async () => 'e7e5');
    const update = t.mock.method(GameModel, 'updateOne', async () => ({ modifiedCount: 1 }));
    const readsBeforeBotTurn = find.mock.callCount();
    const startedAt = Date.now();
    const result = await botService.makeBotMove(ids.game);
    assert.equal(result?.gameStatus, 'playing');
    assert.equal(result?.game.currentTurn, 'white');
    assert.equal(result?.game.pieces.find((p: any) => p.id === 'bp5').square, 'e5');
    const expectedHistory = [
        'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3',
        'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq e6',
    ];
    assert.deepEqual(result?.game.positionHistory, expectedHistory);
    assert.deepEqual(broadcast.mock.calls[1].arguments[1].positionHistory, expectedHistory);
    assert.equal(save.mock.callCount(), 1);
    assert.equal(engine.mock.callCount(), 1);
    assert.deepEqual(engine.mock.calls[0].arguments[1], { skillLevel: 5 });
    assert.equal(find.mock.callCount() - readsBeforeBotTurn, 1);
    assert.equal(findAndUpdate.mock.callCount(), 2);
    assert.equal(update.mock.callCount(), 0);
    const [filter, committed] = findAndUpdate.mock.calls[1].arguments;
    assert.deepEqual(committed.$unset, { botLeaseToken: '', botLeaseUntil: '' });
    const nextBotTurn = committed.$set.botRetryAt.getTime();
    assert.ok(nextBotTurn >= startedAt + 500 && nextBotTurn <= Date.now() + 500);
    assert.deepEqual({ _id: filter._id, __v: filter.__v, status: filter.status, currentTurn: filter.currentTurn },
        { _id: game._id, __v: 0, status: 'active', currentTurn: 'black' });
    assert.equal(typeof filter.botLeaseToken, 'string');
    assert.equal(filter.botLeaseToken, findAndUpdate.mock.calls[0].arguments[1].$set.botLeaseToken);
    assert.ok(filter.botLeaseUntil.$gt instanceof Date);
    assert.equal(await botService.makeBotMove(ids.game), null);
    assert.equal(engine.mock.callCount(), 1);
});

test('a timed bot turn uses the configured skill and deducts elapsed time from the game clock', async t => {
    const deadlineAt = new Date(Date.now() + 50_000);
    fixture(t, {
        white: { playerType: 'bot', playerId: ids.white, engine: 'stockfish', skillLevel: 12 },
        clock: { whiteMs: 60_000, blackMs: 30_000, deadlineAt },
    });
    const engine = t.mock.method(StockfishEngine.prototype, 'getBestMove', async () => 'e2e4');
    const result = await botService.makeBotMove(ids.game);

    assert.equal(result?.gameStatus, 'playing');
    assert.deepEqual(engine.mock.calls[0].arguments[1], { skillLevel: 12 });
    assert.ok(result!.game.clock!.whiteMs <= 50_000);
    assert.equal(result!.game.clock!.blackMs, 30_000);
    assert.equal(result!.game.moves[0].whiteClockMs, result!.game.clock!.whiteMs);
});

test('a bot uses its engine even when the position has only one legal move', async t => {
    fixture(t, {
        white: { playerType: 'bot', playerId: ids.white, engine: 'stockfish' },
        clock: { whiteMs: 2000, blackMs: 3000, deadlineAt: new Date(Date.now() + 2000) },
        pieces: [
            { id: 'wk1', piece: 'wk', square: 'b1', hasMoved: true },
            { id: 'wp1', piece: 'wp', square: 'a2' },
            { id: 'bk1', piece: 'bk', square: 'c3', hasMoved: true },
            { id: 'bq1', piece: 'bq', square: 'c2', hasMoved: true },
        ],
    });
    const engine = t.mock.method(StockfishEngine.prototype, 'getBestMove', async () => 'b1a1');
    const result = await botService.makeBotMove(ids.game);

    assert.equal(result?.gameStatus, 'playing');
    assert.equal(result.game.moves[0].whiteMove, 'Ka1');
    assert.equal(result.game.lastMove?.to, 'a1');
    assert.equal(engine.mock.callCount(), 1);
});

for (const status of ['active', 'finished'] as const) {
    test(`public lookup exposes ${status} game positions without changing the game`, async t => {
        const positionHistory = ['rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq e3'];
        const { game, save, emit, botTurn } = fixture(t, {
            status,
            currentTurn: 'black',
            moves: [{ whiteMove: 'e4' }],
            positionHistory,
            pieces: initialPieces.map(piece => piece.id === 'wp5' ? { ...piece, square: 'e4', hasMoved: true } : piece),
            lastMove: { piece: 'wp', from: 'e2', to: 'e4' },
        });
        const before = game.toObject();
        const result = await request(`/by-id/${ids.game}`);
        assert.equal(result.status, 200);
        assert.deepEqual(result.body.game.positionHistory, positionHistory);
        assert.deepEqual(result.body.game.moves, [{ whiteMove: 'e4' }]);
        assert.deepEqual(game.toObject(), before);
        assert.equal(save.mock.callCount(), 0);
        assert.equal(emit.mock.callCount(), 0);
        assert.equal(botTurn.mock.callCount(), 0);
    });
}

test('resigning against a bot releases it and preserves the internal rating update', async t => {
    fixture(t, { black: { playerType: 'bot', playerId: ids.black } });
    const bot = { _id: ids.black, status: 'playing', save: async () => {} };
    const save = t.mock.method(bot, 'save', async () => {});
    t.mock.method(BotModel, 'findById', async () => bot);
    const elo = t.mock.method(BotModel, 'findByIdAndUpdate', async () => null);
    const queue = t.mock.method(botQueueService, 'scheduleBotSearch', () => {});
    const result = await request('/finish', { ...finish, finishedReason: 'resignation' }, ids.white);
    assert.equal(result.status, 200);
    assert.equal(result.body.game.winner, 'black');
    assert.equal(bot.status, 'idle');
    assert.equal(save.mock.callCount(), 1);
    assert.equal(queue.mock.callCount(), 1);
    assert.equal(elo.mock.callCount(), 1);
});

for (const body of [
    {}, null,
    { ...move, gameId: 'invalid' },
    { ...move, gameId: { $ne: null } },
    { ...move, pieceID: {} },
    { ...move, targetSquare: ['e4'] },
    { ...move, targetSquare: 'e9' },
    { ...move, targetSquare: 'i4' },
    { ...move, promotion: 'k' },
]) {
    test(`move rejects malformed input ${JSON.stringify(body)}`, async t => {
        const { find } = fixture(t);
        assert.equal((await request('/move', body, ids.white)).status, 400);
        assert.equal(find.mock.callCount(), 0);
    });
}

for (const body of [{}, null, { ...finish, gameId: 'invalid' }, { ...finish, finishedReason: {} }, { gameId: ids.game }]) {
    test(`finish rejects malformed input ${JSON.stringify(body)}`, async t => {
        const { find } = fixture(t);
        assert.equal((await request('/finish', body, ids.white)).status, 400);
        assert.equal(find.mock.callCount(), 0);
    });
}

test('illegal piece moves do not change the game', async t => {
    const { game, save } = fixture(t);
    const before = game.toObject();
    for (const attemptedMove of [
        { ...move, pieceID: 'missing' },
        { ...move, targetSquare: 'e5' },
        { ...move, promotion: 'q' },
    ]) {
        assert.equal((await request('/move', attemptedMove, ids.white)).status, 400);
    }
    assert.deepEqual(game.toObject(), before);
    assert.equal(save.mock.callCount(), 0);
});

for (const [path, body] of [['/move', move], ['/finish', { ...finish, finishedReason: 'resignation' }]] as const) {
    test(`${path} rejects a concurrent stale write without emitting updates or changing ratings`, async t => {
        const { game, save, elo, emit } = fixture(t);
        save.mock.mockImplementation(async () => { throw new mongoose.Error.VersionError(game, 0, ['currentTurn']); });
        assert.equal((await request(path, body, ids.white)).status, 409);
        assert.equal(elo.mock.callCount(), 0);
        assert.equal(emit.mock.callCount(), 0);
    });
}

test('Mongoose allows only one concurrent game save against a given version', async t => {
    const initial = new GameModel({
        _id: ids.game,
        white: { playerType: 'user', playerId: ids.white },
        black: { playerType: 'user', playerId: ids.black },
        pieces: initialPieces,
        __v: 0,
    }).toObject();
    const first = GameModel.hydrate(initial);
    const stale = GameModel.hydrate(initial);
    let version = 0;
    const update = t.mock.method(GameModel.collection, 'updateOne', async (filter: any, value: any) => {
        assert.equal(filter.__v, 0);
        assert.equal(value.$inc.__v, 1);
        if (filter.__v !== version) return { matchedCount: 0, modifiedCount: 0 };
        version += value.$inc.__v;
        return { matchedCount: 1, modifiedCount: 1 };
    });
    first.currentTurn = 'black';
    stale.status = 'finished';
    await first.save();
    await assert.rejects(stale.save(), { name: 'VersionError' });
    assert.equal(version, 1);
    assert.equal(update.mock.callCount(), 2);
});

test('Socket.IO room subscriptions and forged mutation events cannot change a game', async t => {
    const { game, find, save, elo, botTurn } = fixture(t);
    const before = game.toObject();
    const connection = once(io, 'connection');
    const client = new WebSocket(`${baseURL.replace('http:', 'ws:')}/socket.io/?EIO=4&transport=websocket`);
    t.after(() => client.close());
    await once(client, 'open');
    client.send('40');
    const [socket] = await connection;
    const barrier = once(socket, 'test:barrier');
    for (const [event, data] of [
        ['game:join', ids.game],
        ['player:watch', ids.white],
        ['matchmaking:join', ids.white],
        ['game:move', move],
        ['game:finish', finish],
        ['game:update', { ...before, winner: 'white', status: 'finished' }],
        ['game:leave', ids.game],
        ['player:unwatch', ids.white],
        ['matchmaking:leave', ids.white],
        ['test:barrier', null],
    ]) {
        client.send(`42${JSON.stringify([event, data])}`);
    }
    await barrier;
    assert.deepEqual(game.toObject(), before);
    assert.equal(find.mock.callCount(), 0);
    assert.equal(save.mock.callCount(), 0);
    assert.equal(elo.mock.callCount(), 0);
    assert.equal(botTurn.mock.callCount(), 0);
});

test('human move persists a bot turn without directly starting an engine', async t => {
    const { botTurn } = fixture(t, { black: { playerType: 'bot', playerId: ids.black } });
    const result = await request('/move', move, ids.white);
    assert.equal(result.status, 200);
    assert.equal(result.body.game.currentTurn, 'black');
    assert.equal(botTurn.mock.callCount(), 0);
});

test('participant lookup is read-only even for a terminal position', async t => {
    const { game, save, elo, botTurn } = fixture(t, { pieces: checkmatePieces });
    t.mock.method(GameModel, 'findOne', async () => game);
    const result = await request('/active-game', undefined, ids.white);
    assert.equal(result.status, 200);
    assert.equal(result.body.game.status, 'active');
    assert.equal(save.mock.callCount(), 0);
    assert.equal(elo.mock.callCount(), 0);
    assert.equal(botTurn.mock.callCount(), 0);
});

test('bot checkmate still finalizes the game and releases the bot', async t => {
    const { game } = fixture(t, {
        currentTurn: 'black',
        black: { playerType: 'bot', playerId: ids.black, engine: 'stockfish' },
        pieces: [checkmatePieces[0], { id: 'bq1', piece: 'bq', square: 'c2' }, checkmatePieces[2]],
    });
    t.mock.method(StockfishEngine.prototype, 'getBestMove', async () => 'c2b2');
    t.mock.method(GameModel, 'updateOne', async (_filter: any, value: any) => {
        if (value.$inc) {
            game.set(value.$set);
            game.__v += value.$inc.__v;
        }
        return { modifiedCount: 1 };
    });
    const bot = { _id: ids.black, status: 'playing', save: async () => {} };
    t.mock.method(BotModel, 'findById', async () => bot);
    t.mock.method(BotModel, 'findByIdAndUpdate', async () => null);
    const queue = t.mock.method(botQueueService, 'scheduleBotSearch', () => {});
    const result = await botService.makeBotMove(ids.game);
    assert.equal(result?.gameStatus, 'checkmate');
    assert.equal(game.status, 'finished');
    assert.equal(game.winner, 'black');
    assert.equal(bot.status, 'idle');
    assert.ok(game.finishedAt instanceof Date);
    assert.equal(queue.mock.callCount(), 1);
});


test('find game accepts only the three presets and defaults to rapid', async t => {
    const find = t.mock.method(gameService, 'findGame', async () => ({ status: 'searching' }));
    for (const payload of [{ mode: '10+5' }, { mode: null }, { mode: { $ne: null } }]) {
        assert.equal((await request('/find', payload, ids.white)).status, 400);
    }
    assert.equal(find.mock.callCount(), 0);

    for (const [payload, mode] of [[{}, 'rapid'], [{ mode: 'bullet' }, 'bullet'], [{ mode: 'blitz' }, 'blitz']] as const) {
        assert.equal((await request('/find', payload, ids.white)).status, 200);
        assert.deepEqual(find.mock.calls.at(-1)?.arguments, [ids.white, mode]);
    }
});

function premoveFixture(
    t: TestContext,
    overrides: Record<string, unknown> = {},
    premoveMode: 'single' | 'unlimited' = 'unlimited',
) {
    const { game, findUser, save } = fixture(t, {
        clock: { whiteMs: 30000, blackMs: 10000, deadlineAt: new Date(Date.now() + 30000) },
        ...overrides,
    });
    save.mock.mockImplementation(async () => { game.__v++; return game; });
    findUser.mock.mockImplementation(async () => ({ premoveMode }));
    t.after(() => cancelPremoves(ids.black));
    return {
        game,
        queue: async (moves: unknown[]) => await setPremoves(ids.black, 'session', ids.game, game.__v, moves) === 'queued',
    };
}

for (const opponentType of ['user', 'bot'] as const) {
    test(`a late premove crosses a ${opponentType} save and keeps the remaining queue`, async t => {
        let now = Date.now();
        t.mock.method(Date, 'now', () => now);
        const { game, save, findAndUpdate, findUser } = fixture(t, {
            white: { playerType: opponentType, playerId: ids.white, engine: opponentType === 'bot' ? 'stockfish' : null },
            clock: { whiteMs: 30000, blackMs: 10000, deadlineAt: new Date(now + 30000) },
        });
        findUser.mock.mockImplementation(async () => ({ premoveMode: 'unlimited' }));
        t.after(() => cancelPremoves(ids.black));
        let entered!: () => void;
        let release!: () => void;
        const saving = new Promise<void>(resolve => { entered = resolve; });
        const resumeSave = new Promise<void>(resolve => { release = resolve; });
        save.mock.mockImplementation(async () => {
            if (game.__v === 0) {
                entered();
                await resumeSave;
            }
            game.__v++;
            return game;
        });
        findAndUpdate.mock.mockImplementation((_filter, update) => {
            if (!update.$inc) return { select: () => ({ lean: async () => game.toObject() }) };
            return (async () => {
                if (game.__v === 0) {
                    entered();
                    await resumeSave;
                }
                game.set(update.$set);
                game.__v++;
                return game;
            })();
        });
        const engine = t.mock.method(StockfishEngine.prototype, 'getBestMove', async () => 'e2e4');
        const opponentMove = () => opponentType === 'user'
            ? gameService.makeMove(ids.white, ids.game, 'wp5', 'e4')
            : botService.makeBotMove(ids.game);
        const first = opponentMove();
        await saving;
        now += 250;
        const late = gameService.queuePremoves(ids.black, 'session', ids.game, 0, [
            { pieceID: 'bp5', from: 'e7', targetSquare: 'e5' },
            { pieceID: 'bn1', from: 'b8', targetSquare: 'c6' },
        ], () => true);
        release();
        assert.equal((await first)?.game.currentTurn, 'black');
        assert.equal(await late, 'played');
        assert.equal(game.moves[0].blackMove, 'e5');
        assert.equal(game.clock?.blackMs, 9750);

        engine.mock.mockImplementation(async () => 'g1f3');
        if (opponentType === 'user') await gameService.makeMove(ids.white, ids.game, 'wn2', 'f3');
        else await botService.makeBotMove(ids.game);
        assert.equal(game.moves[1].blackMove, 'Nc6');
        assert.equal(game.clock?.blackMs, 9650);
    });
}

test('replacing a premove during its authorization keeps the latest plan before the opponent move', async t => {
    const { game, save, findUser } = fixture(t);
    t.after(() => cancelPremoves(ids.black));
    save.mock.mockImplementation(async () => { game.__v++; return game; });
    let entered!: () => void;
    let release!: () => void;
    const authorizing = new Promise<void>(resolve => { entered = resolve; });
    const resumeRead = new Promise<void>(resolve => { release = resolve; });
    findUser.mock.mockImplementationOnce(async () => {
        entered();
        await resumeRead;
        return { premoveMode: 'single' };
    });
    findUser.mock.mockImplementation(async () => ({ premoveMode: 'single' }));
    const first = setPremoves(ids.black, 'session', ids.game, 0, [{ pieceID: 'bp5', from: 'e7', targetSquare: 'e5' }]);
    await authorizing;
    const replace = setPremoves(ids.black, 'session', ids.game, 0, [{ pieceID: 'bn1', from: 'b8', targetSquare: 'c6' }]);
    const opponent = gameService.makeMove(ids.white, ids.game, 'wp5', 'e4');
    release();
    assert.equal(await first, 'queued');
    assert.equal(await replace, 'queued');
    await opponent;
    assert.equal(game.moves[0].blackMove, 'Nc6');
    assert.equal(game.pieces.find(piece => piece.id === 'bp5')?.square, 'e7');
});

test('a late premove can execute its head when a piece in the tail was captured', async t => {
    const { game, save, findUser } = fixture(t, { pieces: [
        { id: 'wk1', piece: 'wk', square: 'h1' }, { id: 'bk1', piece: 'bk', square: 'h8' },
        { id: 'wr1', piece: 'wr', square: 'a3' }, { id: 'bn1', piece: 'bn', square: 'a5' },
        { id: 'bp5', piece: 'bp', square: 'e7' },
    ] });
    t.after(() => cancelPremoves(ids.black));
    save.mock.mockImplementation(async () => { game.__v++; return game; });
    findUser.mock.mockImplementation(async () => ({ premoveMode: 'unlimited' }));

    await gameService.makeMove(ids.white, ids.game, 'wr1', 'a5');
    const status = await gameService.queuePremoves(ids.black, 'session', ids.game, 0, [
        { pieceID: 'bp5', from: 'e7', targetSquare: 'e5' },
        { pieceID: 'bn1', from: 'a5', targetSquare: 'c6' },
    ], () => true);
    assert.equal(status, 'played');
    assert.equal(game.moves[0].blackMove, 'e5');
    await gameService.makeMove(ids.white, ids.game, 'wr1', 'a4');
    assert.equal(game.moves[1].blackMove, undefined);
    assert.equal(game.currentTurn, 'black');
});

test('a late premove only runs on the next position and ignores a socket that already left', async t => {
    const { game, save, findUser } = fixture(t);
    save.mock.mockImplementation(async () => { game.__v++; return game; });
    findUser.mock.mockImplementation(async () => ({ premoveMode: 'single' }));
    await gameService.makeMove(ids.white, ids.game, 'wp5', 'e4');
    const move = [{ pieceID: 'bp5', from: 'e7', targetSquare: 'e5' }];
    assert.equal(await gameService.queuePremoves(ids.black, 'session', ids.game, 0, move, () => false), 'rejected');
    assert.equal(await gameService.queuePremoves(ids.black, 'session', ids.game, 1, move, () => true), 'rejected');
    assert.equal(game.moves[0].blackMove, undefined);
});

test('a bot move and private reply are committed together with a 100 ms charge', async t => {
    const { game, queue } = premoveFixture(t, {
        white: { playerType: 'bot', playerId: ids.white, engine: 'stockfish' },
    });
    t.mock.method(StockfishEngine.prototype, 'getBestMove', async () => 'e2e4');
    assert.ok(await queue([{ pieceID: 'bp5', from: 'e7', targetSquare: 'e5' }]));
    const result = await botService.makeBotMove(ids.game);
    assert.equal(result?.gameStatus, 'playing');
    assert.equal(game.currentTurn, 'white');
    assert.equal(game.__v, 1);
    assert.equal(game.clock?.blackMs, 9900);
    assert.deepEqual(game.moves, [{
        whiteMove: 'e4', blackMove: 'e5', whiteClockMs: game.clock?.whiteMs, blackClockMs: 9900,
    }]);
});

test('PGN export serves matching plain and clocked variants with the original result', async t => {
    const { game } = fixture(t, {
        white: { playerType: 'user', playerId: ids.white, name: 'White "Player"', elo: 814 },
        black: { playerType: 'user', playerId: ids.black, name: 'Black', elo: 599 },
        createdAt: new Date('2026-07-25T23:00:00Z'),
        finishedAt: new Date('2026-07-26T00:02:50Z'),
        status: 'finished', winner: 'black', finishedReason: 'checkmate', mode: 'rapid',
        moves: [{ whiteMove: 'f3', blackMove: 'e5', whiteClockMs: 597100, blackClockMs: 598900 },
            { whiteMove: 'g4', blackMove: 'Qh4#', blackClockMs: 594300 }],
    });
    const { status, body } = await request(`/by-id/${ids.game}/pgn`);
    assert.equal(status, 200);
    assert.match(body.initialFen, / w KQkq - 0 1$/);
    assert.match(body.pgn, /\[Site "ChessHub"\]/);
    assert.ok(body.pgn.includes(String.raw`[White "White \"Player\""]`));
    assert.match(body.pgn, /\[Date "2026\.07\.25"\]/);
    assert.match(body.pgn, /\[Result "0-1"\]/);
    assert.match(body.pgn, /\[WhiteElo "814"\]/);
    assert.match(body.pgn, /\[BlackElo "599"\]/);
    assert.match(body.pgn, /\[TimeControl "600"\]/);
    assert.match(body.pgn, /1\. f3 e5 2\. g4 Qh4# 0-1\n\n$/);
    assert.doesNotMatch(body.pgn, /%clk|%timestamp|EndTime|Termination|EndReason/);
    assert.match(body.pgnWithClocks, /f3 \{\[%clk 0:09:57\.1\]\[%timestamp 29\]\} 1\.\.\. e5/);
    assert.match(body.pgnWithClocks, /Qh4#\s+\{\[%clk 0:09:54\.3\]\[%timestamp 46\]\}\s+0-1\n\n$/);
    assert.doesNotMatch(body.pgnWithClocks, /g4\s+\{/);
    const clocked = await request(`/by-id/${ids.game}/pgn?clocks=1&tz=Europe%2FBucharest`);
    assert.equal(clocked.status, 200);
    assert.match(clocked.body.pgn, /\[Date "2026\.07\.26"\]/);
    assert.match(clocked.body.pgn, /%clk/);
    assert.equal((await request(`/by-id/${ids.game}/pgn?tz=bad-zone`)).status, 400);
    assert.equal((await request(`/by-id/${ids.game}/pgn?clocks=banana`)).status, 400);

    game.timeControl = '-';
    const unlimited = await request(`/by-id/${ids.game}/pgn`);
    assert.match(unlimited.body.pgn, /\[TimeControl "-"\]/);
    assert.equal(unlimited.body.pgnWithClocks, null);
    game.timeControl = '1/86400';
    const daily = await request(`/by-id/${ids.game}/pgn`);
    assert.match(daily.body.pgn, /\[TimeControl "1\/86400"\]/);
    assert.doesNotMatch(daily.body.pgnWithClocks, /%timestamp/);

    game.timeControl = undefined;
    game.status = 'active';
    game.moves = [{ whiteMove: 'e4', blackMove: 'e5' }, { whiteMove: 'Nf3', whiteClockMs: 595000 }];
    const partial = await request(`/by-id/${ids.game}/pgn?clocks=1`);
    assert.match(partial.body.pgn, /Nf3 \{\[%clk 0:09:55\]\}/);
    assert.doesNotMatch(partial.body.pgn, /%timestamp/);

    game.moves = [{ whiteMove: 'e4' }];
    const legacy = await request(`/by-id/${ids.game}/pgn`);
    assert.equal(legacy.body.pgnWithClocks, null);
    assert.match(legacy.body.pgn, /\[Result "\*"\]/);
    assert.match(legacy.body.pgn, /1\. e4 \*\n\n$/);
    const missingClocks = await request(`/by-id/${ids.game}/pgn?clocks=1`);
    assert.equal(missingClocks.status, 422);
    assert.match(missingClocks.body.message, /No recorded move times/);
    assert.equal((await request('/by-id/invalid/pgn')).status, 400);
});

test('the first impossible premove drops the rest, preserving played moves and clock', async t => {
    const { game, queue } = premoveFixture(t);
    assert.ok(await queue([
        { pieceID: 'bp5', from: 'e7', targetSquare: 'e5' },
        { pieceID: 'bp5', from: 'e5', targetSquare: 'd4' },
        { pieceID: 'bn1', from: 'b8', targetSquare: 'c6' },
    ]));
    await gameService.makeMove(ids.white, ids.game, 'wp5', 'e4');
    await gameService.makeMove(ids.white, ids.game, 'wn2', 'f3');
    assert.equal(game.currentTurn, 'black');
    assert.equal(game.clock?.blackMs, 9900);
    assert.equal(game.positionHistory.length, 3);
    await gameService.makeMove(ids.black, ids.game, 'bn2', 'f6');
    await gameService.makeMove(ids.white, ids.game, 'wp4', 'd4');
    assert.equal(game.currentTurn, 'black');
    assert.equal(game.positionHistory.length, 5);
});

test('a legal premove is skipped when only 100 ms remain', async t => {
    const { game, queue } = premoveFixture(t, {
        clock: { whiteMs: 30000, blackMs: 100, deadlineAt: new Date(Date.now() + 30000) },
    });
    assert.ok(await queue([{ pieceID: 'bp5', from: 'e7', targetSquare: 'e5' }]));
    await gameService.makeMove(ids.white, ids.game, 'wp5', 'e4');
    assert.equal(game.currentTurn, 'black');
    assert.equal(game.positionHistory.length, 1);
});

const kings = [{ id: 'wk1', piece: 'wk', square: 'e1' }, { id: 'bk1', piece: 'bk', square: 'e8' }];
test('a single capture premove is canceled if its target becomes empty', async t => {
    const { game, queue } = premoveFixture(t, { pieces: [
        ...kings, { id: 'br1', piece: 'br', square: 'a8' }, { id: 'wr1', piece: 'wr', square: 'a3' },
    ] }, 'single');
    assert.ok(await queue([{ pieceID: 'br1', from: 'a8', targetSquare: 'a3', requiresOccupiedTarget: true }]));
    await gameService.makeMove(ids.white, ids.game, 'wr1', 'b3');
    assert.equal(game.currentTurn, 'black');
    assert.equal(game.pieces.find(p => p.id === 'br1')?.square, 'a8');
    assert.equal(game.clock?.blackMs, 10000);
});

test('a capture premove depends on target occupancy when its turn arrives', async t => {
    for (const replacement of [false, true]) {
        await t.test(replacement ? 'another enemy piece can be captured' : 'an empty target cancels the tail', async t => {
            const { game, queue } = premoveFixture(t, { pieces: [
                ...kings,
                { id: 'br1', piece: 'br', square: 'a8' }, { id: 'bn1', piece: 'bn', square: 'b8' },
                { id: 'wr1', piece: 'wr', square: 'a3' }, { id: 'wn1', piece: 'wn', square: 'b1' },
            ] });
            assert.ok(await queue([
                { pieceID: 'bn1', from: 'b8', targetSquare: 'c6' },
                { pieceID: 'br1', from: 'a8', targetSquare: 'a3', requiresOccupiedTarget: true },
                { pieceID: 'bn1', from: 'c6', targetSquare: 'd4' },
            ]));
            await gameService.makeMove(ids.white, ids.game, 'wr1', 'b3');
            assert.equal(game.moves[0].blackMove, 'Nc6');

            await gameService.makeMove(ids.white, ids.game, 'wn1', replacement ? 'a3' : 'c3');
            if (replacement) {
                assert.equal(game.moves[1].blackMove, 'Rxa3');
                assert.equal(game.pieces.some(p => p.id === 'wn1'), false);
            } else {
                assert.equal(game.currentTurn, 'black');
                assert.equal(game.clock?.blackMs, 9900);
                await gameService.makeMove(ids.black, ids.game, 'br1', 'a7');
            }

            await gameService.makeMove(ids.white, ids.game, 'wr1', 'b4');
            assert.equal(game.pieces.find(p => p.id === 'bn1')?.square, replacement ? 'd4' : 'c6');
        });
    }
});

test('a premove to an initially empty square can capture an arriving piece', async t => {
    const { game, queue } = premoveFixture(t, { pieces: [
        ...kings, { id: 'br1', piece: 'br', square: 'a8' }, { id: 'wn1', piece: 'wn', square: 'b1' },
    ] });
    assert.ok(await queue([{ pieceID: 'br1', from: 'a8', targetSquare: 'a3' }]));
    await gameService.makeMove(ids.white, ids.game, 'wn1', 'a3');
    assert.equal(game.moves[0].blackMove, 'Rxa3');
});

test('a queued diagonal pawn capture can become en passant', async t => {
    const { game, queue } = premoveFixture(t, { pieces: [
        ...kings, { id: 'wp5', piece: 'wp', square: 'e2' }, { id: 'bp4', piece: 'bp', square: 'd4' },
    ] });
    assert.ok(await queue([{ pieceID: 'bp4', from: 'd4', targetSquare: 'e3' }]));
    await gameService.makeMove(ids.white, ids.game, 'wp5', 'e4');
    assert.equal(game.pieces.find(p => p.id === 'bp4')?.square, 'e3');
    assert.equal(game.pieces.some(p => p.id === 'wp5'), false);
});

test('a queued castle moves both king and rook, unless the reply gives check', async t => {
    for (const check of [false, true]) await t.test(check ? 'in check' : 'safe', async t => {
        const { game, queue } = premoveFixture(t, { pieces: [
            ...kings, { id: 'br2', piece: 'br', square: 'h8' }, { id: 'wr1', piece: 'wr', square: 'a2' },
        ] });
        assert.ok(await queue([{ pieceID: 'bk1', from: 'e8', targetSquare: 'g8' }]));
        await gameService.makeMove(ids.white, ids.game, 'wr1', check ? 'e2' : 'a3');
        assert.equal(game.pieces.find(p => p.id === 'bk1')?.square, check ? 'e8' : 'g8');
        assert.equal(game.pieces.find(p => p.id === 'br2')?.square, check ? 'h8' : 'f8');
    });
});

test('a premove promotes to the selected piece', async t => {
    const { game, queue } = premoveFixture(t, { pieces: [
        ...kings, { id: 'bp1', piece: 'bp', square: 'a2' }, { id: 'wp5', piece: 'wp', square: 'e2' },
    ] });
    assert.ok(await queue([{ pieceID: 'bp1', from: 'a2', targetSquare: 'a1', promotion: 'n' }]));
    await gameService.makeMove(ids.white, ids.game, 'wp5', 'e4');
    assert.equal(game.pieces.find(p => p.square === 'a1')?.piece, 'bn');
});

test('extending the queue across a committed reply does not replay the head or lose the tail', async t => {
    const { game, queue } = premoveFixture(t);
    const first = { pieceID: 'bp5', from: 'e7', targetSquare: 'e5' };
    const second = { pieceID: 'bn1', from: 'b8', targetSquare: 'c6' };
    assert.ok(await queue([first]));
    await gameService.makeMove(ids.white, ids.game, 'wp5', 'e4');
    assert.equal(await setPremoves(ids.black, 'session', ids.game, 0, [first, second]), 'queued');
    await gameService.makeMove(ids.white, ids.game, 'wn2', 'f3');
    assert.equal(game.moves[1].blackMove, 'Nc6');
    assert.equal(game.clock?.blackMs, 9800);
});
