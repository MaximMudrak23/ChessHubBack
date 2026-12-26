import { applyMoveToGameState } from '../chess/applyMoveToGameState';
import { advanceClock } from '../chess/gameClock';
import type { PromotionPiece, Side, Square } from '../chess/types/chess.types';
import { GameModel, type GameDocument } from '../models/Game.model';
import { UserModel } from '../models/User.model';
import { DEFAULT_PREMOVE_MODE } from '../utils/gameplay';

const PREMOVE_MS = 100;
type MoveResult = NonNullable<ReturnType<typeof applyMoveToGameState>>;
type Premove = {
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
type Queue = { plan: Plan; authorized: Promise<boolean> };

// Only the owning socket can cancel a plan. Never attach it to a public game document.
const queues = new Map<string, Queue>();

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

function advancePlan(plan: Plan) {
    plan.moves = plan.moves.slice(1);
    plan.version++;
}

async function authorize(userId: string, plan: Plan) {
    const { gameId, version, moves } = plan;
    const [game, user] = await Promise.all([
        GameModel.findById(gameId, 'white black currentTurn status pieces lastMove __v'),
        UserModel.findById(userId, 'premoveMode'),
    ]);
    if (!game || !user || game.status !== 'active') return false;
    const side = game.currentTurn === 'white' ? 'black' : 'white';
    if (game[side].playerType !== 'user' || String(game[side].playerId) !== userId) return false;
    const mode = user.premoveMode ?? DEFAULT_PREMOVE_MODE;
    if (mode === 'off' || (mode === 'single' && moves.length !== 1)) return false;
    const own = new Set(game.pieces.filter(p => p.piece?.[0] === side[0]).map(p => p.id));
    if (!moves.every(move => own.has(move.pieceID))) return false;
    if (game.__v !== version) {
        // An extension can cross the committed reply on the wire. Only accept its
        // tail if the exact first move has just been played by the waiting user.
        const first = moves[0];
        if (game.__v !== version + 1 || moves.length < 2 ||
            game.lastMove?.from !== first.from || game.lastMove.to !== first.targetSquare ||
            !game.pieces.some(p => p.id === first.pieceID && p.square === first.targetSquare &&
                (!first.promotion || p.piece?.[1] === first.promotion))) return false;
        if (plan.version === version) advancePlan(plan);
        return true;
    }
    return game.pieces.some(p => p.id === moves[0].pieceID && p.square === moves[0].from);
}

export function cancelPremoves(userId: string, socketId?: string, gameId?: string) {
    const plan = queues.get(userId)?.plan;
    if (plan && (!socketId || plan.socketId === socketId) && (!gameId || plan.gameId === gameId)) {
        queues.delete(userId);
    }
}

export async function setPremoves(userId: string, socketId: string, gameId: string, version: unknown, moves: unknown) {
    if (!Array.isArray(moves)) return false;
    if (!moves.length) {
        cancelPremoves(userId, socketId, gameId);
        return true;
    }
    if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 0 || !moves.every(isPremove)) return false;
    // Register before awaiting Mongo so a quick replacement or cancellation always wins.
    const plan = { gameId, socketId, version, moves };
    const queue = { plan, authorized: authorize(userId, plan).catch(() => false) };
    queues.set(userId, queue);
    const allowed = await queue.authorized;
    if (queues.get(userId) !== queue) return false;
    if (!allowed) queues.delete(userId);
    return allowed;
}

// Both plies are persisted by the caller in one version-checked write. Consume the
// queue only after that write succeeds, including when a bot has to retry a move.
export async function resolvePremove(game: GameDocument, move: MoveResult, movedAt: number) {
    const clock = game.clock && advanceClock(game.clock, game.currentTurn, movedAt);
    move = recordClock(move, game.currentTurn, clock?.[game.currentTurn === 'white' ? 'whiteMs' : 'blackMs']);
    const unchanged = { result: move, clock, commit: () => {} };
    const side = move.currentTurn;
    const player = game[side];
    if (move.gameStatus !== 'playing' || player.playerType !== 'user') return unchanged;

    const userId = String(player.playerId);
    const queue = queues.get(userId);
    if (!queue || queue.plan.gameId !== String(game._id) || !await queue.authorized ||
        queues.get(userId) !== queue || queue.plan.version !== game.__v) return unchanged;

    const { gameId, version, moves } = queue.plan;
    const head = moves[0];
    const timeKey = side === 'white' ? 'whiteMs' : 'blackMs';
    const canPlay = (!clock || clock[timeKey] > PREMOVE_MS) &&
        move.pieces.some(p => p.id === head.pieceID && p.square === head.from) &&
        (!head.requiresOccupiedTarget || move.pieces.some(p => p.square === head.targetSquare));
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
        commit() {
            const latest = queues.get(userId)?.plan;
            if (!latest || latest.gameId !== gameId || latest.version !== version) return;
            const first = latest.moves[0];
            if (!reply || reply.gameStatus !== 'playing' || latest.moves.length === 1 ||
                first.pieceID !== head.pieceID || first.from !== head.from ||
                first.targetSquare !== head.targetSquare || first.promotion !== head.promotion ||
                Boolean(first.requiresOccupiedTarget) !== Boolean(head.requiresOccupiedTarget)) {
                queues.delete(userId);
                return;
            }
            advancePlan(latest);
        },
    };
}
