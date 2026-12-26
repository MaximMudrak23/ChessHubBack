import type { RequestHandler } from 'express';
import { ChessComError, listArchives, readArchive } from '../tools/chessComGameExporter';

function chessComHandler(action: 'archives' | 'games'): RequestHandler {
    return async (req, res) => {
        const controller = new AbortController();
        res.on('close', () => controller.abort());
        const { profile, month, limit } = req.body ?? {};
        try {
            const result = action === 'archives'
                ? await listArchives(profile, controller.signal)
                : await readArchive(profile, month, limit, controller.signal);
            res.json(result);
        } catch (error) {
            if (controller.signal.aborted) return;
            if (error instanceof ChessComError) {
                res.status(error.status).json({ message: error.message });
            } else {
                res.status(502).json({ message: 'Chess.com is unavailable. Try again later.' });
            }
        }
    };
}

export const getChessComArchives = chessComHandler('archives');
export const getChessComGames = chessComHandler('games');
