import mongoose from 'mongoose';
import { GameModel } from '../models/Game.model';
import { BotModel } from '../models/Bot.model';
import { UserModel } from '../models/User.model';
import { MatchTicketModel } from '../models/MatchTicket.model';
import { getPlayerFromTicket } from '../utils/getPlayerFromTicket';
import { GAME_MODES, GAME_TIME_MS } from '../chess/types/gameMode.types';
import { createClock } from '../chess/gameClock';
import { initialPieces } from '../chess/initialPieces';
import { getRandomSides } from '../utils/getRandomSides';
import { getIO, getPlayerRoom, getMatchmakingRoom, getUserRoom, publishMatchmakingCounts } from '../socket/socket';

const ELO_STEP = 200;
const ELO_STEP_MS = 30_000;
const MAX_ELO_RANGE = 1000;

class MatchmakingService {
    getEloRange(searchStartedAt: Date, now = Date.now()) {
        const elapsed = Math.max(0, now - searchStartedAt.getTime());
        const steps = 1 + Math.floor(elapsed / ELO_STEP_MS);
        return Math.min(steps * ELO_STEP, MAX_ELO_RANGE);
    }

    async findOpponent(ticket: InstanceType<typeof MatchTicketModel>, now = Date.now()) {
        const maxRange = this.getEloRange(ticket.searchStartedAt, now);
        // A wider rating gap requires more time in the queue from both players.
        const compatibleRanges = Array.from({ length: maxRange / ELO_STEP }, (_, step) => {
            const range = (step + 1) * ELO_STEP;
            return {
                elo: { $gte: ticket.elo - range, $lte: ticket.elo + range },
                ...(step > 0 ? { searchStartedAt: { $lte: new Date(now - step * ELO_STEP_MS) } } : {}),
            };
        });

        const [opponent] = await MatchTicketModel.aggregate<{ _id: mongoose.Types.ObjectId }>([
            {
                $match: {
                    _id: { $ne: ticket._id },
                    ownerId: { $ne: ticket.ownerId },
                    status: 'searching',
                    mode: ticket.mode,
                    $or: compatibleRanges,
                },
            },
            { $set: { ratingDifference: { $abs: { $subtract: ['$elo', ticket.elo] } } } },
            { $sort: { ratingDifference: 1, searchStartedAt: 1, _id: 1 } },
            { $limit: 1 },
            { $project: { _id: 1 } },
        ]);
        return opponent ?? null;
    }

    emitSearchStopped(userID: string) {
        getIO().to(getUserRoom(userID)).emit('matchmaking:status:update', {
            searching: false, eloRange: null, searchStartedAt: null,
        });
    }

    async match(firstTicketId: mongoose.Types.ObjectId, secondTicketId: mongoose.Types.ObjectId) {
        const game = await mongoose.connection.transaction(async session => {
            const tickets = await MatchTicketModel.find({
                _id: { $in: [firstTicketId, secondTicketId] }, status: 'searching', mode: { $in: GAME_MODES },
            }).sort({ ownerType: 1, ownerId: 1 }).session(session);
            if (tickets.length !== 2 || String(tickets[0].ownerId) === String(tickets[1].ownerId)) return null;

            const mode = tickets[0].mode;
            if (tickets[1].mode !== mode) return null;

            const now = Date.now();
            const gap = Math.abs(tickets[0].elo - tickets[1].elo);
            if (tickets.some(ticket => gap > this.getEloRange(ticket.searchStartedAt, now))) return null;

            // Write both participant documents before checking active games. Concurrent
            // matches involving either participant conflict and retry with a fresh snapshot.
            for (const ticket of tickets) {
                const filter = { _id: ticket.ownerId };
                const update = { $inc: { __v: 1 } };
                const result = ticket.ownerType === 'bot'
                    ? await BotModel.updateOne({ ...filter, status: 'searching' }, update, { session })
                    : await UserModel.updateOne(filter, update, { session });
                if (result.matchedCount !== 1) {
                    await MatchTicketModel.deleteMany({ ownerType: ticket.ownerType, ownerId: ticket.ownerId, status: 'searching' }, { session });
                    return null;
                }
            }
            const participants = tickets.map(t => ({ ownerType: t.ownerType, ownerId: t.ownerId }));
            for (const participant of participants) {
                const active = await GameModel.exists({
                    status: 'active',
                    $or: [
                        { 'white.playerType': participant.ownerType, 'white.playerId': participant.ownerId },
                        { 'black.playerType': participant.ownerType, 'black.playerId': participant.ownerId },
                    ],
                }).session(session);
                if (active) {
                    await MatchTicketModel.deleteMany({ ...participant, status: 'searching' }, { session });
                    return null;
                }
            }

            const first = await getPlayerFromTicket(tickets[0], session);
            const second = await getPlayerFromTicket(tickets[1], session);
            if (!first || !second) return null;
            const { firstSide } = getRandomSides();
            const [created] = await GameModel.create([{
                white: firstSide === 'white' ? first : second,
                black: firstSide === 'white' ? second : first,
                pieces: initialPieces,
                mode,
                timeControl: String(GAME_TIME_MS[mode] / 1000),
                clock: createClock(mode),
                status: 'active',
            }], { session });
            await MatchTicketModel.deleteMany({ $or: participants, status: 'searching' }, { session });
            for (const ticket of tickets) {
                if (ticket.ownerType === 'bot') {
                    await BotModel.updateOne({ _id: ticket.ownerId }, { $set: { status: 'playing' } }, { session });
                }
            }
            return created;
        });

        void publishMatchmakingCounts();
        // Never publish a game which might still be rolled back or retried.
        if (game) {
            for (const player of [game.white, game.black]) {
                getIO().to(getPlayerRoom(String(player.playerId))).emit('player:active-game:update', game._id.toString());
                if (player.playerType === 'user') {
                    getIO().to(getMatchmakingRoom(String(player.playerId))).emit('match:found', game._id.toString());
                    this.emitSearchStopped(String(player.playerId));
                }
            }
        }
        return game;
    }
}

export const matchmakingService = new MatchmakingService();
