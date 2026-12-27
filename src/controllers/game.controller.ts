import { Request, Response } from 'express';
import { AuthRequest } from '../middleware/auth.middleware';
import { playerService } from '../services/player.service';
import { gameService } from '../services/game.service';
import { isObjectIdOrHexString } from 'mongoose';
import { serializeGame } from '../chess/gameClock';
import { gameWithCurrentAvatars } from '../services/playerAvatars.service';
import { exportGamePgn } from '../chess/gamePgn';
import { DEFAULT_GAME_MODE, isGameMode } from '../chess/types/gameMode.types';
import type { Square } from '../chess/types/chess.types';

export async function findGame(req: AuthRequest, res: Response) {
    try {
        const userID = req.userId;
        if (!userID) return res.status(401).json({ message: 'Unauthorized' });

        const { mode = DEFAULT_GAME_MODE } = req.body ?? {};
        if (!isGameMode(mode)) return res.status(400).json({ message: 'Invalid game mode' });
        const result = await gameService.findGame(userID, mode);

        return res.status(200).json(result.status === 'searching' ? result : { ...result, game: await gameWithCurrentAvatars(result.game) });
    } catch (error: any) {
        console.log('FIND GAME ERROR:', error);
        if (error.message === 'USER NOT FOUND') return res.status(404).json({ message: 'User not found' });
        return res.status(500).json({ message: 'Server error' });
    }
}

export async function cancelSearch(req: AuthRequest, res: Response) {
    try {
        const userID = req.userId;
        if (!userID) return res.status(401).json({ message: 'Unauthorized' });

        await gameService.cancelSearch(userID);

        return res.status(200).json({ message: 'Search cancelled' });
    } catch (error) {
        console.log('CANCEL SEARCH ERROR:', error);
        return res.status(500).json({ message: 'Server error' });
    }
}

export async function finishGame(req: AuthRequest, res: Response) {
    try {
        const userID = req.userId;
        if (!userID) return res.status(401).json({ message: 'Unauthorized' });

        const { gameId, finishedReason } = req.body ?? {};

        if (!gameId) return res.status(400).json({ message: 'Game ID is required' });
        if (!isObjectIdOrHexString(gameId)) return res.status(400).json({ message: 'Invalid game ID' });
        if (typeof finishedReason !== 'string' || !finishedReason) {
            return res.status(400).json({ message: 'Finish reason is required' });
        }

        const result = await gameService.finishGame(userID, gameId, finishedReason);

        return res.status(200).json({
            message: 'Game finished',
            game: serializeGame(result.game),
            user: result.user,
        });
    } catch (error: any) {
        console.log('FINISH GAME ERROR:', error);
        
        if (error.message === 'GAME NOT FOUND') {
            return res.status(404).json({ message: 'Game not found' });
        }
        if (error.message === 'UNAUTHORIZED') {
            return res.status(401).json({ message: 'Unauthorized' });
        }
        if (error.message === 'NOT GAME PLAYER') {
            return res.status(403).json({ message: 'Not a game participant' });
        }
        if (error.message === 'INVALID GAME RESULT') {
            return res.status(400).json({ message: 'Finish reason does not match the game state' });
        }
        if (error.name === 'VersionError') {
            return res.status(409).json({ message: 'Game state changed, reload the game' });
        }
        
        return res.status(500).json({ message: 'Server error' });
    }
}

export async function getGameById(req: Request, res: Response) {
    try {
        const id = String(req.params.id);

        const existingGame = await gameService.getGameById(id);

        return res.status(200).json({ game: await gameWithCurrentAvatars(existingGame) });
    } catch (error: any) {
        console.log('GET GAME BY ID ERROR:', error);
        if (error.message === 'GAME NOT FOUND') return res.status(404).json({ message: 'Game not found' });
        return res.status(500).json({ message: 'Server error' });
    }
}

export async function getGamePgn(req: Request, res: Response) {
    const id = String(req.params.id);
    if (!/^[a-f\d]{24}$/i.test(id)) return res.status(400).json({ message: 'Invalid game ID' });
    const { clocks, tz } = req.query;
    if (clocks !== undefined && clocks !== '1' && clocks !== '0') {
        return res.status(400).json({ message: 'Invalid clocks option' });
    }
    if (tz !== undefined) {
        if (typeof tz !== 'string' || !tz || tz.length > 64) {
            return res.status(400).json({ message: 'Invalid time zone' });
        }
        try {
            new Intl.DateTimeFormat('en', { timeZone: tz });
        } catch {
            return res.status(400).json({ message: 'Invalid time zone' });
        }
    }
    try {
        const game = await gameService.getGameById(id);
        const exported = exportGamePgn(game, tz);
        if (clocks === '1') {
            if (!exported.pgnWithClocks) return res.status(422).json({ message: 'No recorded move times for this game' });
            return res.status(200).json({ ...exported, pgn: exported.pgnWithClocks });
        }
        return res.status(200).json(exported);
    } catch (error) {
        if (error instanceof Error && error.message === 'GAME NOT FOUND') {
            return res.status(404).json({ message: 'Game not found' });
        }
        return res.status(500).json({ message: 'Could not export this game' });
    }
}

export async function getActiveGame(req: AuthRequest, res: Response) {
    try {
        const userID = req.userId;
        if (!userID) return res.status(401).json({ message: 'Unauthorized' });

        const activeGame = await gameService.getActiveGame(userID);

        return res.status(200).json({ game: activeGame ? await gameWithCurrentAvatars(activeGame) : null });
    } catch (error) {
        console.log('GET ACTIVE GAME ERROR:', error);
        return res.status(500).json({ message: 'Server error' });
    }
}

export async function getGameHistory(req: AuthRequest, res: Response) {
    try {
        const userID = req.userId;
        if (typeof userID !== 'string' || !isObjectIdOrHexString(userID)) {
            return res.status(401).json({ message: 'Unauthorized' });
        }

        const { page = '1', limit = '20' } = req.query;
        if (
            typeof page !== 'string' || !/^[1-9]\d*$/.test(page) ||
            typeof limit !== 'string' || !/^[1-9]\d*$/.test(limit) ||
            !Number.isSafeInteger(Number(page)) ||
            !Number.isSafeInteger(Number(limit)) || Number(limit) > 100 ||
            !Number.isSafeInteger(Number(page) * Number(limit))
        ) {
            return res.status(400).json({ message: 'Invalid pagination: page must be a positive integer, limit must be 1-100' });
        }

        const { playerId = userID } = req.params;
        if (typeof playerId !== 'string' || !isObjectIdOrHexString(playerId)) {
            return res.status(400).json({ message: 'Invalid player ID' });
        }
        const id = playerId.toLowerCase();
        const isBot = id !== userID && (await playerService.getPlayerById(id)).isBot;
        const history = await gameService.getGameHistory(id, Number(page), Number(limit), isBot ? 'bot' : 'user');
        return res.status(200).json(history);
    } catch (error) {
        if (error instanceof Error && error.message === 'PLAYER NOT FOUND') {
            return res.status(404).json({ message: 'Player not found' });
        }
        console.log('GET GAME HISTORY ERROR:', error);
        return res.status(500).json({ message: 'Server error' });
    }
}

export async function makeMove(req: AuthRequest, res: Response) {
    try {
        const userID = req.userId;
        if (!userID) return res.status(401).json({ message: 'Unauthorized' });

        const { gameId, pieceID, targetSquare, promotion } = req.body ?? {};

        if (!gameId || !pieceID || !targetSquare) {
            return res.status(400).json({ message: 'Move data is missing' });
        }
        if (!isObjectIdOrHexString(gameId)) return res.status(400).json({ message: 'Invalid game ID' });
        if (typeof pieceID !== 'string' || typeof targetSquare !== 'string' || !/^[a-h][1-8]$/.test(targetSquare)) {
            return res.status(400).json({ message: 'Invalid move data' });
        }

        if (
            promotion !== undefined &&
            !['q', 'r', 'b', 'n'].includes(promotion)
        ) {
            return res.status(400).json({
                message: 'Invalid promotion piece',
            });
        }

        const result = await gameService.makeMove(userID, gameId, pieceID, targetSquare as Square, promotion);

        return res.status(200).json(result);
    } catch (error: any) {
        console.log('MAKE MOVE ERROR:', error);

        if (error.message === 'GAME NOT FOUND') {
            return res.status(404).json({ message: 'Game not found' });
        }
        if (error.message === 'UNAUTHORIZED') {
            return res.status(401).json({ message: 'Unauthorized' });
        }
        if (error.message === 'NOT GAME PLAYER') {
            return res.status(403).json({ message: 'Not a game participant' });
        }
        if (error.message === 'NOT YOUR TURN') {
            return res.status(403).json({ message: 'Not your turn' });
        }
        if (error.message === 'GAME NOT ACTIVE') {
            return res.status(400).json({ message: 'Game is not active' });
        }
        if (error.message === 'ILLEGAL MOVE') {
            return res.status(400).json({ message: 'Illegal move' });
        }
        if (error.name === 'VersionError') {
            return res.status(409).json({ message: 'Game state changed, reload the game' });
        }

        return res.status(500).json({ message: 'Server error' });
    }
}

export async function getSearchStatus(req: AuthRequest, res: Response) {
    try {
        const userID = req.userId;
        if (!userID) return res.status(401).json({ message: 'Unauthorized' });

        const result = await gameService.getSearchStatus(userID);

        return res.status(200).json(result);
    } catch (error) {
        console.log('GET SEARCH STATUS ERROR:', error);
        return res.status(500).json({ message: 'Server error' });
    }
}
