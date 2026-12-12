import { spawn } from 'child_process';
import { ChessEngine, EngineOptions } from './ChessEngine.interface';

export abstract class UciEngineBase implements ChessEngine {
    protected abstract binaryPath: string;
    protected skillOptionName: string | null = 'Skill Level';
    protected minSkillLevel = 0;
    protected maxSkillLevel = 20;
    protected timeoutMs = 10_000;

    protected normalizeSkillLevel(skillLevel: number) {
        return Math.max(this.minSkillLevel, Math.min(this.maxSkillLevel, Math.round(skillLevel)));
    }

    getBestMove(fen: string, options: EngineOptions = {}): Promise<string> {
        const { skillLevel = 5, movetime = 500 } = options;
        const safeSkillLevel = this.normalizeSkillLevel(skillLevel);

        return new Promise((resolve, reject) => {
            const engine = spawn(this.binaryPath);
            let pending = '';
            let readySent = false;
            let goSent = false;
            let settled = false;
            const finish = (error?: Error, move?: string) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                engine.kill('SIGKILL');
                if (error) reject(error);
                else resolve(move!);
            };
            const timer = setTimeout(() => finish(new Error('ENGINE_TIMEOUT')), this.timeoutMs);
            engine.on('error', () => finish(new Error('ENGINE_START_FAILED')));
            engine.on('close', (code, signal) => {
                finish(new Error(`ENGINE_EXIT code=${code} signal=${signal}`));
            });
            engine.stdin.on('error', () => finish(new Error('ENGINE_INPUT_FAILED')));
            // Engines may write diagnostics to stderr without failing. Drain it; exit/timeout is authoritative.
            engine.stderr.resume();
            engine.stdout.on('data', data => {
                pending += data.toString();
                let newline: number;
                while (!settled && (newline = pending.indexOf('\n')) !== -1) {
                    const line = pending.slice(0, newline).trim();
                    pending = pending.slice(newline + 1);
                    if (line === 'uciok' && !readySent) {
                        readySent = true;
                        if (this.skillOptionName !== null) {
                            engine.stdin.write(`setoption name ${this.skillOptionName} value ${safeSkillLevel}\n`);
                        }
                        engine.stdin.write('isready\n');
                    } else if (line === 'readyok' && readySent && !goSent) {
                        goSent = true;
                        engine.stdin.write(`position fen ${fen}\ngo movetime ${movetime}\n`);
                    } else if (line.startsWith('bestmove ') && goSent) {
                        const move = line.split(/\s+/)[1];
                        if (!/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(move)) {
                            finish(new Error('ENGINE_INVALID_MOVE'));
                        } else {
                            finish(undefined, move);
                        }
                    }
                }
                if (pending.length > 65536) finish(new Error('ENGINE_INVALID_OUTPUT'));
            });
            engine.stdin.write('uci\n');
        });
    }
}
