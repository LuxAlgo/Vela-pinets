import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PreparedScript } from '@luxalgo/vela/plugin';
import { PineWorkerEngine } from '../src/pinets-worker/PineWorkerEngine';
import type { MainToWorker, WorkerToMain } from '../src/pinets-worker/protocol';

const workerUrl = '/pine.js';
const prepared: PreparedScript = { language: 'pine', inputs: [], meta: { title: 'Test', overlay: true }, reactsToViewport: false, token: null };
const workers: HostedWorker[] = [];

class HostedWorker extends EventTarget {
    readonly posted: MainToWorker[] = [];
    readonly terminate = vi.fn();

    constructor(readonly url: string) {
        super();
        workers.push(this);
    }

    postMessage(message: MainToWorker): void {
        this.posted.push(message);
    }

    reply(data: WorkerToMain): void {
        this.dispatchEvent(new MessageEvent('message', { data }));
    }

    get prepareId(): number {
        return this.posted.find((m) => m.kind === 'prepare')!.reqId;
    }
}

describe('hosted Pine worker startup', () => {
    beforeEach(() => {
        workers.length = 0;
        vi.stubGlobal('Worker', HostedWorker);
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    it('never falls back to a Blob when the host passes an empty URL', async () => {
        const engine = new PineWorkerEngine({ workerUrl: '' });
        await expect(engine.prepare('a', '1')).rejects.toThrow(/url/i);
        expect(workers).toHaveLength(0);
    });

    it.each(['error', 'messageerror'])('rejects all waiting scripts on %s and retries only on the next request', async (event) => {
        const engine = new PineWorkerEngine({ workerUrl });
        const waiting = Promise.allSettled([engine.prepare('a', '1'), engine.prepare('b', '2')]);
        const first = workers[0]!;
        // A 404 can surface as a plain event with no HTTP status or message.
        first.dispatchEvent(new Event(event));
        expect(first.terminate).toHaveBeenCalledOnce();
        expect(await waiting).toMatchObject([
            { status: 'rejected', reason: expect.any(Error) },
            { status: 'rejected', reason: expect.any(Error) },
        ]);
        vi.runAllTimers();
        expect(workers).toHaveLength(1);

        const retry = engine.prepare('a', '1');
        const next = workers[1]!;
        expect(workers.map((worker) => worker.url)).toEqual([workerUrl, workerUrl]);
        first.dispatchEvent(new Event('error'));
        first.reply({ kind: 'prepared', reqId: next.prepareId, error: 'stale' });
        next.reply({ kind: 'prepared', reqId: next.prepareId, prepared });
        await expect(retry).resolves.toEqual(prepared);
        vi.runAllTimers();
        expect(next.terminate).not.toHaveBeenCalled();
    });

    it('keeps the startup timer running after malformed or unrelated messages', async () => {
        const engine = new PineWorkerEngine({ workerUrl, startupTimeoutMs: 25 });
        const pending = engine.prepare('a', '1');
        const worker = workers[0]!;
        worker.dispatchEvent(new MessageEvent('message', { data: null }));
        worker.dispatchEvent(new MessageEvent('message', { data: { kind: 'log' } }));
        vi.advanceTimersByTime(25);
        expect(worker.terminate).toHaveBeenCalledOnce();
        await expect(pending).rejects.toThrow(/timed? out|timeout/i);
    });

    it('keeps a healthy worker after a script fails to prepare', async () => {
        const engine = new PineWorkerEngine({ workerUrl });
        const pending = engine.prepare('bad', '1');
        const worker = workers[0]!;
        worker.reply({ kind: 'prepared', reqId: worker.prepareId, error: 'Syntax error' });
        await expect(pending).rejects.toThrow('Syntax error');
        vi.runAllTimers();
        expect(worker.terminate).not.toHaveBeenCalled();
        worker.posted.shift();
        const next = engine.prepare('fixed', '1');
        expect(workers).toHaveLength(1);
        worker.reply({ kind: 'prepared', reqId: worker.prepareId, prepared });
        await expect(next).resolves.toEqual(prepared);
    });

    it.each([undefined, 25])('bounds a silent startup (startupTimeoutMs = %s)', async (startupTimeoutMs) => {
        const engine = new PineWorkerEngine({ workerUrl, startupTimeoutMs });
        const pending = engine.prepare('a', '1');
        vi.advanceTimersByTime((startupTimeoutMs ?? 10_000) - 1);
        expect(workers[0]!.terminate).not.toHaveBeenCalled();
        vi.advanceTimersByTime(1);
        expect(workers[0]!.terminate).toHaveBeenCalledOnce();
        await expect(pending).rejects.toThrow(/timed? out|timeout/i);
        expect(workers).toHaveLength(1);
    });

    it.each([0, 25])('allows a slow prepare after startup or with the timeout disabled (%i ms)', async (startupTimeoutMs) => {
        const engine = new PineWorkerEngine({ workerUrl, startupTimeoutMs });
        const pending = engine.prepare('a', '1');
        const worker = workers[0]!;
        if (startupTimeoutMs) worker.reply({ kind: 'ready' });
        vi.advanceTimersByTime(60_000);
        expect(worker.terminate).not.toHaveBeenCalled();
        worker.reply({ kind: 'prepared', reqId: worker.prepareId, prepared });
        await expect(pending).resolves.toEqual(prepared);
    });

    it('terminate cancels startup and clears its timer', async () => {
        const engine = new PineWorkerEngine({ workerUrl });
        const pending = engine.prepare('a', '1');
        engine.terminate();
        expect(vi.getTimerCount()).toBe(0);
        await expect(pending).rejects.toThrow(/terminat|cancel/i);
    });

    it('reports the failure to every live session even if a host callback throws', () => {
        const engine = new PineWorkerEngine({ workerUrl });
        const req = { prepared, market: { symbol: 'TEST', timeframe: '60' }, mode: 'live' as const, bars: [] };
        const onError = vi.fn();
        const error = new Error('host callback failed');
        const log = vi.spyOn(console, 'error').mockImplementation(() => {});
        try {
            engine.execute(req, { onModel: vi.fn(), onError: () => { throw error; } });
            engine.execute(req, { onModel: vi.fn(), onError });
            engine.terminate();
            expect(onError).toHaveBeenCalledOnce();
            expect(log).toHaveBeenCalledWith(expect.any(String), error);
        } finally {
            log.mockRestore();
        }
    });

    it('settles outstanding context reads on failure and isolates stale session calls and in-flight fetches', async () => {
        const engine = new PineWorkerEngine({ workerUrl });
        const onError = vi.fn();
        const fetchSeries = vi.fn(async () => []);
        const session = engine.execute(
            { prepared, market: { symbol: 'TEST', timeframe: '60' }, mode: 'live', bars: [], fetchSeries },
            { onModel: vi.fn(), onError },
        );
        const first = workers[0]!;
        const context = session.getContext!();
        first.reply({ kind: 'fetchSeries', reqId: 7, symbol: 'TEST', timeframe: '240', range: { limit: 1 } });
        expect(fetchSeries).toHaveBeenCalledOnce();
        first.dispatchEvent(new Event('error'));
        expect(onError).toHaveBeenCalledWith(expect.any(Error));
        const retry = engine.prepare('b', '2');
        const next = workers[1]!;
        await expect(context).resolves.toBeNull();
        session.update({});
        session.setVisibleRange({ left: 0, right: 1 });
        session.notifyBars();
        session.stop();
        await expect(session.getContext!()).resolves.toBeNull();
        expect(next.posted.map((m) => m.kind)).toEqual(['prepare']);
        next.reply({ kind: 'prepared', reqId: next.prepareId, prepared });
        await expect(retry).resolves.toEqual(prepared);
    });
});
