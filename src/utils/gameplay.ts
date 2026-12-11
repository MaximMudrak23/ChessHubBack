export const DEFAULT_PIECE_DISPLAY_MODE = 'missing-pieces';
export const PIECE_DISPLAY_MODES = [DEFAULT_PIECE_DISPLAY_MODE, 'net-difference'] as const;

export type PieceDisplayMode = (typeof PIECE_DISPLAY_MODES)[number];

export function isPieceDisplayMode(value: unknown): value is PieceDisplayMode {
    return PIECE_DISPLAY_MODES.some(mode => mode === value);
}
