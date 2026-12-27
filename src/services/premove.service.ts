import { applyMoveToGameState } from '../chess/applyMoveToGameState';
import { advanceClock } from '../chess/gameClock';
import type { PromotionPiece, Side, Square } from '../chess/types/chess.types';
import { GameModel, type GameDocument } from '../models/Game.model';
import { UserModel } from '../models/User.model';
import { DEFAULT_PREMOVE_MODE } from '../utils/gameplay';
import { runGameAction } from './gameActions';

const PREMOVE_MS = 100;
type MoveResult = NonNullable<ReturnType<typeof applyMoveToGameState>>;
export type Premove = {
    pieceID: string;
    from: Square;
    targetSquare: Square;
    promotion?: PromotionPiece;
    requiresOccupiedTarget?: boolean;
};
type Plan = {
    gameId: string;
    socketId: string;
    version: number;
    moves: Premove[];
};
type PremoveStatus = 'queued' | 'played' | 'cleared' | 'rejected';
type QueueOptions = {
    isCurrent?: () => boolean;
    playLate?: (move: Premove, version: number) => Promise<{ version: number; waiting: boolean } | null>;
};

// Only the owning socket can cancel a plan. Never attach it to a public game document.
const queues = new Map<string, Plan>();

function recordClock(move: MoveResult, side: Side, remainingMs: number | undefined): MoveResult {
    if (remainingMs === undefined) return move;
    const last = move.moves[move.moves.length - 1];
    return {
        ...move,
        moves: [...move.moves.slice(0, -1), { ...last, [`${side}ClockMs`]: remainingMs }],
    };
}

function isSquare(value: unknown): value is Square {
    return typeof value === 'string' && /^[a-h][1-8]$/.test(value);
}

function isPremove(value: unknown): value is Premove {
    if (!value || typeof value !== 'object') return false;
    const move = value as Partial<Premove>;
    return typeof move.pieceID === 'string' && move.pieceID.length > 0 && move.pieceID.length <= 64 &&
        isSquare(move.from) && isSquare(move.targetSquare) && move.from !== move.targetSquare &&
        (move.promotion === undefined || ['q', 'r', 'b', 'n'].includes(move.promotion)) &&
        (move.requiresOccupiedTarget === undefined || typeof move.requiresOccupiedTarget === 'boolean');
}

function matchesPlayedMove(game: GameDocument, move: Premove) {
    return game.lastMove?.from === move.from && game.lastMove.to === move.targetSquare &&
        game.pieces.some(piece => piece.id === move.pieceID && piece.square === move.targetSquare &&
            (!move.promotion || piece.piece?.[1] === move.promotion));
}

export function canPlayPremove(pieces: GameDocument['pieces'] | MoveResult['pieces'], move: Premove) {
    return pieces.some(piece => piece.id === move.pieceID && piece.square === move.from) &&
        (!move.requiresOccupiedTarget || pieces.some(piece => piece.square === move.targetSquare));
}

export function cancelPremoves(userId: string, socketId?: string, gameId?: string) {
    const plan = queues.get(userId);
    if (plan && (!socketId || plan.socketId === socketId) && (!gameId || plan.gameId === gameId)) {
        queues.delete(userId);
    }
}

export function setPremoves(
    userId: string, socketId: string, gameId: string, version: unknown, moves: unknown, options: QueueOptions = {},
): Promise<PremoveStatus> {
    if (options.isCurrent?.() === false || !Array.isArray(moves) || (moves.length > 0 &&
        (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 0 || !moves.every(isPremove)))) {
        return Promise.resolve('rejected');
    }

    return runGameAction(gameId, async () => {
        if (options.isCurrent?.() === false) return 'rejected';
        if (!moves.length) {
            cancelPremoves(userId, socketId, gameId);
            return 'cleared';
        }

        const [game, user] = await Promise.all([
            GameModel.findById(gameId, 'white black currentTurn status pieces lastMove __v'),
            UserModel.findById(userId, 'premoveMode'),
        ]);
        if (!game || !user || game.status !== 'active' || options.isCurrent?.() === false) return 'rejected';

        const side = (['white', 'black'] as const).find(side =>
            game[side].playerType === 'user' && String(game[side].playerId) === userId);
        if (!side) return 'rejected';
        const mode = user.premoveMode ?? DEFAULT_PREMOVE_MODE;
        if (mode === 'off' || (mode === 'single' && moves.length !== 1)) return 'rejected';

        const [head, ...tail] = moves as Premove[];
        const piecesById = new Map(game.pieces.map(piece => [piece.id, piece]));
        if (moves.some(move => {
            const piece = piecesById.get(move.pieceID);
            // Once the board advances, a captured piece in the tail can't invalidate the head.
            return piece ? piece.piece?.[0] !== side[0] : game.__v === version;
        })) return 'rejected';

        const nextVersion = Number(version) + 1;
        if (game.currentTurn === side) {
            if (game.__v !== nextVersion || !options.playLate || !canPlayPremove(game.pieces, head)) return 'rejected';

            // The opponent committed first. Play from that exact position on the running clock.
            const played = await options.playLate(head, game.__v);
            if (!played) return 'rejected';
            if (played.waiting && tail.length && options.isCurrent?.() !== false) {
                queues.set(userId, { gameId, socketId, version: played.version, moves: tail });
            } else {
                cancelPremoves(userId, undefined, gameId);
            }
            return 'played';
        }

        if (game.__v === version && game.pieces.some(piece => piece.id === head.pieceID && piece.square === head.from)) {
            queues.set(userId, { gameId, socketId, version: game.__v, moves });
            return 'queued';
        }

        // A queue extension may arrive just after the first queued move committed.
        if (game.__v === nextVersion && matchesPlayedMove(game, head)) {
            if (tail.length) queues.set(userId, { gameId, socketId, version: game.__v, moves: tail });
            else cancelPremoves(userId, socketId, gameId);
            return tail.length ? 'queued' : 'played';
        }
        return 'rejected';
    });
}

// Both plies are persisted by the caller in one version-checked write. Consume the
// queue only after that write succeeds, including when a bot has to retry a move.
export function resolvePremove(game: GameDocument, move: MoveResult, movedAt: number) {
    const clock = game.clock && advanceClock(game.clock, game.currentTurn, movedAt);
    move = recordClock(move, game.currentTurn, clock?.[game.currentTurn === 'white' ? 'whiteMs' : 'blackMs']);
    const unchanged = { result: move, clock, commit: () => {} };
    const side = move.currentTurn;
    const player = game[side];
    if (move.gameStatus !== 'playing' || player.playerType !== 'user') return unchanged;

    const userId = String(player.playerId);
    const plan = queues.get(userId);
    if (!plan || plan.gameId !== String(game._id) || plan.version !== game.__v) return unchanged;

    const [head, ...tail] = plan.moves;
    const timeKey = side === 'white' ? 'whiteMs' : 'blackMs';
    const canPlay = (!clock || clock[timeKey] > PREMOVE_MS) && canPlayPremove(move.pieces, head);
    const reply = canPlay ? applyMoveToGameState({
        ...move, pieceID: head.pieceID, targetSquare: head.targetSquare, promotion: head.promotion,
    }) : null;

    if (reply && clock) {
        clock[timeKey] -= PREMOVE_MS;
        const opponentMs = side === 'white' ? clock.blackMs : clock.whiteMs;
        clock.deadlineAt = new Date(movedAt + opponentMs);
    }
    return {
        result: reply ? recordClock(reply, side, clock?.[timeKey]) : move,
        clock,
        commit(committedVersion: number) {
            if (queues.get(userId) !== plan) return;
            if (reply?.gameStatus === 'playing' && tail.length) {
                queues.set(userId, { ...plan, version: committedVersion, moves: tail });
            } else {
                queues.delete(userId);
            }
        },
    };
}
