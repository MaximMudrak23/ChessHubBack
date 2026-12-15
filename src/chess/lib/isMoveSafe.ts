import type { PieceType, Square } from '../types/chess.types';
import { getPieceSide } from './getPiece';
import { isKingInCheck } from './isKingInCheck';
import { getMoveFlags } from './applyMove/getMoveFlags';
import { getNextPieces } from './applyMove/getNextPieces';

// Checks whether a move leaves own king safe.
// Used to reject moves that expose own king to check.

export function isMoveSafe(
    piece: PieceType,
    pieces: PieceType[],
    targetSquare: Square,
) {
    const side = getPieceSide(piece);
    const flags = getMoveFlags({ piece, pieces, targetSquare });
    const nextPieces = getNextPieces({
        pieces,
        movingPieceID: piece.id,
        targetPieceID: flags.targetPiece?.id,
        targetSquare,
        enPassantCapturedSquare: flags.enPassantCapturedSquare,
        promotedPiece: null,
        isCastling: flags.isCastling,
    });

    return !isKingInCheck(nextPieces, side);
}
