import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Response } from 'express';
import type { AuthRequest } from '../src/middleware/auth.middleware';
import { limitAccountSessionReads, limitSessionReads } from '../src/middleware/sessionReadLimit.middleware';

function checkLimit(middleware: typeof limitAccountSessionReads, request: Pick<AuthRequest, 'ip' | 'userId'>) {
    let status = 200;
    let retryAfter: number | undefined;
    const response = {
        setHeader: (_name: string, value: number) => { retryAfter = value; },
        status(code: number) {
            status = code;
            return this;
        },
        json() {},
    } as unknown as Response;
    let passed = false;
    middleware(request as AuthRequest, response, () => { passed = true; });
    return { status, retryAfter, passed };
}

test('session reads enforce account, address and total limits and recover after the window', t => {
    t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
    const allowed = { status: 200, retryAfter: undefined, passed: true };
    const limited = { status: 429, retryAfter: 10, passed: false };
    const byAccount = (userId?: string) => checkLimit(limitAccountSessionReads, { ip: undefined, userId });
    const byAddress = (ip: string) => checkLimit(limitSessionReads, { ip });

    assert.equal(byAccount().status, 401);
    for (let i = 0; i < 12; i++) assert.deepEqual(byAccount('first-account'), allowed);
    assert.deepEqual(byAccount('first-account'), limited);
    assert.deepEqual(byAccount('second-account'), allowed);

    for (let i = 0; i < 60; i++) assert.deepEqual(byAddress('192.0.2.1'), allowed);
    assert.deepEqual(byAddress('192.0.2.1'), limited);
    for (let i = 0; i < 60; i++) assert.deepEqual(byAddress('192.0.2.2'), allowed);
    assert.deepEqual(byAddress('192.0.2.3'), limited);

    t.mock.timers.tick(8501);
    assert.equal(byAddress('192.0.2.3').retryAfter, 2);
    t.mock.timers.tick(1499);
    assert.deepEqual(byAddress('192.0.2.1'), allowed);
    assert.deepEqual(byAccount('first-account'), allowed);
});
