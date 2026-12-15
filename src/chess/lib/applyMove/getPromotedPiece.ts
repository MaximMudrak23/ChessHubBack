import type {
    PieceCode,
    PieceType,
    PromotionPiece,
    Square,
} from '../../types/chess.types';

export function isPromotionMove(piece: PieceType, targetSquare: Square) {
    return (piece.piece === 'wp' && targetSquare[1] === '8') ||
        (piece.piece === 'bp' && targetSquare[1] === '1');
}

export function getPromotedPiece(
    piece: PieceType,
    targetSquare: Square,
    promotion?: PromotionPiece,
): PieceCode | null {
    if (!promotion || !isPromotionMove(piece, targetSquare)) return null;
    return `${piece.piece[0]}${promotion}` as PieceCode;
}
