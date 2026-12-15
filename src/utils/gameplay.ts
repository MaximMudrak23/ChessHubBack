export const DEFAULT_PIECE_DISPLAY_MODE = 'missing-pieces';
export const PIECE_DISPLAY_MODES = [DEFAULT_PIECE_DISPLAY_MODE, 'net-difference'] as const;
export const DEFAULT_ANNOTATION_CLEAR_MODE = 'outside-click';
export const ANNOTATION_CLEAR_MODES = [DEFAULT_ANNOTATION_CLEAR_MODE, 'clicks-and-moves'] as const;
export const DEFAULT_ANNOTATION_STYLE = 'chess-com';
export const ANNOTATION_STYLES = [DEFAULT_ANNOTATION_STYLE, 'lichess'] as const;
export const DEFAULT_SQUARE_HOVER_MODE = 'always';
export const SQUARE_HOVER_MODES = [DEFAULT_SQUARE_HOVER_MODE, 'while-dragging', 'off'] as const;

export const DEFAULT_PREMOVE_MODE = 'single';
export const PREMOVE_MODES = ['off', DEFAULT_PREMOVE_MODE, 'unlimited'] as const;
type PremoveMode = (typeof PREMOVE_MODES)[number];

export function isPremoveMode(value: unknown): value is PremoveMode {
    return PREMOVE_MODES.some(mode => mode === value);
}

type PieceDisplayMode = (typeof PIECE_DISPLAY_MODES)[number];
type AnnotationClearMode = (typeof ANNOTATION_CLEAR_MODES)[number];
type AnnotationStyle = (typeof ANNOTATION_STYLES)[number];
type SquareHoverMode = (typeof SQUARE_HOVER_MODES)[number];

export interface GameplaySettings {
    pieceDisplayMode: PieceDisplayMode;
    annotationClearMode: AnnotationClearMode;
    annotationStyle: AnnotationStyle;
    squareHoverMode: SquareHoverMode;
    premoveMode: PremoveMode;
}

export function isPieceDisplayMode(value: unknown): value is PieceDisplayMode {
    return PIECE_DISPLAY_MODES.some(mode => mode === value);
}

export function isAnnotationClearMode(value: unknown): value is AnnotationClearMode {
    return ANNOTATION_CLEAR_MODES.some(mode => mode === value);
}

export function isAnnotationStyle(value: unknown): value is AnnotationStyle {
    return ANNOTATION_STYLES.some(style => style === value);
}

export function isSquareHoverMode(value: unknown): value is SquareHoverMode {
    return SQUARE_HOVER_MODES.some(mode => mode === value);
}
