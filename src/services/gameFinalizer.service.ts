import { getRatings, INITIAL_GAME_RATING, type GameRatings } from '../chess/types/gameMode.types';
import { GameModel, type GameDocument } from '../models/Game.model';
import mongoose, { type ClientSession } from 'mongoose';
import { UserModel } from '../models/User.model';
import { BotModel } from '../models/Bot.model';
import { MatchTicketModel } from '../models/MatchTicket.model';
import { cancelPremoves } from './premove.service';
import { botQueueService } from './botQueue.service';
import { getGameSettings } from './gameSettings.service';
import { getIO, getPlayerRoom, getUserRoom, publishMatchmakingCounts } from '../socket/socket';

type Winner = 'white' | 'black' | 'draw' | null;

type FinishGameInput = {
    game: GameDocument;
    winner: Winner;
    finishedReason: string;
    botLeaseToken?: string;
};

class GameFinalizerService {
    private emitActiveGameCleared(game: GameDocument) {
        getIO()
            .to(getPlayerRoom(String(game.white.playerId)))
            .emit('player:active-game:update', null);

        getIO()
            .to(getPlayerRoom(String(game.black.playerId)))
            .emit('player:active-game:update', null);
    }

    private async releaseBots(game: GameDocument, session: ClientSession) {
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

    private async updateElo(game: GameDocument, winner: Winner, session: ClientSession) {
        const updatedUsers: { id: string; ratings: GameRatings }[] = [];
        if (winner !== 'white' && winner !== 'black') return updatedUsers;
        if ((await getGameSettings(session)).unratedGames) return updatedUsers;

        const loser = winner === 'white' ? 'black' : 'white';
        for (const [side, change] of [[winner, 24], [loser, -24]] as const) {
            const player = game[side];
            const field = `ratings.${game.mode}`;
            const update = game.mode ? [
                { $set: { [field]: { $add: [{ $ifNull: [`$${field}`, INITIAL_GAME_RATING] }, change] } } },
            ] : { $inc: { elo: change } };
            const options = { session, updatePipeline: Boolean(game.mode), returnDocument: 'after' as const };
            const updated = player.playerType === 'user'
                ? await UserModel.findByIdAndUpdate(player.playerId, update, options)
                : await BotModel.findByIdAndUpdate(player.playerId, update, options);

            if (game.mode && player.playerType === 'user' && updated) {
                updatedUsers.push({ id: String(player.playerId), ratings: getRatings(updated.ratings) });
            }
        }
        return updatedUsers;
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
        game.clock = undefined;

        // Completion, ratings and bot release commit together, including after a restart.
        const { released, updatedUsers, deletedCount } = await mongoose.connection.transaction(async session => {
            if (input.botLeaseToken) {
                const ownsLease = await GameModel.exists({
                    _id: game._id, botLeaseToken: input.botLeaseToken,
                    botLeaseUntil: { $gt: new Date() },
                }).session(session);
                if (!ownsLease) throw new Error('BOT_LEASE_LOST');
            }
            await game.save({ session });
            // Stale tickets from older searches must not become eligible on completion.
            const userIds = [game.white, game.black]
                .filter(player => player.playerType === 'user')
                .map(player => player.playerId);
            const deletion = userIds.length ? await MatchTicketModel.deleteMany({
                ownerType: 'user', ownerId: { $in: userIds }, status: 'searching',
            }, { session }) : null;
            const updatedUsers = await this.updateElo(game, winner, session);
            const released = await this.releaseBots(game, session);
            return { released, updatedUsers, deletedCount: deletion?.deletedCount ?? 0 };
        });
        if (deletedCount > 0) void publishMatchmakingCounts();
        for (const user of updatedUsers) {
            getIO().to(getUserRoom(user.id)).emit('user:ratings:update', user.ratings);
        }
        for (const player of [game.white, game.black]) {
            cancelPremoves(String(player.playerId), undefined, String(game._id));
        }
        this.emitActiveGameCleared(game);
        for (const botId of released) botQueueService.scheduleBotSearch(botId);

        return game;
    }
}

export const gameFinalizerService = new GameFinalizerService();
