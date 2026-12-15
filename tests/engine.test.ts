import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { UciEngineBase } from '../src/engines/UciEngineBase';

class TestEngine extends UciEngineBase {
    protected skillOptionName = null;
    constructor(protected binaryPath: string, protected timeoutMs = 1000) { super(); }
}

async function executable(t: any, body: string) {
    const dir = await mkdtemp(path.join(tmpdir(), 'chesshub-uci-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'engine');
    await writeFile(file, `#!${process.execPath}\n${body}`, { mode: 0o700 });
    return file;
}

const input = `require('node:readline').createInterface({input:process.stdin}).on('line', line => {
    if(line === 'uci') process.stdout.write('uciok\\n');
    if(line === 'isready') process.stdout.write('readyok\\n');
`;

test('UCI parser waits for a complete fragmented bestmove and tolerates stderr diagnostics', async t => {
    const file = await executable(t, input + `
        if(line === 'go movetime 500') {
            process.stderr.write('diagnostic\\n');
            process.stdout.write('info depth 1\\nbestmove e2');
            setTimeout(()=>process.stdout.write('e4 ponder e7e5\\n'),20);
        }
    });`);
    assert.equal(await new TestEngine(file).getBestMove('test'), 'e2e4');
});

test('UCI process exit rejects instead of leaving the move pending', async t => {
    const file = await executable(t, input + `if(line.startsWith('go ')) process.exit(3); });`);
    await assert.rejects(new TestEngine(file).getBestMove('test'), /ENGINE_EXIT code=3/);
});

test('UCI timeout terminates a silent engine', async t => {
    const file = await executable(t, 'setInterval(()=>{},1000);');
    await assert.rejects(new TestEngine(file, 100).getBestMove('test'), /ENGINE_TIMEOUT/);
});

test('UCI rejects malformed moves without passing them into the game', async t => {
    const file = await executable(t, input + `if(line.startsWith('go ')) process.stdout.write('bestmove (none)\\n'); });`);
    await assert.rejects(new TestEngine(file).getBestMove('test'), /ENGINE_INVALID_MOVE/);
});

test('missing engine binary rejects cleanly including stdin errors', async () => {
    await assert.rejects(new TestEngine('/nonexistent/chesshub-engine').getBestMove('test'), /ENGINE_START_FAILED|ENGINE_INPUT_FAILED/);
});
