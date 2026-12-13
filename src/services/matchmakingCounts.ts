import type { ClientSession } from 'mongoose';
import { GAME_MODES, type GameMode } from '../chess/types/gameMode.types';
import { MatchTicketModel } from '../models/MatchTicket.model';

export type MatchmakingCounts = Record<GameMode, number>;

export async function getMatchmakingCounts(session?: ClientSession): Promise<MatchmakingCounts> {
    const query = MatchTicketModel.aggregate<{ _id: GameMode; count: number }>([
        { $match: { status: 'searching', mode: { $in: GAME_MODES } } },
        { $group: { _id: { mode: '$mode', ownerType: '$ownerType', ownerId: '$ownerId' } } },
        { $group: { _id: '$_id.mode', count: { $sum: 1 } } },
    ]);
    if (session) query.session(session);

    const counts: MatchmakingCounts = { bullet: 0, blitz: 0, rapid: 0 };
    for (const { _id, count } of await query) counts[_id] = count;
    return counts;
}

export function chooseBotMode(counts: MatchmakingCounts): GameMode {
    const total = GAME_MODES.reduce((sum, mode) => sum + counts[mode], 0);
    const equalShare = 1 / GAME_MODES.length;
    let draw = Math.random();

    // Reserve half the probability for an even split across all modes.
    for (const mode of GAME_MODES) {
        const queueShare = total > 0 ? counts[mode] / total : equalShare;
        const chance = (equalShare + queueShare) / 2;
        if (draw < chance) return mode;
        draw -= chance;
    }

    return GAME_MODES[GAME_MODES.length - 1];
}
