import mongoose from 'mongoose';
import { BotModel } from '../models/Bot.model';
import { GameModel } from '../models/Game.model';
import { MatchTicketModel } from '../models/MatchTicket.model';
import { getRatings, isGameMode } from '../chess/types/gameMode.types';
import { gameService } from './game.service';
import { publishMatchmakingCounts } from '../socket/socket';
import { chooseBotMode, getMatchmakingCounts } from './matchmakingCounts';

class BotQueueService {
    private scheduledBots = new Set<string>();
    private timer?: ReturnType<typeof setTimeout>;
    private lastErrorAt = 0;

    scheduleBotSearch(botId: string) {
        if (this.scheduledBots.has(botId)) return;
        this.scheduledBots.add(botId);
        setTimeout(async () => {
            try {
                await this.reconcileBot(botId, true);
                await gameService.findGameForBot(botId);
            } catch {
                this.logError();
            } finally {
                this.scheduledBots.delete(botId);
            }
        }, Math.floor(Math.random() * 10000) + 10000);
    }

    private async reconcileBot(botId: string, beginSearch = false) {
        const result = await mongoose.connection.transaction(async session => {
            const bot = await BotModel.findOneAndUpdate(
                { _id: botId, status: { $ne: 'disabled' } },
                { $inc: { __v: 1 } }, { returnDocument: 'after', session, timestamps: false },
            );
            if (!bot) return null;
            let queueChanged = false;
            const active = await GameModel.exists({
                status: 'active',
                $or: [
                    { 'white.playerType': 'bot', 'white.playerId': bot._id },
                    { 'black.playerType': 'bot', 'black.playerId': bot._id },
                ],
            }).session(session);
            if (active) {
                bot.status = 'playing';
                const { deletedCount } = await MatchTicketModel.deleteMany({ ownerType: 'bot', ownerId: bot._id }, { session });
                queueChanged = deletedCount > 0;
            } else {
                if (bot.status === 'playing') bot.status = 'idle';
                if (beginSearch && bot.status === 'idle') bot.status = 'searching';
                if (bot.status === 'searching') {
                    const filter = { ownerType: 'bot', ownerId: bot._id, status: 'searching' } as const;
                    const tickets = await MatchTicketModel.find(filter).limit(2).lean().session(session);
                    if (tickets.length !== 1 || !isGameMode(tickets[0].mode)) {
                        await MatchTicketModel.deleteMany(filter, { session });
                        const mode = chooseBotMode(await getMatchmakingCounts(session));
                        await MatchTicketModel.create([{ ...filter, mode, elo: getRatings(bot.ratings)[mode] }], { session });
                        queueChanged = true;
                    }
                }
            }
            if (bot.isModified('status')) await bot.save({ session });
            return { status: bot.status, queueChanged };
        });
        if (result?.queueChanged) void publishMatchmakingCounts();
        return result?.status ?? null;
    }

    async startIdleBotsSearch() {
        const bots = await BotModel.find({ status: { $ne: 'disabled' } }).select('_id');
        for (const bot of bots) {
            const id = String(bot._id);
            const status = await this.reconcileBot(id);
            if (status === 'idle') this.scheduleBotSearch(id);
            if (status === 'searching') await gameService.findGameForBot(id);
        }
    }

    start() {
        if (this.timer) return;
        const run = async () => {
            try {
                await this.startIdleBotsSearch();
            } catch {
                this.logError();
            } finally {
                this.timer = setTimeout(run, 5000);
            }
        };
        this.timer = setTimeout(run, 0);
    }

    private logError() {
        if (Date.now() - this.lastErrorAt < 60_000) return;
        this.lastErrorAt = Date.now();
        console.error(JSON.stringify({ time: new Date().toISOString(), event: 'bot_queue_retry' }));
    }
}

export const botQueueService = new BotQueueService();
