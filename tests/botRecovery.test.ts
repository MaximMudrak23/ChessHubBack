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
    t.mock.method(botQueueService, 'scheduleBotSearch', () => {});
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
        const saved = await GameModel.findById(g._id);
        assert.equal(calls, 1);
        assert.equal(saved!.__v, 1);
        assert.equal(saved!.currentTurn, 'black');
        assert.equal('botLeaseToken' in saved!.toObject(), false);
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
            { name: 'Searching', status: 'searching', elo: 5000 },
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
});
