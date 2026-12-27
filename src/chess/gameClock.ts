import type { GameDocument } from '../models/Game.model';
import type { Side } from './types/chess.types';
import { GAME_TIME_MS, type GameMode } from './types/gameMode.types';

type GameClock = NonNullable<GameDocument['clock']>;

export function createClock(mode: GameMode, now = Date.now()) {
    const time = GAME_TIME_MS[mode];
    return { whiteMs: time, blackMs: time, deadlineAt: new Date(now + time) };
}

export function advanceClock(clock: GameClock, moved: Side, now: number) {
    const deadline = clock.deadlineAt.getTime();
    const startingTime = moved === 'white' ? clock.whiteMs : clock.blackMs;
    const moveTime = Math.max(now, deadline - startingTime);
    const remaining = Math.max(0, deadline - moveTime);
    return {
        whiteMs: moved === 'white' ? remaining : clock.whiteMs,
        blackMs: moved === 'black' ? remaining : clock.blackMs,
        deadlineAt: new Date(moveTime + (moved === 'white' ? clock.blackMs : clock.whiteMs)),
    };
}

export function serializeGame(game: GameDocument) {
    const data = game.toObject();
    return {
        ...data,
        white: { ...data.white, avatarURL: null, avatarFrameURL: null },
        black: { ...data.black, avatarURL: null, avatarFrameURL: null },
        ...(game.clock && { serverTime: Date.now() }),
    };
}
