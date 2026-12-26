export const GAME_MODES = ['bullet', 'blitz', 'rapid'] as const;
export type GameMode = typeof GAME_MODES[number];
export type GameRatings = Record<GameMode, number>;

export const DEFAULT_GAME_MODE: GameMode = 'rapid';
export const INITIAL_GAME_RATING = 1000;

export const GAME_TIME_MS: Record<GameMode, number> = {
    bullet: 60_000,
    blitz: 180_000,
    rapid: 600_000,
};

export function isPgnTimeControl(value: string) {
    return /^(?:-|[1-9]\d{0,8}(?:\+\d{1,9}|\/[1-9]\d{0,8})?)$/.test(value);
}

export function isGameMode(value: unknown): value is GameMode {
    return GAME_MODES.some(mode => mode === value);
}

export function getRatings(ratings?: Partial<GameRatings>): GameRatings {
    return {
        bullet: ratings?.bullet ?? INITIAL_GAME_RATING,
        blitz: ratings?.blitz ?? INITIAL_GAME_RATING,
        rapid: ratings?.rapid ?? INITIAL_GAME_RATING,
    };
}
