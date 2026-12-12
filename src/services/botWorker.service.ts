import { GameModel } from '../models/Game.model';
import { botService, botTurnFilter, dueBotTurnFilter } from './bot.service';

export class BotWorkerService {
    private timer?: ReturnType<typeof setTimeout>;
    private running = false;
    private stopped = true;
    private lastErrorAt = 0;

    start() {
        if (!this.stopped) return;
        this.stopped = false;
        void this.run(true);
    }

    stop() {
        this.stopped = true;
        clearTimeout(this.timer);
    }

    async tick() {
        if (this.running) return;
        this.running = true;
        try {
            // Bound engine CPU use. Sorting prevents failed or busy games starving others.
            const games = await GameModel.find(dueBotTurnFilter())
                .sort({ botRetryAt: 1, updatedAt: 1 }).limit(4).select('_id');
            const results = await Promise.allSettled(games.map(game => botService.makeBotMove(String(game._id))));
            if (results.some(result => result.status === 'rejected')) throw new Error('BOT_TURN_FAILED');
        } finally {
            this.running = false;
        }
    }

    private async run(startup = false) {
        try {
            if (startup) {
                const games = await GameModel.find(botTurnFilter).select('_id');
                for (const game of games) {
                    console.log(JSON.stringify({ time: new Date().toISOString(), event: 'bot_game_resume', gameId: String(game._id) }));
                }
            }
            await this.tick();
        } catch {
            if (Date.now() - this.lastErrorAt > 60_000) {
                this.lastErrorAt = Date.now();
                console.error(JSON.stringify({ time: new Date().toISOString(), event: 'bot_worker_retry', retryInMs: 1000 }));
            }
        } finally {
            if (!this.stopped) this.timer = setTimeout(() => void this.run(), 1000);
        }
    }
}

export const botWorkerService = new BotWorkerService();
