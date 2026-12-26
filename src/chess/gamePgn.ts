import type { GameDocument } from '../models/Game.model';
import { GAME_TIME_MS, isPgnTimeControl } from './types/gameMode.types';
import type { MoveHistoryRow } from './lib/applyMove/addMoveToHistory';

const initialFen = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const validMove = /^(?:O-O(?:-O)?|[KQRBN][a-h]?[1-8]?x?[a-h][1-8]|(?:[a-h]x)?[a-h][1-8](?:=[QRBN])?)[+#]?$/;

function tag(name: string, value: string) {
    const text = value.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    return `[${name} "${text}"]`;
}

function clockComment(ms: number, previousMs: number | undefined) {
    const tenths = Math.round(ms / 100);
    const hours = Math.floor(tenths / 36_000);
    const minutes = String(Math.floor(tenths / 600) % 60).padStart(2, '0');
    const seconds = String(Math.floor(tenths / 10) % 60).padStart(2, '0');
    const fraction = tenths % 10;
    const timestamp = previousMs !== undefined && previousMs >= ms
        ? `[%timestamp ${Math.round((previousMs - ms) / 100)}]`
        : '';
    return `{[%clk ${hours}:${minutes}:${seconds}${fraction ? '.' + fraction : ''}]${timestamp}}`;
}

function wrapTokens(tokens: string[]) {
    const lines: string[] = [];
    let line = '';
    for (const token of tokens) {
        if (line && line.length + token.length + 1 >= 80) {
            lines.push(line);
            line = '';
        }
        line = line ? `${line} ${token}` : token;
    }
    return [...lines, line].join('\n');
}

export function exportGamePgn(game: Pick<GameDocument, '_id' | 'white' | 'black' | 'createdAt' |
    'finishedReason' | 'status' | 'mode' | 'timeControl' | 'winner' | 'moves'>, timeZone = 'UTC') {
    const finished = game.status === 'finished';
    const result = finished && game.winner
        ? ({ white: '1-0', black: '0-1', draw: '1/2-1/2' } as const)[game.winner]
        : '*';
    const dateParts = new Intl.DateTimeFormat('en', {
        timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(game.createdAt ?? game._id.getTimestamp());
    const date = ['year', 'month', 'day'].map(key => dateParts.find(part => part.type === key)?.value).join('.');
    const timeControl = game.timeControl && isPgnTimeControl(game.timeControl) ? game.timeControl
        : game.mode ? String(GAME_TIME_MS[game.mode] / 1000) : '?';
    const headers = [
        tag('Event', 'Live Chess'),
        tag('Site', 'ChessHub'),
        tag('Date', date),
        tag('Round', '?'),
        tag('White', game.white.name ?? '?'),
        tag('Black', game.black.name ?? '?'),
        tag('Result', result),
    ];
    if (Number.isFinite(game.white.elo)) headers.push(tag('WhiteElo', String(game.white.elo)));
    if (Number.isFinite(game.black.elo)) headers.push(tag('BlackElo', String(game.black.elo)));
    headers.push(tag('TimeControl', timeControl));

    const moves: MoveHistoryRow[] = game.moves;
    const tokens: string[] = [];
    const clockedTokens: string[] = [];
    // Consecutive clock readings determine elapsed time in fixed-duration games.
    const initialMs = /^\d+$/.test(timeControl) ? Number(timeControl) * 1000 : undefined;
    const previousClock: Record<'white' | 'black', number | undefined> = { white: initialMs, black: initialMs };
    let hasClocks = false;
    for (const [index, row] of moves.entries()) {
        let whiteHasClock = false;
        for (const side of ['white', 'black'] as const) {
            const label = row[`${side}Move`];
            if (!label) continue;
            let san = label.replace(/^0-0(?:-0)?/, castling => castling.replace(/0/g, 'O'));
            if (!validMove.test(san)) throw new Error('INVALID PGN MOVES');
            if (finished && game.finishedReason === 'checkmate' && index === moves.length - 1 &&
                (side === 'black' || !row.blackMove)) san = san.replace(/[+#]?$/, '#');
            const number = String(index + 1);
            if (side === 'white') {
                tokens.push(`${number}.`);
                clockedTokens.push(`${number}.`);
            } else {
                // Repeat the black move number after a white clock comment.
                if (!row.whiteMove) tokens.push(`${number}...`);
                if (!row.whiteMove || whiteHasClock) clockedTokens.push(`${number}...`);
            }
            tokens.push(san);
            clockedTokens.push(san);
            const remainingMs = row[`${side}ClockMs`];
            if (timeControl !== '-' && typeof remainingMs === 'number' && Number.isFinite(remainingMs) && remainingMs >= 0) {
                clockedTokens.push(clockComment(remainingMs, initialMs === undefined ? undefined : previousClock[side]));
                previousClock[side] = remainingMs;
                if (side === 'white') whiteHasClock = true;
                hasClocks = true;
            } else {
                previousClock[side] = undefined;
            }
        }
    }
    const render = (movetext: string[]) => `${headers.join('\n')}\n\n${wrapTokens([...movetext, result])}\n\n`;
    return { initialFen, pgn: render(tokens), pgnWithClocks: hasClocks ? render(clockedTokens) : null };
}
