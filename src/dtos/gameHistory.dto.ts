import type { Types } from 'mongoose';

type HistoryPlayer = {
    playerType: 'user' | 'bot';
    playerId: Types.ObjectId;
    name?: string | null;
    avatarURL?: string | null;
    elo?: number | null;
};

export type GameHistoryRecord = {
    _id: Types.ObjectId;
    white: HistoryPlayer;
    black: HistoryPlayer;
    winner: 'white' | 'black' | 'draw';
    movesCount: number;
    finishedAt: Date;
};

function getHistoryPlayerDTO(player: HistoryPlayer, avatarURL: string | null) {
    return {
        playerId: String(player.playerId),
        playerType: player.playerType,
        name: player.name ?? null,
        avatarURL,
        elo: player.elo ?? null,
    };
}

export function getGameHistoryDTO(
    game: GameHistoryRecord, id: string, playerType: HistoryPlayer['playerType'],
    avatar: (player: HistoryPlayer) => { avatarURL: string | null },
) {
    const playerSide = game.white.playerType === playerType && String(game.white.playerId) === id
        ? 'white'
        : 'black';
    const result = game.winner === 'draw' ? 'draw' : game.winner === playerSide ? 'win' : 'loss';

    return {
        id: String(game._id),
        white: getHistoryPlayerDTO(game.white, avatar(game.white).avatarURL),
        black: getHistoryPlayerDTO(game.black, avatar(game.black).avatarURL),
        result,
        movesCount: game.movesCount,
        finishedAt: game.finishedAt.toISOString(),
    };
}
