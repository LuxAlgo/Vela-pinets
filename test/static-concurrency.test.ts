import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ExecutionRequest, IndicatorModel, LineLikeSeries, OHLCV, ScriptingEngine } from '@luxalgo/vela/plugin';
import { PineEngine, PineWorkerEngine } from '../src/index';
import { loadLoopbackWorker } from './fixtures/loopbackWorker';

const HOUR = 3_600_000;
const T0 = Date.UTC(2026, 0, 12, 10);

const bar = (i: number): OHLCV => ({
    time: T0 + i * HOUR,
    open: 100 + i,
    high: 101 + i,
    low: 99 + i,
    close: 100 + i,
    volume: 10,
});

const SOURCE = `//@version=6
indicator("Static concurrency probe")
v = input.int(1, "v")
sec = request.security("OTHER", "60", close)
plot(v, "v")
plot(close, "c")
plot(sec, "sec")
`;

interface Deferred<T> {
    promise: Promise<T>;
    resolve(value: T): void;
    reject(error: Error): void;
}

function deferred<T>(): Deferred<T> {
    let resolve!: (value: T) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

class DataUnavailableError extends Error {
    override readonly name = 'DataUnavailableError';
    readonly reason = 'timeframe';
    readonly symbol = 'OTHER';
    readonly timeframe = '60';
    readonly finest = '1M';
    constructor() {
        super('OTHER is not served at 60; its finest timeframe is 1M');
    }
}

function seriesValues(model: IndicatorModel, title: string): Array<number | null> {
    const s = model.series.find((x) => x.title === title) as LineLikeSeries | undefined;
    return s ? s.points.map((p) => p.value) : [];
}

describe('static concurrency and error recovery', () => {
    let loopback: Awaited<ReturnType<typeof loadLoopbackWorker>>;
    let workerEngine: PineWorkerEngine;

    beforeAll(async () => {
        loopback = await loadLoopbackWorker();
        workerEngine = new PineWorkerEngine({ createWorker: () => loopback.worker });
    });

    afterAll(() => {
        workerEngine.terminate();
        loopback.restore();
    });

    const engines = (): Array<['PineEngine' | 'PineWorkerEngine', ScriptingEngine]> => [
        ['PineEngine', new PineEngine()],
        ['PineWorkerEngine', workerEngine],
    ];

    it.each(['PineEngine', 'PineWorkerEngine'] as const)('%s: overlapping update() calls never emit stale models', async (kind) => {
        const engine = engines().find(([name]) => name === kind)![1];
        const prepared = await engine.prepare(SOURCE, `conc-update-${kind}`);
        const inputKey = prepared.inputs[0]!.key;
        const bars = [bar(0), bar(1)];
        const fetches: Array<Deferred<OHLCV[]>> = [];
        const models: IndicatorModel[] = [];
        const errors: Error[] = [];
        let dones = 0;

        const req: ExecutionRequest = {
            prepared,
            market: { symbol: 'CHART', timeframe: '60' },
            bars,
            getBars: () => bars,
            inputs: { [inputKey]: 1 },
            mode: 'static',
            fetchSeries: () => {
                const d = deferred<OHLCV[]>();
                fetches.push(d);
                return d.promise;
            },
        };

        const session = engine.execute(req, {
            onModel: (m) => models.push(m),
            onDone: () => {
                dones += 1;
            },
            onError: (e) => errors.push(e),
        });
        try {
            await vi.waitFor(() => expect(fetches).toHaveLength(1));

            // Supersede run 1 twice before its secondary fetch finishes.
            session.update({ [inputKey]: 2 });
            session.update({ [inputKey]: 3 });

            // Stale run 1 resolves late — its output must be suppressed.
            fetches[0]!.resolve([bar(0), bar(1)]);

            await vi.waitFor(() => expect(fetches).toHaveLength(2));
            fetches[1]!.resolve([bar(0), bar(1)]);

            await vi.waitFor(() => expect(dones).toBe(1));
            await new Promise((r) => setTimeout(r, 30));

            expect(errors).toEqual([]);
            expect(models).toHaveLength(1);
            expect(seriesValues(models[0]!, 'v')).toEqual([3, 3]);
            expect(dones).toBe(1);
        } finally {
            session.stop();
        }
    });

    it.each(['PineEngine', 'PineWorkerEngine'] as const)('%s: notifyBars() bursts coalesce without starving an in-flight run', async (kind) => {
        const engine = engines().find(([name]) => name === kind)![1];
        const prepared = await engine.prepare(SOURCE, `conc-bars-${kind}`);
        const bars = [bar(0), bar(1)];
        const fetches: Array<Deferred<OHLCV[]>> = [];
        const models: IndicatorModel[] = [];
        const errors: Error[] = [];

        const session = engine.execute(
            {
                prepared,
                market: { symbol: 'CHART', timeframe: '60' },
                bars,
                getBars: () => bars,
                inputs: {},
                mode: 'static',
                fetchSeries: () => {
                    const d = deferred<OHLCV[]>();
                    fetches.push(d);
                    return d.promise;
                },
            },
            { onModel: (m) => models.push(m), onError: (e) => errors.push(e) },
        );
        try {
            await vi.waitFor(() => expect(fetches).toHaveLength(1));

            // Burst of bar updates while run 1 is in flight must not cancel run 1 and must coalesce into 1 follow-up run.
            bars.push(bar(2));
            session.notifyBars();
            bars.push(bar(3));
            session.notifyBars();
            bars.push(bar(4));
            session.notifyBars();

            fetches[0]!.resolve([bar(0), bar(1)]);
            await vi.waitFor(() => expect(models).toHaveLength(1));
            expect(seriesValues(models[0]!, 'c')).toHaveLength(2);

            await vi.waitFor(() => expect(fetches).toHaveLength(2));
            fetches[1]!.resolve([...bars]);
            await vi.waitFor(() => expect(models).toHaveLength(2));
            await new Promise((r) => setTimeout(r, 30));

            expect(errors).toEqual([]);
            expect(fetches).toHaveLength(2);
            expect(models).toHaveLength(2);
            expect(seriesValues(models[1]!, 'c')).toHaveLength(5);
        } finally {
            session.stop();
        }
    });

    it('PineEngine.getContext() reports idle inside onModel, computing while running, idle after error, and idle after stop', async () => {
        const engine = new PineEngine();
        const prepared = await engine.prepare(SOURCE, 'conc-ctx');
        const bars = [bar(0), bar(1)];
        const fetches: Array<Deferred<OHLCV[]>> = [];
        const models: IndicatorModel[] = [];
        const errors: Error[] = [];
        let phaseInOnModel: string | undefined;
        let phaseInOnError: string | undefined;

        const session = engine.execute(
            {
                prepared,
                market: { symbol: 'CHART', timeframe: '60' },
                bars,
                getBars: () => bars,
                inputs: {},
                mode: 'static',
                fetchSeries: () => {
                    const d = deferred<OHLCV[]>();
                    fetches.push(d);
                    return d.promise;
                },
            },
            {
                onModel: (m) => {
                    models.push(m);
                    void session.getContext!().then((snap) => {
                        phaseInOnModel = snap?.phase;
                    });
                },
                onError: (e) => {
                    errors.push(e);
                    void session.getContext!().then((snap) => {
                        phaseInOnError = snap?.phase;
                    });
                },
            },
        );
        try {
            await vi.waitFor(() => expect(fetches).toHaveLength(1));
            fetches[0]!.resolve([bar(0), bar(1)]);
            await vi.waitFor(() => expect(models).toHaveLength(1));
            await vi.waitFor(() => expect(phaseInOnModel).toBe('idle'));
            expect((await session.getContext!())?.phase).toBe('idle');

            // Start run 2 and check computing -> error -> idle.
            session.notifyBars();
            await vi.waitFor(() => expect(fetches).toHaveLength(2));
            expect((await session.getContext!())?.phase).toBe('computing');

            fetches[1]!.reject(new DataUnavailableError());
            await vi.waitFor(() => expect(errors).toHaveLength(1));
            await vi.waitFor(() => expect(phaseInOnError).toBe('idle'));
            expect((await session.getContext!())?.phase).toBe('idle');
        } finally {
            session.stop();
        }

        // Separate session: computing -> stop() -> idle immediately.
        const fetches2: Array<Deferred<OHLCV[]>> = [];
        const models2: IndicatorModel[] = [];
        const s2 = engine.execute(
            {
                prepared,
                market: { symbol: 'CHART', timeframe: '60' },
                bars,
                getBars: () => bars,
                inputs: {},
                mode: 'static',
                fetchSeries: () => {
                    const d = deferred<OHLCV[]>();
                    fetches2.push(d);
                    return d.promise;
                },
            },
            { onModel: (m) => models2.push(m) },
        );
        await vi.waitFor(() => expect(fetches2).toHaveLength(1));
        fetches2[0]!.resolve([bar(0), bar(1)]);
        await vi.waitFor(() => expect(models2).toHaveLength(1));

        s2.notifyBars();
        await vi.waitFor(() => expect(fetches2).toHaveLength(2));
        expect((await s2.getContext!())?.phase).toBe('computing');
        s2.stop();
        expect((await s2.getContext!())?.phase).toBe('idle');
        fetches2[1]!.resolve([bar(0), bar(1)]);
    });

    it('PineWorkerEngine balances pendingRuns on superseded static runs so queued notifyBars flushes', async () => {
        const prepared = await workerEngine.prepare(SOURCE, 'conc-worker-pending');
        const inputKey = prepared.inputs[0]!.key;
        const bars = [bar(0), bar(1)];
        const fetches: Array<Deferred<OHLCV[]>> = [];
        const models: IndicatorModel[] = [];
        const errors: Error[] = [];
        let dones = 0;

        const session = workerEngine.execute(
            {
                prepared,
                market: { symbol: 'CHART', timeframe: '60' },
                bars,
                getBars: () => bars,
                inputs: { [inputKey]: 1 },
                mode: 'static',
                fetchSeries: () => {
                    const d = deferred<OHLCV[]>();
                    fetches.push(d);
                    return d.promise;
                },
            },
            {
                onModel: (m) => models.push(m),
                onDone: () => {
                    dones += 1;
                },
                onError: (e) => errors.push(e),
            },
        );
        try {
            await vi.waitFor(() => expect(fetches).toHaveLength(1));

            // Supersede run 1 with update (pendingRuns: 1 -> 2) and queue dirtyBars while busy.
            session.update({ [inputKey]: 2 });
            bars.push(bar(2));
            session.notifyBars();

            // Run 1 finishes late -> cancelled done decrements pendingRuns (2 -> 1), no model/onDone.
            fetches[0]!.resolve([bar(0), bar(1)]);

            // Run 2 (update) executes -> emits model + done -> decrements pendingRuns (1 -> 0) -> flushes dirtyBars!
            await vi.waitFor(() => expect(fetches).toHaveLength(2));
            fetches[1]!.resolve([bar(0), bar(1)]);
            await vi.waitFor(() => expect(models).toHaveLength(1));
            expect(seriesValues(models[0]!, 'v')).toEqual([2, 2]);
            expect(dones).toBe(1);

            // Run 3 (flushed notifyBars) must now run and see all 3 bars.
            await vi.waitFor(() => expect(fetches).toHaveLength(3));
            fetches[2]!.resolve([...bars]);
            await vi.waitFor(() => expect(models).toHaveLength(2));
            await vi.waitFor(() => expect(dones).toBe(2));

            expect(errors).toEqual([]);
            expect(seriesValues(models[1]!, 'c')).toHaveLength(3);
            expect(seriesValues(models[1]!, 'v')).toEqual([2, 2, 2]);
        } finally {
            session.stop();
        }
    });
});
