// Lists a player's monthly archives through the Chess.com public API
// and extracts PGN games for download, optionally limited to the most recent games.

const monthPattern = /^20\d{2}\/(0[1-9]|1[0-2])$/;
const usernamePattern = /^[a-z0-9_-]{1,50}$/i;

export class ChessComError extends Error {
    constructor(readonly status: number, message: string) {
        super(message);
    }
}

function playerName(input: unknown) {
    if (typeof input === 'string') {
        const value = input.trim();
        if (usernamePattern.test(value)) return value.toLowerCase();
        const match = value.match(/^(?:https?:\/\/)?(?:www\.)?chess\.com\/(?:[a-z]{2}(?:-[a-z]{2})?\/)?member\/([a-z0-9_-]{1,50})\/?(?:[?#].*)?$/i);
        if (match) return match[1].toLowerCase();
    }
    throw new ChessComError(400, 'Enter a Chess.com member profile URL or username.');
}

async function request(username: string, archive: string, signal: AbortSignal) {
    // Only send validated names and months to the fixed API host. Never follow supplied URLs.
    const response = await fetch(`https://api.chess.com/pub/player/${username}/games/${archive}`, {
        headers: { 'User-Agent': 'ChessHub-PGN/1.0 (+https://github.com/MaximMudrak23/ChessHubBack)' },
        signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
        redirect: 'error',
    });
    if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 404 || response.status === 410) {
            throw new ChessComError(404, archive === 'archives' ? 'Chess.com player not found.' : 'Monthly archive unavailable.');
        }
        if (response.status === 429) throw new ChessComError(429, 'Chess.com rate limit reached. Try again later.');
        throw new ChessComError(502, 'Chess.com could not return the archive.');
    }
    return response.json();
}

export async function listArchives(profile: unknown, signal: AbortSignal) {
    const username = playerName(profile);
    const { archives } = await request(username, 'archives', signal);
    if (!Array.isArray(archives)) throw new ChessComError(502, 'Invalid archive list.');
    const months = new Set<string>();
    for (const archive of archives) {
        const month = typeof archive === 'string' && archive.match(/\/games\/(\d{4}\/\d{2})\/?$/)?.[1];
        if (!month || !monthPattern.test(month)) throw new ChessComError(502, 'Invalid archive month.');
        months.add(month);
    }
    return { username, months: [...months].sort().reverse() };
}

export async function readArchive(profile: unknown, month: unknown, limit: unknown, signal: AbortSignal) {
    const username = playerName(profile);
    if (typeof month !== 'string' || !monthPattern.test(month)) throw new ChessComError(400, 'Invalid archive month.');
    if (limit !== undefined && (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1)) {
        throw new ChessComError(400, 'Game limit must be a positive whole number.');
    }

    // The list can outlive a removed archive. Other months are still usable.
    const data = await request(username, month, signal).catch(error => {
        if (error instanceof ChessComError && error.status === 404) return null;
        throw error;
    });
    if (data === null) return { count: 0, skipped: 0, pgn: '', unavailable: true };
    const { games } = data;
    if (!Array.isArray(games)) throw new ChessComError(502, 'Invalid game archive.');
    // Chess.com orders finished games by end time, oldest first.
    const selected: string[] = [];
    let skipped = 0;
    for (let i = games.length - 1; i >= 0; i--) {
        if (selected.length === limit) break;
        const pgn = games[i]?.pgn;
        if (typeof pgn !== 'string' || !pgn.trimStart().startsWith('[')) {
            skipped++;
            continue;
        }
        selected.push(pgn.trim());
    }
    return { count: selected.length, skipped, pgn: selected.reverse().join('\n\n') };
}
