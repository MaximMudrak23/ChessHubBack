import { GameModel } from '../models/Game.model';
import mongoose, { type ClientSession } from 'mongoose';
import { UserModel } from '../models/User.model';
import { BotModel } from '../models/Bot.model';
import { botQueueService } from './botQueue.service';
import { getIO, getPlayerRoom } from '../socket/socket';

type Winner = 'white' | 'black' | 'draw' | null;

type FinishGameInput = {
    game: any;
    winner: Winner;
    finishedReason: string;
    botLeaseToken?: string;
};

class GameFinalizerService {
    private emitActiveGameCleared(game: any) {
        getIO()
            .to(getPlayerRoom(String(game.white.playerId)))
            .emit('player:active-game:update', null);

        getIO()
            .to(getPlayerRoom(String(game.black.playerId)))
            .emit('player:active-game:update', null);
    }

    private async releaseBots(game: any, session: ClientSession) {
        const released: string[] = [];
        const players = [game.white, game.black];

        for (const player of players) {
            if (player.playerType !== 'bot') continue;

            const bot = await BotModel.findById(player.playerId, null, { session });
            if (!bot) continue;

            if (bot.status === 'disabled') {
                continue;
            }

            bot.status = 'idle';
            await bot.save({ session });

            released.push(bot._id.toString());
        }
        return released;
    }

    private async updateElo(game: any, winner: Winner, session: ClientSession) {
        if (winner !== 'white' && winner !== 'black') return;

        const winnerPlayer = winner === 'white' ? game.white : game.black;
        const loserPlayer = winner === 'white' ? game.black : game.white;

        if (winnerPlayer.playerType === 'user') {
            await UserModel.findByIdAndUpdate(winnerPlayer.playerId, {
                $inc: { elo: 24 },
            }, { session });
        }

        if (loserPlayer.playerType === 'user') {
            await UserModel.findByIdAndUpdate(loserPlayer.playerId, {
                $inc: { elo: -24 },
            }, { session });
        }

        if (winnerPlayer.playerType === 'bot') {
            await BotModel.findByIdAndUpdate(winnerPlayer.playerId, {
                $inc: { elo: 24 },
            }, { session });
        }

        if (loserPlayer.playerType === 'bot') {
            await BotModel.findByIdAndUpdate(loserPlayer.playerId, {
                $inc: { elo: -24 },
            }, { session });
        }
    }

    async finishGame(input: FinishGameInput) {
        const { game, winner, finishedReason } = input;

        if (game.status === 'finished') {
            return game;
        }

        game.status = 'finished';
        game.winner = winner;
        game.finishedReason = finishedReason;
        game.finishedAt = new Date();

        // Completion, ratings and bot release commit together, including after a restart.
        const released = await mongoose.connection.transaction(async session => {
            if (input.botLeaseToken) {
                const ownsLease = await GameModel.exists({
                    _id: game._id, botLeaseToken: input.botLeaseToken,
                    botLeaseUntil: { $gt: new Date() },
                }).session(session);
                if (!ownsLease) throw new Error('BOT_LEASE_LOST');
            }
            await game.save({ session });
            await this.updateElo(game, winner, session);
            return this.releaseBots(game, session);
        });
        this.emitActiveGameCleared(game);
        for (const botId of released) botQueueService.scheduleBotSearch(botId);

        return game;
    }
}

export const gameFinalizerService = new GameFinalizerService();
