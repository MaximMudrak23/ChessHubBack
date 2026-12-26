import { Router } from 'express';
import { authMiddleware } from '../middleware/auth.middleware';
import { findGame, cancelSearch, finishGame, getGameById, getGamePgn, getActiveGame, getGameHistory, makeMove, getSearchStatus } from '../controllers/game.controller';

const router = Router();

router.get('/by-id/:id', getGameById);
router.get('/by-id/:id/pgn', getGamePgn);
router.get('/active-game', authMiddleware, getActiveGame);
router.get('/history', authMiddleware, getGameHistory);
router.get('/history/:playerId', authMiddleware, getGameHistory);
router.get('/search-status', authMiddleware, getSearchStatus);

router.post('/move', authMiddleware, makeMove);
router.post('/find', authMiddleware, findGame);
router.post('/cancel-search', authMiddleware, cancelSearch);
router.post('/finish', authMiddleware, finishGame);

export default router;
