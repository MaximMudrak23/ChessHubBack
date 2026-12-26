import type { PieceType, Square, PieceCode } from '../types/chess.types';
import { getPieceSide } from './getPiece';
import { canMovePiece } from './canMovePiece';
import { isMoveSafe } from './isMoveSafe';

// Creates a SAN move label for the game history and PGN export.

const pieceLabels = {
    p: '',
    r: 'R',
    n: 'N',
    b: 'B',
    q: 'Q',
    k: 'K',
};

type Args = {
    piece: PieceType;
    pieces: PieceType[];
    targetSquare: Square;
    isCapture: boolean;
    isCastling: boolean;
    promotedPiece: PieceCode | null;
    isCheck: boolean;
    isCheckmate: boolean;
};

export function createMoveLabel({
    piece,
    pieces,
    targetSquare,
    isCapture,
    isCastling,
    promotedPiece,
    isCheck,
    isCheckmate,
}: Args) {
    const ending = isCheckmate ? '#' : isCheck ? '+' : '';
    if (isCastling) return (targetSquare[0] === 'g' ? 'O-O' : 'O-O-O') + ending;

    const pieceName = piece.piece[1] as keyof typeof pieceLabels;
    const pieceLabel = pieceLabels[pieceName];

    const fromFile = piece.square[0];

    const samePieces = pieceName === 'p'
        ? []
        : pieces.filter(p =>
            p.id !== piece.id &&
            p.piece === piece.piece &&
            getPieceSide(p) === getPieceSide(piece) &&
            canMovePiece(p, pieces, targetSquare) &&
            isMoveSafe(p, pieces, targetSquare)
        );

    let disambiguation = '';
    if (pieceName === 'p') {
        if (isCapture) disambiguation = fromFile;
    } else if (samePieces.length) {
        if (samePieces.every(p => p.square[0] !== fromFile)) disambiguation = fromFile;
        else if (samePieces.every(p => p.square[1] !== piece.square[1])) disambiguation = piece.square[1];
        else disambiguation = piece.square;
    }

    const promotion = promotedPiece
        ? `=${promotedPiece[1].toUpperCase()}`
        : '';

    return `${pieceLabel}${disambiguation}${isCapture ? 'x' : ''}${targetSquare}${promotion}${ending}`;
}
