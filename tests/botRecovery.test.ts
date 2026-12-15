import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import mongoose from 'mongoose';
import { GameModel } from '../src/models/Game.model';
import { BotModel } from '../src/models/Bot.model';
import { UserModel } from '../src/models/User.model';
import { MatchTicketModel } from '../src/models/MatchTicket.model';
import { matchmakingService } from '../src/services/matchmaking.service';
import { BotService, botService } from '../src/services/bot.service';
import { BotWorkerService } from '../src/services/botWorker.service';
import { botQueueService } from '../src/services/botQueue.service';
import { gameFinalizerService } from '../src/services/gameFinalizer.service';
import { gameClockService } from '../src/services/gameClock.service';
import { chooseBotMode, getMatchmakingCounts, type MatchmakingCounts } from '../src/services/matchmakingCounts';
import { getRatings } from '../src/chess/types/gameMode.types';
import { gameService } from '../src/services/game.service';
import { StockfishEngine } from '../src/engines/StockfishEngine';
import { initialPieces } from '../src/chess/initialPieces';
import { initSocket } from '../src/socket/socket';

// Opt in only. The URI's database is never used: create and drop a unique test database.
test('MongoDB bot recovery and matchmaking integration', { skip: !process.env.TEST_MONGO_URI }, async t => {
    const dbName = `chesshub_test_${randomUUID().replaceAll('-', '').slice(0, 20)}`;
    await mongoose.connect(process.env.TEST_MONGO_URI!, { dbName, serverSelectionTimeoutMS: 10000 });
    t.after(async () => {
        assert.equal(mongoose.connection.name, dbName);
        try { await mongoose.connection.dropDatabase(); }
        finally { await mongoose.disconnect(); }
    });
    const io = initSocket(createServer());
    t.after(() => io.close());
    const scheduledSearch = t.mock.method(botQueueService, 'scheduleBotSearch', () => {});
    await Promise.all([GameModel.init(), BotModel.init(), UserModel.init(), MatchTicketModel.init()]);

    async function game() {
        const bots = await BotModel.create([
            { name: 'Test A', engine: 'stockfish', status: 'playing' },
            { name: 'Test B', engine: 'stockfish', status: 'playing' },
        ]);
        return GameModel.create({
            white: { playerType: 'bot', playerId: bots[0]._id, engine: 'stockfish' },
            black: { playerType: 'bot', playerId: bots[1]._id, engine: 'stockfish' },
            pieces: initialPieces,
        });
    }

    await t.test('parallel matching and duplicate tickets create only one game for each participant', async () => {
        const bots = await BotModel.create([{ name: 'Match A', status: 'searching' }, { name: 'Match B', status: 'searching' }]);
        const tickets = await MatchTicketModel.create(bots.flatMap(bot => [0, 1].map(() => ({ ownerType: 'bot', ownerId: bot._id, elo: bot.elo }))));
        const results = await Promise.all([
            matchmakingService.match(tickets[0]._id, tickets[2]._id),
            matchmakingService.match(tickets[2]._id, tickets[0]._id),
            matchmakingService.match(tickets[1]._id, tickets[3]._id),
        ]);
        assert.equal(results.filter(Boolean).length, 1);
        assert.equal(await GameModel.countDocuments({ status: 'active', $or: [{ 'white.playerId': bots[0]._id }, { 'black.playerId': bots[0]._id }] }), 1);
        assert.equal(await MatchTicketModel.countDocuments({ ownerId: { $in: bots.map(b => b._id) } }), 0);
        assert.equal(await BotModel.countDocuments({ _id: { $in: bots.map(b => b._id) }, status: 'playing' }), 2);
        await GameModel.deleteMany({});
    });

    await t.test('two worker instances cannot compute or persist the same turn twice', async sub => {
        const g = await game();
        let calls = 0;
        sub.mock.method(StockfishEngine.prototype, 'getBestMove', async () => {
            calls++;
            await new Promise(resolve => setTimeout(resolve, 50));
            return 'e2e4';
        });
        await Promise.all([new BotService().makeBotMove(String(g._id)), new BotService().makeBotMove(String(g._id))]);
        const saved = await GameModel.collection.findOne({ _id: g._id });
        assert.equal(calls, 1);
        assert.equal(saved!.__v, 1);
        assert.equal(saved!.currentTurn, 'black');
        assert.equal(saved!.botLeaseToken, undefined);
        assert.equal(saved!.botLeaseUntil, undefined);
        await GameModel.deleteMany({});
    });

    await t.test('fresh worker resumes an expired lease without viewers and advances both sides', async sub => {
        const g = await game();
        await GameModel.updateOne({ _id: g._id }, { $set: { botLeaseToken: 'crashed-process', botLeaseUntil: new Date(0) } });
        sub.mock.method(StockfishEngine.prototype, 'getBestMove', async (fen: string) => fen.includes(' w ') ? 'e2e4' : 'e7e5');
        await new BotWorkerService().tick();
        let saved = await GameModel.findById(g._id);
        assert.equal(saved!.__v, 1);
        // Page reads cannot advance a turn or reset its scheduled time.
        for (let i = 0; i < 5; i++) await gameService.getGameById(String(g._id));
        assert.equal((await GameModel.findById(g._id))!.__v, 1);
        await GameModel.updateOne({ _id: g._id }, { $set: { botRetryAt: new Date(0) } });
        await new BotWorkerService().tick();
        saved = await GameModel.findById(g._id);
        assert.equal(saved!.__v, 2);
        assert.equal(saved!.currentTurn, 'white');
        await GameModel.deleteMany({});
    });

    await t.test('engine failure releases the lease, persists backoff and recovers after restart', async sub => {
        const g = await game();
        const engine = sub.mock.method(StockfishEngine.prototype, 'getBestMove', async () => { throw new Error('ENGINE_TIMEOUT'); });
        await botService.makeBotMove(String(g._id));
        let raw = await GameModel.collection.findOne({ _id: g._id });
        assert.equal(raw!.botAttempts, 1);
        assert.ok(raw!.botRetryAt > new Date());
        assert.equal(raw!.botLeaseToken, undefined);
        await new BotService().makeBotMove(String(g._id));
        assert.equal(engine.mock.callCount(), 1);
        await GameModel.updateOne({ _id: g._id }, { $set: { botRetryAt: new Date(0) } });
        await botService.makeBotMove(String(g._id));
        raw = await GameModel.collection.findOne({ _id: g._id });
        assert.equal(raw!.botAttempts, 2);
        engine.mock.mockImplementation(async () => 'e2e4');
        await GameModel.updateOne({ _id: g._id }, { $set: { botRetryAt: new Date(0) } });
        await new BotWorkerService().tick();
        raw = await GameModel.collection.findOne({ _id: g._id });
        assert.equal(raw!.botAttempts, 0);
        assert.equal(raw!.__v, 1);
        await GameModel.deleteMany({});
    });

    await t.test('a rejected illegal engine move is retried without changing the position', async sub => {
        const g = await game();
        sub.mock.method(StockfishEngine.prototype, 'getBestMove', async () => 'e2e5');
        await botService.makeBotMove(String(g._id));
        const raw = await GameModel.collection.findOne({ _id: g._id });
        assert.equal(raw!.botAttempts, 1);
        assert.equal(raw!.__v, 0);
        assert.equal(raw!.currentTurn, 'white');
        await GameModel.deleteMany({});
    });

    await t.test('a timeout on the claimed position does not expose retry state', async sub => {
        const g = await game();
        await GameModel.updateOne({ _id: g._id }, { $set: {
            clock: { whiteMs: 2000, blackMs: 3000, deadlineAt: new Date(0) },
            botAttempts: 2,
        } });
        const engine = sub.mock.method(StockfishEngine.prototype, 'getBestMove');
        const result = await botService.makeBotMove(String(g._id));
        assert.equal(result?.gameStatus, 'timeout');
        assert.equal(engine.mock.callCount(), 0);
        assert.equal('botAttempts' in result.game.toObject(), false);
        assert.equal((await GameModel.collection.findOne({ _id: g._id }))!.botAttempts, 2);
        await GameModel.deleteMany({});
    });

    await t.test('an expired computation cannot write or release a replacement worker lease', async sub => {
        const g = await game();
        let release!: (move: string) => void;
        let started!: () => void;
        const ready = new Promise<void>(resolve => { started = resolve; });
        sub.mock.method(StockfishEngine.prototype, 'getBestMove', () => new Promise<string>(resolve => { release = resolve; started(); }));
        const pending = new BotService().makeBotMove(String(g._id));
        await ready;
        await GameModel.updateOne({ _id: g._id }, { $set: { botLeaseToken: 'replacement', botLeaseUntil: new Date(Date.now() + 30000) } });
        release('e2e4');
        assert.equal(await pending, null);
        const raw = await GameModel.collection.findOne({ _id: g._id });
        assert.equal(raw!.__v, 0);
        assert.equal(raw!.botLeaseToken, 'replacement');
        await GameModel.deleteMany({});
    });

    await t.test('failed finalization rolls back the final move, ratings and bot release', async sub => {
        const g = await game();
        const before = g.toObject();
        g.pieces = [
            { id: 'wk1', piece: 'wk', square: 'a1' }, { id: 'bk1', piece: 'bk', square: 'c3' },
            { id: 'bq1', piece: 'bq', square: 'b2' },
        ] as any;
        const update = sub.mock.method(BotModel, 'findByIdAndUpdate', async () => { throw new Error('test rating failure'); });
        await assert.rejects(gameFinalizerService.finishGame({ game: g, winner: 'black', finishedReason: 'checkmate' }), /test rating failure/);
        const saved = await GameModel.findById(g._id);
        assert.equal(saved!.status, 'active');
        assert.deepEqual(saved!.pieces.toObject(), before.pieces);
        assert.equal((await BotModel.findById(g.black.playerId))!.elo, 1000);
        assert.equal((await BotModel.findById(g.black.playerId))!.status, 'playing');
        update.mock.restore();
        await GameModel.deleteMany({});
    });

    await t.test('bot mates a human with final move and result committed together', async sub => {
        const g = await game();
        await GameModel.updateOne({ _id: g._id }, { $set: {
            currentTurn: 'black', 'white.playerType': 'user',
            pieces: [
                { id: 'wk1', piece: 'wk', square: 'a1' }, { id: 'bk1', piece: 'bk', square: 'c3' },
                { id: 'bq1', piece: 'bq', square: 'c2' },
            ],
        } });
        sub.mock.method(StockfishEngine.prototype, 'getBestMove', async () => 'c2b2');
        await new BotWorkerService().tick();
        const saved = await GameModel.findById(g._id);
        assert.equal(saved!.status, 'finished');
        assert.equal(saved!.currentTurn, 'white');
        assert.equal(saved!.lastMove!.to, 'b2');
        assert.equal(saved!.winner, 'black');
        assert.equal((await BotModel.findById(g.black.playerId))!.status, 'idle');
        await GameModel.deleteMany({});
    });

    await t.test('queue recovery repairs searching tickets and does not match a disabled bot', async () => {
        const bots = await BotModel.create([
            { name: 'Orphan', status: 'playing' },
            { name: 'Searching', status: 'searching', ratings: { bullet: 5000, blitz: 5000, rapid: 5000 } },
            { name: 'Disabled', status: 'disabled' },
        ]);
        await botQueueService.startIdleBotsSearch();
        assert.equal((await BotModel.findById(bots[0]._id))!.status, 'idle');
        assert.equal(await MatchTicketModel.countDocuments({ ownerId: bots[1]._id, status: 'searching' }), 1);
        assert.equal((await BotModel.findById(bots[2]._id))!.status, 'disabled');
    });

    await t.test('a persisted terminal position is finalized without invoking the engine', async sub => {
        const g = await game();
        await GameModel.updateOne({ _id: g._id }, { $set: { pieces: [
            { id: 'wk1', piece: 'wk', square: 'a1' }, { id: 'bk1', piece: 'bk', square: 'c3' },
            { id: 'bq1', piece: 'bq', square: 'b2' },
        ] } });
        const engine = sub.mock.method(StockfishEngine.prototype, 'getBestMove');
        await new BotWorkerService().tick();
        const saved = await GameModel.findById(g._id);
        assert.equal(saved!.status, 'finished');
        assert.equal(saved!.winner, 'black');
        assert.equal(engine.mock.callCount(), 0);
        assert.equal((await BotModel.findById(g.white.playerId))!.status, 'idle');
        assert.equal((await BotModel.findById(g.black.playerId))!.elo, 1024);
        await new BotWorkerService().tick();
        assert.equal((await BotModel.findById(g.black.playerId))!.elo, 1024);
        await GameModel.deleteMany({});
    });

    await t.test('parallel find requests share one ticket and cancellation clears legacy duplicates', async () => {
        const user = await UserModel.create({
            name: 'Search', email: 'search@example.invalid', password: randomUUID(), elo: 2000, ratings: { rapid: 2000 },
        });
        const id = String(user._id);
        const filter = { ownerType: 'user', ownerId: user._id, status: 'searching' } as const;
        const results = await Promise.all(Array.from({ length: 6 }, () => gameService.findGame(id)));
        assert.ok(results.every(result => result.status === 'searching'));
        assert.equal(await MatchTicketModel.countDocuments(filter), 1);
        await MatchTicketModel.create({ ...filter, elo: user.elo });
        await gameService.cancelSearch(id);
        assert.equal(await MatchTicketModel.countDocuments(filter), 0);
    });

    await t.test('finishing a game with a stale ticket cannot pair the user with another bot', async () => {
        const user = await UserModel.create({
            name: 'Player', email: 'player@example.invalid', password: randomUUID(), elo: 3000, ratings: { rapid: 3000 },
        });
        const id = String(user._id);
        const ticket = { ownerType: 'user', ownerId: user._id, elo: user.elo } as const;
        async function searchingBot(name: string) {
            const bot = await BotModel.create({ name, status: 'searching', elo: user.elo });
            await MatchTicketModel.create({ ownerType: 'bot', ownerId: bot._id, elo: bot.elo });
            return String(bot._id);
        }

        assert.equal((await gameService.findGame(id)).status, 'searching');
        const firstBot = await searchingBot('First');
        const [poll, botMatch] = await Promise.all([
            gameService.findGame(id),
            gameService.findGameForBot(firstBot),
        ]);
        assert.ok(poll.status === 'matched' || poll.status === 'in_game');
        if (botMatch) assert.equal(String(poll.game._id), String(botMatch._id));
        assert.equal(await MatchTicketModel.countDocuments({ ownerId: user._id }), 0);

        // Simulate a ticket left by a poll that raced with the original match.
        await MatchTicketModel.create(ticket);
        assert.equal((await gameService.getSearchStatus(id)).searching, false);
        await gameService.finishGame(id, String(poll.game._id), 'resignation');
        const nextBot = await searchingBot('Next');
        assert.ok(!await gameService.findGameForBot(nextBot), 'the next bot must not start another game');
        assert.ok(!await gameService.getActiveGame(id));
        assert.equal((await gameService.getSearchStatus(id)).searching, false);
        assert.equal((await gameService.findGame(id)).status, 'matched');
    });

    await t.test('the same bot returning to the queue after checkmate cannot start an automatic rematch', async sub => {
        const user = await UserModel.create({
            name: 'Mate', email: 'mate@example.invalid', password: randomUUID(), elo: 4000, ratings: { rapid: 4000 },
        });
        const id = String(user._id);
        const bot = await BotModel.create({ name: 'Returning bot', status: 'playing', elo: user.elo, ratings: { rapid: user.elo } });
        const game = await GameModel.create({
            white: { playerType: 'bot', playerId: bot._id },
            black: { playerType: 'user', playerId: user._id },
            currentTurn: 'black',
            pieces: [
                { id: 'wk1', piece: 'wk', square: 'a1' },
                { id: 'bk1', piece: 'bk', square: 'c3' },
                { id: 'bq1', piece: 'bq', square: 'c2' },
            ],
        });
        await MatchTicketModel.create({ ownerType: 'user', ownerId: user._id, elo: user.elo });
        scheduledSearch.mock.resetCalls();
        const result = await gameService.makeMove(id, String(game._id), 'bq1', 'b2');
        assert.equal(result.gameStatus, 'checkmate');
        assert.deepEqual(scheduledSearch.mock.calls.map(call => call.arguments), [[String(bot._id)]]);

        // Fix the random draw so both searches use Rapid.
        await MatchTicketModel.deleteMany({});
        sub.mock.method(Math, 'random', () => 0.99);

        // Skip the bot's delay and let the normal queue rebuild its ticket and seek a match.
        const released = await BotModel.updateOne({ _id: bot._id, status: 'idle' }, { status: 'searching' });
        assert.equal(released.modifiedCount, 1);
        await botQueueService.startIdleBotsSearch();
        assert.ok(await MatchTicketModel.exists({ ownerType: 'bot', ownerId: bot._id, status: 'searching' }));
        assert.ok(!await gameService.getActiveGame(id));
        assert.equal((await gameService.getSearchStatus(id)).searching, false);

        const rematch = await gameService.findGame(id);
        assert.equal(rematch.status, 'matched');
        assert.notEqual(String(rematch.game._id), String(game._id));
        const opponent = [rematch.game.white, rematch.game.black].find(player => player.playerType === 'bot');
        assert.equal(String(opponent?.playerId), String(bot._id));
    });

    await t.test('a match waits until the rating gap fits both search ranges', async () => {
        const user = await UserModel.create({
            name: 'New search', email: 'new-search@example.invalid', password: randomUUID(), elo: 7900, ratings: { rapid: 7900 },
        });
        const bot = await BotModel.create({ name: 'Wide search', status: 'searching', elo: 7000 });
        const botTicket = await MatchTicketModel.create({
            ownerType: 'bot', ownerId: bot._id, elo: bot.elo, searchStartedAt: new Date(Date.now() - 150_000),
        });
        const id = String(user._id);
        const botId = String(bot._id);

        const search = await gameService.findGame(id);
        assert.equal(search.status, 'searching');
        assert.equal(search.eloRange, 200);
        assert.equal(search.mode, 'rapid');
        assert.ok(!await gameService.findGameForBot(botId));
        const userTicket = await MatchTicketModel.findOne({ ownerType: 'user', ownerId: user._id }).orFail();
        assert.ok(!await matchmakingService.match(userTicket._id, botTicket._id));
        assert.equal(await gameService.getActiveGame(id), null);

        await userTicket.updateOne({ searchStartedAt: new Date(Date.now() - 150_000) });
        assert.ok(await gameService.findGameForBot(botId));
    });

    await t.test('player search skips an older incompatible ticket for a compatible one', async () => {
        const user = await UserModel.create({
            name: 'Long search', email: 'long-search@example.invalid', password: randomUUID(), elo: 9000, ratings: { rapid: 9000 },
        });
        const bots = await BotModel.create([
            { name: 'Out of range', status: 'searching', elo: 9500 },
            { name: 'In range', status: 'searching', elo: 9200 },
        ]);
        const now = Date.now();
        await MatchTicketModel.create({
            ownerType: 'user', ownerId: user._id, elo: user.elo,
            searchStartedAt: new Date(now - 150_000),
        });
        await MatchTicketModel.create(bots.map((bot, index) => ({
            ownerType: 'bot', ownerId: bot._id, elo: bot.elo,
            createdAt: new Date(now - (2 - index) * 1000),
        })));

        const result = await gameService.findGame(String(user._id));
        assert.equal(result.status, 'matched');
        const opponent = [result.game.white, result.game.black].find(player => player.playerType === 'bot');
        assert.equal(String(opponent?.playerId), String(bots[1]._id));
        assert.ok(await MatchTicketModel.exists({ ownerId: bots[0]._id, status: 'searching' }));
    });

    await t.test('the closest rating wins regardless of participant type', async () => {
        await MatchTicketModel.deleteMany({});
        const [requester, fartherPlayer] = await UserModel.create([
            { name: 'Requester', email: 'rank-requester@example.invalid', password: randomUUID() },
            { name: 'Farther player', email: 'rank-player@example.invalid', password: randomUUID(), ratings: { blitz: 1160 } },
        ]);
        assert.equal((await gameService.findGame(String(fartherPlayer._id), 'blitz')).status, 'searching');
        const bot = await BotModel.create({ name: 'Closer bot', status: 'searching' });
        await MatchTicketModel.create({ ownerType: 'bot', ownerId: bot._id, mode: 'blitz', elo: 1040 });

        const result = await gameService.findGame(String(requester._id), 'blitz');
        assert.equal(result.status, 'matched');
        if (result.status !== 'matched') return;
        const opponent = [result.game.white, result.game.black].find(player => player.playerType === 'bot');
        assert.equal(String(opponent?.playerId), String(bot._id));
        assert.deepEqual(await getMatchmakingCounts(), { bullet: 0, blitz: 1, rapid: 0 });
    });

    await t.test('bots keep one ticket in their selected mode and can match each other there', async sub => {
        const random = sub.mock.method(Math, 'random', () => 0.1);
        await MatchTicketModel.deleteMany({});
        await BotModel.updateMany({ status: 'searching' }, { status: 'disabled' });
        const player = await UserModel.create({
            name: 'Bullet queue', email: 'queue-bullet@example.invalid', password: randomUUID(), ratings: { bullet: 2000 },
        });
        await gameService.findGame(String(player._id), 'bullet');
        const [first, second] = await BotModel.create([
            { name: 'One-mode bot', status: 'searching' },
            { name: 'Upcoming bot', status: 'disabled' },
        ]);
        // Recover tickets created before each bot was limited to one mode.
        await MatchTicketModel.create(['bullet', 'blitz', 'rapid'].map(mode => ({
            ownerType: 'bot', ownerId: first._id, mode, elo: 1000,
        })));
        await botQueueService.startIdleBotsSearch();

        const tickets = await MatchTicketModel.find({ ownerId: first._id });
        assert.deepEqual(tickets.map(ticket => ticket.mode), ['bullet']);
        assert.deepEqual(await getMatchmakingCounts(), { bullet: 2, blitz: 0, rapid: 0 });
        await botQueueService.startIdleBotsSearch();
        assert.equal(await MatchTicketModel.countDocuments({ ownerId: first._id }), 1);

        await second.updateOne({ status: 'searching' });
        await botQueueService.startIdleBotsSearch();
        const match = await GameModel.findOne({ mode: 'bullet', 'white.playerType': 'bot', 'black.playerType': 'bot' }).orFail();
        assert.deepEqual([String(match.white.playerId), String(match.black.playerId)].sort(), [String(first._id), String(second._id)].sort());
        assert.deepEqual(await getMatchmakingCounts(), { bullet: 1, blitz: 0, rapid: 0 });

        random.mock.mockImplementation(() => 0.99);
        const third = await BotModel.create({ name: 'Quiet-mode bot', status: 'searching' });
        await botQueueService.startIdleBotsSearch();
        const thirdTicket = await MatchTicketModel.findOne({ ownerId: third._id }).orFail();
        assert.equal(thirdTicket.mode, 'rapid');
        assert.deepEqual(await getMatchmakingCounts(), { bullet: 1, blitz: 0, rapid: 1 });
    });

    await t.test('legacy ratings start at 1000, separate queues use their preset, and timeout scores once', async () => {
        await MatchTicketModel.deleteMany({});
        const players = await UserModel.create(['A', 'B', 'C'].map(name => ({
            name, email: `clock-${name}@example.invalid`, password: randomUUID(), elo: 1550,
        })));
        // Simulate records created before the ratings schema was deployed.
        await UserModel.collection.updateMany({ _id: { $in: players.map(player => player._id) } }, {
            $unset: { ratings: '' },
        });

        const [a, b, c] = players.map(player => String(player._id));
        assert.equal((await gameService.findGame(a, 'bullet')).status, 'searching');
        assert.equal((await gameService.findGame(b, 'blitz')).status, 'searching');
        assert.equal((await gameService.getSearchStatus(a)).mode, 'bullet');
        assert.equal((await gameService.getSearchStatus(b)).mode, 'blitz');
        const result = await gameService.findGame(c, 'bullet');
        assert.equal(result.status, 'matched');
        if (result.status !== 'matched') return;
        const { game } = result;

        assert.equal(game.mode, 'bullet');
        assert.equal(game.white.elo, 1000);
        assert.equal(game.black.elo, 1000);
        assert.equal(game.clock?.whiteMs, 60_000);
        assert.equal(game.clock?.blackMs, 60_000);

        const clock = game.clock!;
        await GameModel.updateOne({ _id: game._id }, { 'clock.deadlineAt': new Date(Date.now() + 46_000) });
        const white = String(game.white.playerId);
        const black = String(game.black.playerId);
        const move = await gameService.makeMove(white, String(game._id), 'wp5', 'e4');
        assert.equal(move.gameStatus, 'playing');
        assert.equal(move.game.currentTurn, 'black');
        assert.ok(move.game.clock!.whiteMs < 48_000 && move.game.clock!.whiteMs > 42_000);
        assert.equal(move.game.clock!.blackMs, clock.blackMs);

        await GameModel.updateOne({ _id: game._id }, { 'clock.deadlineAt': new Date(0) });
        await Promise.all([gameClockService.tick(), gameClockService.tick()]);
        const finished = await GameModel.findById(game._id).orFail();
        assert.equal(finished.finishedReason, 'timeout');
        assert.equal(finished.winner, 'white');
        assert.equal(finished.clock, undefined);
        assert.equal(finished.black.elo, 1000);
        assert.deepEqual(getRatings((await UserModel.findById(white).orFail()).ratings),
            { bullet: 1024, blitz: 1000, rapid: 1000 });
        assert.deepEqual(getRatings((await UserModel.findById(black).orFail()).ratings),
            { bullet: 976, blitz: 1000, rapid: 1000 });
        assert.equal((await gameService.getSearchStatus(b)).mode, 'blitz');
    });
});


test('bot modes get equal chances for equal queues and retain a chance when empty', t => {
    const random = t.mock.method(Math, 'random', () => 0);
    const sample = (counts: MatchmakingCounts) => {
        const results = { bullet: 0, blitz: 0, rapid: 0 };
        // Sample the center of each equal probability interval.
        for (let index = 0; index < 600; index++) {
            random.mock.mockImplementationOnce(() => (index + 0.5) / 600);
            results[chooseBotMode(counts)]++;
        }
        return results;
    };

    assert.deepEqual(sample({ bullet: 0, blitz: 0, rapid: 0 }), { bullet: 200, blitz: 200, rapid: 200 });
    assert.deepEqual(sample({ bullet: 8, blitz: 8, rapid: 8 }), { bullet: 200, blitz: 200, rapid: 200 });
    assert.deepEqual(sample({ bullet: 1, blitz: 2, rapid: 3 }), { bullet: 150, blitz: 200, rapid: 250 });
    assert.deepEqual(sample({ bullet: 0, blitz: 9, rapid: 0 }), { bullet: 100, blitz: 400, rapid: 100 });
});
