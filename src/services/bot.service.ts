import { randomUUID } from 'node:crypto';
import { getGameStatus } from '../chess/lib/applyMove/getGameStatus';
import { GameModel, type GameDocument } from '../models/Game.model';
import { piecesToFen } from '../chess/lib/piecesToFen';
import { applyEngineMove } from '../chess/lib/applyStockfishMove';
import { applyMoveToGameState } from '../chess/applyMoveToGameState';
import { normalizePieces } from '../chess/lib/normalizePieces';
import type { LastMove } from '../chess/types/chess.types';
import { getIO } from '../socket/socket';
import { resolvePremove } from './premove.service';
import { runGameAction } from './gameActions';
import { serializeGame } from '../chess/gameClock';
import { gameClockService } from './gameClock.service';
import { gameFinalizerService } from './gameFinalizer.service';
import { createEngine } from '../engines/EngineFactory';

export const botTurnFilter = {
    status: 'active' as const,
    $or: [
        { currentTurn: 'white' as const, 'white.playerType': 'bot' as const },
        { currentTurn: 'black' as const, 'black.playerType': 'bot' as const },
    ],
};

export function dueBotTurnFilter(now = new Date()) {
    return {
        ...botTurnFilter,
        $and: [
            { $or: [{ botLeaseUntil: null }, { botLeaseUntil: { $lte: now } }] },
            { $or: [{ botRetryAt: null }, { botRetryAt: { $lte: now } }] },
        ],
    };
}

export class BotService {
    private processingGames = new Set<string>();

    async makeBotMove(gameId: string) {
        if (this.processingGames.has(gameId)) return null;

        this.processingGames.add(gameId);

        const token = randomUUID();
        let attempts = 0;
        let engineName = '';
        let ownsLease = false;
        try {
            const startedAt = Date.now();
            const leaseUntil = new Date(startedAt + 30_000);
            const claim = await GameModel.findOneAndUpdate(
                { _id: gameId, ...dueBotTurnFilter() },
                { $set: { botLeaseToken: token, botLeaseUntil: leaseUntil } },
                { returnDocument: 'after', timestamps: false },
            ).select('+botAttempts').lean();
            if (!claim) return null;
            ownsLease = true;
            const { botAttempts, ...snapshot } = claim;
            attempts = botAttempts ?? 0;
            const game = GameModel.hydrate(snapshot);
            if (game.status !== 'active') return null;

            const activePlayer = game.currentTurn === 'white' ? game.white : game.black;
            if (activePlayer.playerType !== 'bot') return null;
            if (await gameClockService.expireIfDue(game)) return { game, gameStatus: 'timeout' as const };

            const engineType = activePlayer.engine ?? 'stockfish';
            engineName = engineType;
            const turn = game.currentTurn;
            const pieces = normalizePieces(game.pieces);
            const lastMove = game.lastMove as LastMove;
            const status = getGameStatus({
                pieces,
                currentTurn: turn,
                lastMove,
                halfmoveClock: game.halfmoveClock,
                positionHistory: game.positionHistory,
            });
            // Recover a crash after persisting the final move but before finalization.
            if (status !== 'playing') {
                await gameFinalizerService.finishGame({
                    game,
                    winner: status === 'checkmate' ? game.currentTurn === 'white' ? 'black' : 'white' : 'draw',
                    finishedReason: status,
                    botLeaseToken: token,
                });
                getIO().to(gameId).emit('game:update', serializeGame(game));
                return { game, gameStatus: status };
            }
            const version = game.__v;
            const fen = piecesToFen(pieces, turn, game.halfmoveClock, game.fullmoveNumber, lastMove);
            const engine = createEngine(engineType);
            const move = await engine.getBestMove(fen, { skillLevel: activePlayer.skillLevel ?? 5 });

            return await runGameAction(gameId, async () => {
                const freshGame = await GameModel.findById(gameId);
                if (!freshGame) throw new Error('GAME NOT FOUND');
                if (freshGame.status !== 'active') return null;
                if (freshGame.__v !== version) return null;
                if (freshGame.currentTurn !== turn) return null;

                const freshActivePlayer = freshGame.currentTurn === 'white'
                    ? freshGame.white
                    : freshGame.black;

                if (freshActivePlayer.playerType !== 'bot') return null;

                const freshPieces = normalizePieces(freshGame.pieces);

                const parsedMove = applyEngineMove({
                    move,
                    pieces: freshPieces,
                });

                if (!parsedMove) throw new Error('ENGINE_UNPARSABLE_MOVE');

                const moveResult = applyMoveToGameState({
                    pieces: freshPieces,
                    currentTurn: freshGame.currentTurn as any,
                    moves: freshGame.moves as any,
                    lastMove: freshGame.lastMove as any,
                    halfmoveClock: freshGame.halfmoveClock,
                    fullmoveNumber: freshGame.fullmoveNumber,
                    positionHistory: freshGame.positionHistory,
                    pieceID: parsedMove.pieceID,
                    targetSquare: parsedMove.targetSquare,
                    promotion: parsedMove.promotion,
                });

                if (!moveResult) throw new Error('ENGINE_ILLEGAL_MOVE');

                const movedAt = Date.now();
                if (await gameClockService.expireIfDue(freshGame, movedAt)) {
                    return { game: freshGame, gameStatus: 'timeout' as const };
                }

                const { result, clock, commit } = resolvePremove(freshGame, moveResult, movedAt);
                const state = {
                    pieces: result.pieces,
                    currentTurn: result.currentTurn,
                    moves: result.moves,
                    lastMove: result.lastMove,
                    halfmoveClock: result.halfmoveClock,
                    fullmoveNumber: result.fullmoveNumber,
                    positionHistory: result.positionHistory,
                };
                let finalGameDoc: GameDocument;
                if (result.gameStatus !== 'playing') {
                    // The final move and result commit together, even when the next side is human.
                    freshGame.set(state);
                    finalGameDoc = await gameFinalizerService.finishGame({
                        game: freshGame,
                        winner: result.gameStatus === 'checkmate'
                            ? result.currentTurn === 'white' ? 'black' : 'white'
                            : 'draw',
                        finishedReason: result.gameStatus,
                        botLeaseToken: token,
                    });
                } else {
                    const savedGame = await GameModel.findOneAndUpdate(
                        {
                            _id: freshGame._id,
                            __v: freshGame.__v,
                            status: 'active',
                            currentTurn: freshGame.currentTurn,
                            botLeaseToken: token,
                            botLeaseUntil: { $gt: new Date() },
                        },
                        {
                            $set: {
                                ...state,
                                ...(clock && { clock }),
                                botAttempts: 0,
                                botRetryAt: new Date(movedAt + 500),
                            },
                            $unset: { botLeaseToken: '', botLeaseUntil: '' },
                            $inc: { __v: 1 },
                        },
                        { returnDocument: 'after' },
                    );
                    if (!savedGame) return null;
                    ownsLease = false;
                    finalGameDoc = savedGame;
                }

                commit(finalGameDoc.__v);
                const updatedGame = {
                    ...serializeGame(finalGameDoc),
                    moveMeta: result.moveMeta,
                };

                getIO().to(gameId).emit('game:update', updatedGame);

                if (attempts > 0) this.log('bot_move_recovered', gameId, engineName, attempts);

                return {
                    game: updatedGame,
                    gameStatus: result.gameStatus,
                };
            });
        } catch (error) {
            if (ownsLease) {
                const attempt = attempts + 1;
                const delay = Math.min(60_000, 1000 * 2 ** Math.min(attempt, 6));
                await GameModel.updateOne(
                    { _id: gameId, botLeaseToken: token },
                    { $set: { botAttempts: attempt, botRetryAt: new Date(Date.now() + delay) } },
                    { timestamps: false },
                );
                this.log('bot_move_retry', gameId, engineName, attempt,
                    error instanceof Error ? (/^ENGINE_/.test(error.message) ? error.message : error.name) : 'UNKNOWN_ERROR', delay);
            } else {
                throw error;
            }
            return null;
        } finally {
            try {
                if (ownsLease) await GameModel.updateOne(
                    { _id: gameId, botLeaseToken: token },
                    { $unset: { botLeaseToken: '', botLeaseUntil: '' } },
                    { timestamps: false },
                );
            } finally {
                this.processingGames.delete(gameId);
            }
        }
    }

    private log(event: string, gameId: string, engine: string, attempt: number, reason?: string, retryInMs?: number) {
        console.log(JSON.stringify({ time: new Date().toISOString(), event, gameId, engine, attempt, reason, retryInMs }));
    }
}

export const botService = new BotService();
