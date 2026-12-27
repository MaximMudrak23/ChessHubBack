import { GameModel, type GameDocument } from '../models/Game.model';
import { getIO } from '../socket/socket';
import { gameFinalizerService } from './gameFinalizer.service';
import { runGameAction } from './gameActions';
import { serializeGame } from '../chess/gameClock';

class GameClockService {
    private timer?: ReturnType<typeof setTimeout>;
    private lastErrorAt = 0;

    async expireIfDue(game: GameDocument, now = Date.now()) {
        if (game.status !== 'active' || !game.clock || game.clock.deadlineAt.getTime() > now) return false;

        await gameFinalizerService.finishGame({
            game,
            winner: game.currentTurn === 'white' ? 'black' : 'white',
            finishedReason: 'timeout',
        });
        getIO().to(String(game._id)).emit('game:update', serializeGame(game));
        return true;
    }

    async tick() {
        const now = new Date();
        const games = await GameModel.find({ status: 'active', 'clock.deadlineAt': { $lte: now } })
            .sort({ 'clock.deadlineAt': 1 }).limit(50);

        const results = await Promise.allSettled(games.map(game =>
            runGameAction(String(game._id), async () => {
                const current = await GameModel.findById(game._id);
                if (current) await this.expireIfDue(current, now.getTime());
            })
        ));
        for (const result of results) {
            // A move or another worker may have committed against the same snapshot.
            if (result.status === 'rejected' && result.reason?.name !== 'VersionError') throw result.reason;
        }
    }

    start() {
        if (this.timer) return;
        const run = async () => {
            try {
                await this.tick();
            } catch {
                if (Date.now() - this.lastErrorAt > 60_000) {
                    this.lastErrorAt = Date.now();
                    console.error('Game clock worker will retry');
                }
            } finally {
                this.timer = setTimeout(run, 500);
            }
        };
        this.timer = setTimeout(run, 0);
    }
}

export const gameClockService = new GameClockService();
