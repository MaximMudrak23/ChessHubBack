import { matchmakingService } from './matchmaking.service';
import { UserModel } from "../models/User.model";
import { GameModel } from "../models/Game.model";
import { BotModel } from "../models/Bot.model";
import { MatchTicketModel } from "../models/MatchTicket.model";
import { getSelfUserDTO } from "../dtos/user.dto";
import { applyMoveToGameState } from "../chess/applyMoveToGameState";
import type { LastMove, Square, PromotionPiece, Side } from "../chess/types/chess.types";
import { normalizePieces } from "../chess/lib/normalizePieces";
import { getIO, getUserRoom, publishMatchmakingCounts } from "../socket/socket";
import { getGameStatus } from "../chess/lib/applyMove/getGameStatus";
import { canPlayPremove, resolvePremove, setPremoves } from './premove.service';
import { runGameAction } from './gameActions';
import { serializeGame } from '../chess/gameClock';
import { DEFAULT_GAME_MODE, GAME_MODES, getRatings, type GameMode } from '../chess/types/gameMode.types';
import { gameClockService } from './gameClock.service';
import { gameFinalizerService } from "./gameFinalizer.service";
import mongoose, { Types, type ClientSession } from 'mongoose';
import { getGameHistoryDTO, type GameHistoryRecord } from '../dtos/gameHistory.dto';
import { readPlayerAvatars } from './playerAvatars.service';

class GameService {
    private getUserSide(game: InstanceType<typeof GameModel>, userID: string): Side {
        if (!userID || typeof userID !== 'string') throw new Error('UNAUTHORIZED');

        for (const side of ['white', 'black'] as const) {
            const player = game[side];
            if (player.playerType === 'user' && String(player.playerId) === userID) {
                return side;
            }
        }

        throw new Error('NOT GAME PLAYER');
    }

    private lockSearchUser(userID: string, session: ClientSession) {
        // MatchmakingService.match writes the same document. A racing poll must
        // retry the active-game check before it can recreate a consumed ticket.
        return UserModel.findByIdAndUpdate(userID, { $inc: { __v: 1 } }, {
            session, timestamps: false, projection: { ratings: 1 },
        });
    }

    async findGame(userID: string, mode: GameMode = DEFAULT_GAME_MODE) {
        const search = await mongoose.connection.transaction(async session => {
            const user = await this.lockSearchUser(userID, session);
            if (!user) throw new Error('USER NOT FOUND');

            const filter = { ownerType: 'user', ownerId: user._id, status: 'searching' } as const;
            const game = await this.getActiveGame(userID, session);
            if (game) {
                const { deletedCount } = await MatchTicketModel.deleteMany(filter, { session });
                return { status: 'in_game' as const, game, queueChanged: deletedCount > 0 };
            }

            const existing = await MatchTicketModel.findOne({ ...filter, mode: { $in: GAME_MODES } }).session(session);
            if (existing) return { status: 'searching' as const, ticket: existing, queueChanged: false };

            await MatchTicketModel.deleteMany({ ...filter, mode: null }, { session });
            const ticket = await MatchTicketModel.findOneAndUpdate(
                { ...filter, mode },
                { $setOnInsert: { elo: getRatings(user.ratings)[mode], searchStartedAt: new Date() } },
                { upsert: true, returnDocument: 'after', session },
            );
            return { status: 'searching' as const, ticket, queueChanged: true };
        });
        if (search.queueChanged) void publishMatchmakingCounts();
        if (search.status === 'in_game') return { status: search.status, game: search.game };

        const { ticket } = search;
        const now = Date.now();
        const eloRange = matchmakingService.getEloRange(ticket.searchStartedAt, now);
        const opponentTicket = await matchmakingService.findOpponent(ticket, now);

        if (opponentTicket) {
            const game = await matchmakingService.match(ticket._id, opponentTicket._id);
            if (game) return { status: 'matched' as const, game };
        }

        // A bot or another user may have consumed this ticket during the lookup.
        if (await MatchTicketModel.exists({ _id: ticket._id, status: 'searching' })) {
            getIO()
                .to(getUserRoom(String(ticket.ownerId)))
                .emit('matchmaking:status:update', {
                    searching: true,
                    eloRange,
                    searchStartedAt: ticket.searchStartedAt,
                    mode: ticket.mode,
                });
        } else {
            const game = await this.getActiveGame(userID);
            if (game) return { status: 'in_game' as const, game };
        }
        return { status: 'searching' as const, eloRange, mode: ticket.mode, searchStartedAt: ticket.searchStartedAt };
    }

    async cancelSearch(userID: string) {
        const { deletedCount } = await mongoose.connection.transaction(async session => {
            await this.lockSearchUser(userID, session);
            return MatchTicketModel.deleteMany({
                ownerType: 'user', ownerId: userID, status: 'searching',
            }, { session });
        });
        if (deletedCount > 0) void publishMatchmakingCounts();
        matchmakingService.emitSearchStopped(userID);
        return true;
    }

    async finishGame(
        userID: string,
        gameId: string,
        finishedReason: string
    ) {
        const receivedAt = Date.now();
        return runGameAction(gameId, () => this.finishCurrentGame(userID, gameId, finishedReason, receivedAt));
    }

    private async finishCurrentGame(userID: string, gameId: string, finishedReason: string, receivedAt: number) {
        const existingGame = await GameModel.findById(gameId);
        if (!existingGame) throw new Error('GAME NOT FOUND');

        const userSide = this.getUserSide(existingGame, userID);
        if (existingGame.status === 'finished' || await gameClockService.expireIfDue(existingGame, receivedAt)) {
            const user = await UserModel.findById(userID);
            return { game: existingGame, user: user ? getSelfUserDTO(user) : null };
        }

        let finalWinner: 'white' | 'black' | 'draw';

        if (finishedReason === 'resignation') {
            finalWinner = userSide === 'white' ? 'black' : 'white';
        } else {
            const gameStatus = getGameStatus({
                pieces: normalizePieces(existingGame.pieces),
                currentTurn: existingGame.currentTurn as Side,
                lastMove: existingGame.lastMove as LastMove,
                halfmoveClock: existingGame.halfmoveClock,
                positionHistory: existingGame.positionHistory,
            });

            if (gameStatus === 'playing' || finishedReason !== gameStatus) {
                throw new Error('INVALID GAME RESULT');
            }

            finalWinner = gameStatus === 'checkmate'
                ? existingGame.currentTurn === 'white' ? 'black' : 'white'
                : 'draw';
        }

        await gameFinalizerService.finishGame({
            game: existingGame,
            winner: finalWinner,
            finishedReason,
        });

        getIO()
            .to(existingGame._id.toString())
            .emit('game:update', serializeGame(existingGame));

        const updatedUser = await UserModel.findById(userID);

        return {
            game: existingGame,
            user: updatedUser ? getSelfUserDTO(updatedUser) : null,
        };
    }

    async getGameById(id: string) {
        const existingGame = await GameModel.findById(id);
        if (!existingGame) throw new Error('GAME NOT FOUND');

        return existingGame;
    }

    async getGameHistory(id: string, page: number, limit: number, playerType: 'user' | 'bot' = 'user') {
        // Mongoose does not cast IDs inside aggregation pipelines.
        const playerId = new Types.ObjectId(id);
        const [history] = await GameModel.aggregate<{
            games: GameHistoryRecord[];
            total: { count: number }[];
        }>([
            {
                $match: {
                    status: 'finished',
                    winner: { $in: ['white', 'black', 'draw'] },
                    $or: [
                        { 'white.playerType': playerType, 'white.playerId': playerId },
                        { 'black.playerType': playerType, 'black.playerId': playerId },
                    ],
                },
            },
            {
                $project: {
                    'white.playerType': 1,
                    'white.playerId': 1,
                    'white.name': 1,
                    'white.elo': 1,
                    'black.playerType': 1,
                    'black.playerId': 1,
                    'black.name': 1,
                    'black.elo': 1,
                    winner: 1,
                    finishedAt: { $ifNull: ['$finishedAt', '$updatedAt'] },
                    movesCount: { $size: { $ifNull: ['$moves', []] } },
                },
            },
            {
                $facet: {
                    games: [
                        { $sort: { finishedAt: -1, _id: -1 } },
                        { $skip: (page - 1) * limit },
                        { $limit: limit },
                    ],
                    total: [{ $count: 'count' }],
                },
            },
        ]);

        const total = history?.total[0]?.count ?? 0;
        const games = history?.games ?? [];
        const avatar = await readPlayerAvatars(games.flatMap(game => [game.white, game.black]));
        return {
            games: games.map(game => getGameHistoryDTO(game, id, playerType, avatar)),
            pagination: {
                page,
                limit,
                total,
                totalPages: Math.ceil(total / limit),
                hasMore: page * limit < total,
            },
        };
    }

    async getActiveGame(userID: string, session?: ClientSession) {
        const activeGame = await GameModel.findOne({
            status: 'active',
            $or: [
                { 'white.playerType': 'user', 'white.playerId': userID },
                { 'black.playerType': 'user', 'black.playerId': userID },
            ],
        }, null, { session });

        return activeGame;
    }

    async makeMove(
        userID: string,
        gameId: string,
        pieceID: string,
        targetSquare: Square,
        promotion?: PromotionPiece
    ) {
        const receivedAt = Date.now();
        return runGameAction(gameId, async () => {
            const game = await GameModel.findById(gameId);
            if (!game) throw new Error('GAME NOT FOUND');
            const moved = await this.applyPlayerMove(game, this.getUserSide(game, userID), pieceID, targetSquare, promotion, receivedAt);
            if (!moved) throw new Error('ILLEGAL MOVE');
            return moved;
        });
    }

    queuePremoves(userID: string, socketId: string, gameId: string, version: unknown, moves: unknown, isCurrent: () => boolean) {
        const receivedAt = Date.now();
        return setPremoves(userID, socketId, gameId, version, moves, {
            isCurrent,
            playLate: async (move, expectedVersion) => {
                const game = await GameModel.findById(gameId);
                if (!game || game.status !== 'active' || game.__v !== expectedVersion || !isCurrent()) return null;

                const side = this.getUserSide(game, userID);
                if (game.currentTurn !== side || !canPlayPremove(game.pieces, move)) return null;

                const result = await this.applyPlayerMove(game, side, move.pieceID, move.targetSquare, move.promotion, receivedAt);
                if (!result || result.gameStatus === 'timeout') return null;
                return { version: game.__v, waiting: result.gameStatus === 'playing' && game.currentTurn !== side };
            },
        });
    }

    private async applyPlayerMove(
        existingGame: InstanceType<typeof GameModel>, userSide: Side,
        pieceID: string, targetSquare: Square, promotion: PromotionPiece | undefined, receivedAt: number,
    ) {
        if (existingGame.status !== 'active') throw new Error('GAME NOT ACTIVE');
        if (await gameClockService.expireIfDue(existingGame, receivedAt)) {
            return { game: serializeGame(existingGame), gameStatus: 'timeout' as const };
        }
        if (existingGame.currentTurn !== userSide) throw new Error('NOT YOUR TURN');

        const pieces = normalizePieces(existingGame.pieces);

        const moveResult = applyMoveToGameState({
            pieces,
            currentTurn: existingGame.currentTurn as any,
            moves: existingGame.moves as any,
            lastMove: existingGame.lastMove as any,
            halfmoveClock: existingGame.halfmoveClock,
            fullmoveNumber: existingGame.fullmoveNumber,
            positionHistory: existingGame.positionHistory,
            pieceID,
            targetSquare,
            promotion,
        });

        if (!moveResult) return null;

        const { result, clock, commit } = resolvePremove(existingGame, moveResult, receivedAt);
        if (clock && result.gameStatus === 'playing') existingGame.set('clock', clock);
        existingGame.pieces = result.pieces as any;
        existingGame.currentTurn = result.currentTurn;
        existingGame.moves = result.moves as any;
        existingGame.lastMove = result.lastMove as any;
        existingGame.halfmoveClock = result.halfmoveClock;
        existingGame.fullmoveNumber = result.fullmoveNumber;
        existingGame.positionHistory = result.positionHistory;

        if (result.gameStatus !== 'playing') {
            const winner =
                result.gameStatus === 'checkmate'
                    ? result.currentTurn === 'white'
                        ? 'black'
                        : 'white'
                    : 'draw';

            await gameFinalizerService.finishGame({
                game: existingGame,
                winner,
                finishedReason: result.gameStatus,
            });
        } else {
            await existingGame.save();
        }

        commit(existingGame.__v);
        const game = { ...serializeGame(existingGame), moveMeta: result.moveMeta };
        getIO().to(existingGame._id.toString()).emit('game:update', game);
        return { game, gameStatus: result.gameStatus };
    }

    async findGameForBot(botID: string) {
        const bot = await BotModel.findById(botID);
        if (!bot) return null;
        if (bot.status !== 'searching') return null;

        const ticket = await MatchTicketModel.findOne({
            ownerType: 'bot',
            ownerId: bot._id,
            status: 'searching',
            mode: { $in: GAME_MODES },
        });
        if (!ticket) return null;

        const opponent = await matchmakingService.findOpponent(ticket);
        return opponent ? matchmakingService.match(ticket._id, opponent._id) : null;
    }

    async getSearchStatus(userID: string) {
        const ticket = await MatchTicketModel.findOne({
            ownerType: 'user',
            ownerId: userID,
            status: 'searching',
            mode: { $in: GAME_MODES },
        });

        if (!ticket || await this.getActiveGame(userID)) {
            return {
                searching: false,
                eloRange: null,
            };
        }

        return {
            searching: true,
            eloRange: matchmakingService.getEloRange(ticket.searchStartedAt),
            searchStartedAt: ticket.searchStartedAt,
            mode: ticket.mode,
        };
    }
}

export const gameService = new GameService();
