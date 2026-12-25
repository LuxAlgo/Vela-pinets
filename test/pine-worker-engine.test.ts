import { describe, it, expect, vi } from 'vitest';
import { PineWorkerEngine } from '../src/pinets-worker/PineWorkerEngine';
import type { MainToWorker, WorkerToMain, WorkerLike } from '../src/pinets-worker/protocol';
import type { PreparedScript, ExecutionRequest, ExecutionHandlers } from '@luxalgo/vela/plugin';
import type { IndicatorModel } from '@luxalgo/vela/plugin';
import type { OHLCV } from '@luxalgo/vela/plugin';
import type { MarketTimeSource } from '../src/index';

const flush = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

/** A fake Worker: records what the proxy posts, and lets the test drive replies. */
class FakeWorker implements WorkerLike {
    posted: MainToWorker[] = [];
    private listener: ((e: { data: unknown }) => void) | null = null;
    postMessage(msg: unknown): void {
        this.posted.push(msg as MainToWorker);
    }
    addEventListener(_t: 'message', cb: (e: { data: unknown }) => void): void {
        this.listener = cb;
    }
    terminate(): void {}
    /** Simulate the worker posting a message back to the main thread. */
    reply(msg: WorkerToMain): void {
        this.listener?.({ data: msg });
    }
    last<K extends MainToWorker['kind']>(kind: K): Extract<MainToWorker, { kind: K }> | undefined {
        for (let i = this.posted.length - 1; i >= 0; i -= 1) {
            const m = this.posted[i];
            if (m && m.kind === kind) return m as Extract<MainToWorker, { kind: K }>;
        }
        return undefined;
    }
}

const PREPARED: PreparedScript = {
    language: 'pine',
    inputs: [],
    meta: { title: 'EMA', overlay: true },
    reactsToViewport: false,
    token: { source: '//src', instanceId: 'ind-1' },
};

const bar = (t: number): OHLCV => ({ time: t, open: 1, high: 2, low: 0, close: 1, volume: 1 });

const MODEL: IndicatorModel = {
    id: 'ind-1',
    title: 'EMA',
    overlay: true,
    paneHint: 'price',
    series: [],
    fills: [],
    backgrounds: [],
    priceLines: [],
    inputs: [],
    inputValues: {},
};

function makeReq(extra: Partial<ExecutionRequest> = {}): ExecutionRequest {
    return { prepared: PREPARED, market: { symbol: 'BTCUSDT', timeframe: '60' }, bars: [bar(1), bar(2)], inputs: {}, mode: 'static', ...extra };
}

describe('PineWorkerEngine (proxy)', () => {
    it('prepare round-trips to the worker', async () => {
        const fake = new FakeWorker();
        const engine = new PineWorkerEngine({ createWorker: () => fake });
        const p = engine.prepare('//src', 'ind-1');

        const sent = fake.last('prepare');
        expect(sent).toMatchObject({ kind: 'prepare', source: '//src', instanceId: 'ind-1' });

        fake.reply({ kind: 'prepared', reqId: sent!.reqId, prepared: PREPARED });
        await expect(p).resolves.toMatchObject({ meta: { title: 'EMA' } });
    });

    it('execute ships bars + routes the worker model to onModel; session methods post', () => {
        const fake = new FakeWorker();
        const engine = new PineWorkerEngine({ createWorker: () => fake });
        const models: IndicatorModel[] = [];
        const handlers: ExecutionHandlers = { onModel: (m) => models.push(m) };
        const session = engine.execute(makeReq(), handlers);

        const exec = fake.last('execute');
        expect(exec!.bars).toHaveLength(2);

        fake.reply({ kind: 'model', sessionId: exec!.sessionId, model: MODEL });
        expect(models).toHaveLength(1);
        expect(models[0]!.id).toBe('ind-1');

        session.update({ Length: 50 });
        expect(fake.last('update')).toMatchObject({ inputs: { Length: 50 } });
        session.setVisibleRange({ left: 1, right: 2 });
        expect(fake.last('setVisibleRange')).toMatchObject({ range: { left: 1, right: 2 } });
        // Three runs (execute/update/setVisibleRange) are in flight — ack them so a bar tick
        // posts straight through instead of coalescing behind them.
        fake.reply({ kind: 'done', sessionId: exec!.sessionId });
        fake.reply({ kind: 'done', sessionId: exec!.sessionId });
        fake.reply({ kind: 'done', sessionId: exec!.sessionId });
        session.notifyBars();
        expect(fake.last('notifyBars')!.bars).toHaveLength(2);
        session.stop();
        expect(fake.last('stop')).toBeDefined();
    });

    it('ships declaration props: defaultProps on prepare, props on execute/update', () => {
        const fake = new FakeWorker();
        const engine = new PineWorkerEngine({ createWorker: () => fake, defaultProps: { initial_capital: 50000 } });

        void engine.prepare('//src', 'ind-1');
        expect(fake.last('prepare')).toMatchObject({ defaultProps: { initial_capital: 50000 } });

        // The visibility option rides the prepare message too.
        const gated = new FakeWorker();
        void new PineWorkerEngine({ createWorker: () => gated, props: 'strategy' }).prepare('//src', 'ind-2');
        expect(gated.last('prepare')).toMatchObject({ propsVisibility: 'strategy' });

        const session = engine.execute(makeReq({ props: { initial_capital: 25000, pyramiding: 1 } }), { onModel: () => {} });
        expect(fake.last('execute')!.props).toEqual({ initial_capital: 25000, pyramiding: 1 });

        session.update({ Length: 50 }, { pyramiding: 3 });
        expect(fake.last('update')).toMatchObject({ inputs: { Length: 50 }, props: { pyramiding: 3 } });

        // An inputs-only update carries no props key at all (merge stays worker-side).
        session.update({ Length: 60 });
        expect('props' in fake.last('update')!).toBe(false);
    });

    it('coalesces notifyBars bursts: dirty while a run is in flight, ONE re-run when it lands', () => {
        const fake = new FakeWorker();
        const engine = new PineWorkerEngine({ createWorker: () => fake });
        const session = engine.execute(makeReq(), { onModel: () => {} });
        const sid = fake.last('execute')!.sessionId;
        const notifies = (): number => fake.posted.filter((m) => m.kind === 'notifyBars').length;

        // The initial execute run is still in flight → a tick burst (e.g. a gap heal) coalesces.
        session.notifyBars();
        session.notifyBars();
        session.notifyBars();
        expect(notifies()).toBe(0);

        // The run lands → exactly one coalesced notifyBars posts (a fresh snapshot).
        fake.reply({ kind: 'done', sessionId: sid });
        expect(notifies()).toBe(1);

        // That flushed run completes with nothing dirty → no further posts.
        fake.reply({ kind: 'done', sessionId: sid });
        expect(notifies()).toBe(1);

        // Idle session → a tick posts immediately.
        session.notifyBars();
        expect(notifies()).toBe(2);

        // An 'error' also acks a run: a tick during it goes dirty, then flushes on the error.
        session.notifyBars();
        expect(notifies()).toBe(2);
        fake.reply({ kind: 'error', sessionId: sid, message: 'boom' });
        expect(notifies()).toBe(3);
    });

    it('backfill notifications never reach the worker; complete ships a fresh snapshot', () => {
        const fake = new FakeWorker();
        const engine = new PineWorkerEngine({ createWorker: () => fake });
        const bars = [bar(1), bar(2)];
        const session = engine.execute(makeReq({ bars, getBars: () => bars, historyState: 'backfill' }), { onModel: () => {} });
        const sid = fake.last('execute')!.sessionId;

        // The execute message carries the history state (the worker defers the first run).
        expect(fake.last('execute')!.historyState).toBe('backfill');
        fake.reply({ kind: 'done', sessionId: sid }); // the worker acks the held run

        // Chunk prepends: nothing posts — not even a dirty flag for later.
        session.notifyBars('backfill');
        session.notifyBars('backfill');
        expect(fake.posted.filter((m) => m.kind === 'notifyBars')).toHaveLength(0);

        // Backfill finished: one notifyBars with the current full snapshot.
        bars.push(bar(3));
        session.notifyBars('complete');
        const complete = fake.last('notifyBars')!;
        expect(complete.bars).toHaveLength(3);
        expect(fake.posted.filter((m) => m.kind === 'notifyBars')).toHaveLength(1);
    });

    it("a 'complete' arriving while a run is in flight is not lost to coalescing", () => {
        const fake = new FakeWorker();
        const engine = new PineWorkerEngine({ createWorker: () => fake });
        const session = engine.execute(makeReq({ historyState: 'backfill' }), { onModel: () => {} });
        const sid = fake.last('execute')!.sessionId;

        // The held execute run has NOT been acked yet → 'complete' coalesces to dirty…
        session.notifyBars('complete');
        expect(fake.posted.filter((m) => m.kind === 'notifyBars')).toHaveLength(0);
        // …and flushes as a real run the moment the ack lands.
        fake.reply({ kind: 'done', sessionId: sid });
        expect(fake.posted.filter((m) => m.kind === 'notifyBars')).toHaveLength(1);
    });

    it('live sessions stream: ticks post 1-bar tails, never full snapshots or run bookkeeping', () => {
        const fake = new FakeWorker();
        const engine = new PineWorkerEngine({ createWorker: () => fake });
        const bars = [bar(1), bar(2), bar(3)];
        const session = engine.execute(makeReq({ bars, getBars: () => bars, mode: 'live' }), { onModel: () => {} });
        const exec = fake.last('execute')!;
        expect(exec.mode).toBe('live');
        expect(exec.bars).toHaveLength(3);

        // A tick: the forming bar changed — only IT crosses (time >= lastSentTime).
        bars[2] = { ...bars[2]!, close: 42 };
        session.notifyBars();
        const tick = fake.last('bars')!;
        expect(tick.restart).toBeUndefined();
        expect(tick.bars).toHaveLength(1);
        expect(tick.bars[0]!.close).toBe(42);

        // A new bar: forming + new travel together.
        bars.push(bar(4));
        session.notifyBars();
        expect(fake.last('bars')!.bars).toHaveLength(2);

        // The live session never acked anything, yet every message went straight out —
        // no pendingRuns coalescing ever held a live post back.
        expect(fake.posted.filter((m) => m.kind === 'notifyBars')).toHaveLength(0);
        expect(fake.posted.filter((m) => m.kind === 'done' as never)).toHaveLength(0);

        session.update({ Length: 9 });
        expect(fake.last('update')).toMatchObject({ inputs: { Length: 9 } });
        session.notifyBars(); // still flows after an un-acked update
        bars[3] = { ...bars[3]!, close: 7 };
        session.notifyBars();
        expect(fake.last('bars')!.bars[fake.last('bars')!.bars.length - 1]!.close).toBe(7);
        session.stop();
        expect(fake.last('stop')).toBeDefined();
    });

    it('a live session under backfill stays silent until complete restarts the stream over the full depth', () => {
        const fake = new FakeWorker();
        const engine = new PineWorkerEngine({ createWorker: () => fake });
        const bars = [bar(10), bar(11)];
        const session = engine.execute(makeReq({ bars, getBars: () => bars, mode: 'live', historyState: 'backfill' }), { onModel: () => {} });
        expect(fake.last('execute')!.historyState).toBe('backfill');

        session.notifyBars('backfill'); // chunks land — nothing crosses
        session.notifyBars('backfill');
        expect(fake.posted.filter((m) => m.kind === 'bars')).toHaveLength(0);

        bars.unshift(bar(1), bar(2)); // history deepened
        session.notifyBars('complete');
        const restart = fake.last('bars')!;
        expect(restart.restart).toBe(true);
        expect(restart.bars).toHaveLength(4); // the FULL snapshot

        // lastSentTime was reset by the restart: the next tick ships only the forming bar.
        bars[3] = { ...bars[3]!, close: 5 };
        session.notifyBars();
        expect(fake.last('bars')!.bars).toHaveLength(1);
    });

    it("a live stream 'error' routes to onError without corrupting the static run bookkeeping", () => {
        const fake = new FakeWorker();
        const engine = new PineWorkerEngine({ createWorker: () => fake });
        const bars = [bar(1), bar(2)];
        const errs: Error[] = [];
        const session = engine.execute(makeReq({ bars, getBars: () => bars, mode: 'live' }), { onModel: () => {}, onError: (e) => errs.push(e) });
        const sid = fake.last('execute')!.sessionId;

        fake.reply({ kind: 'error', sessionId: sid, message: 'stream boom' });
        expect(errs[0]?.message).toBe('stream boom');

        // Still fully live afterward: a tick posts immediately.
        bars[1] = { ...bars[1]!, close: 11 };
        session.notifyBars();
        expect(fake.last('bars')!.bars).toHaveLength(1);
    });

    it('serves a worker fetchSeries request via the requesting session gateway', async () => {
        const fake = new FakeWorker();
        const engine = new PineWorkerEngine({ createWorker: () => fake });
        const secBars = [bar(10), bar(11)];
        const first = vi.fn<NonNullable<ExecutionRequest['fetchSeries']>>(async () => []);
        const second = vi.fn<NonNullable<ExecutionRequest['fetchSeries']>>(async () => secBars);
        engine.execute(makeReq({ fetchSeries: first }), { onModel: () => {} });
        engine.execute(makeReq({ fetchSeries: second }), { onModel: () => {} });

        const range = { limit: 100, session: 'extended' };
        fake.reply({ kind: 'fetchSeries', reqId: 7, sessionId: fake.last('execute')!.sessionId, symbol: 'ETHUSDT', timeframe: '240', range });
        await flush();

        expect(first).not.toHaveBeenCalled();
        expect(second).toHaveBeenCalledWith('ETHUSDT', '240', range);
        expect(fake.last('fetchSeriesResult')).toMatchObject({ reqId: 7, bars: secBars });
    });

    it.each(['cancel', 'stop', 'terminate'])('aborts market-time requests on %s and drops late responses', async (action) => {
        const fake = new FakeWorker();
        let finish: (() => void) | undefined;
        const marketTime = vi.fn<MarketTimeSource>(() => new Promise((resolve) => {
            finish = () => resolve(undefined);
        }));
        const engine = new PineWorkerEngine({ createWorker: () => fake, marketTime });
        const session = engine.execute(makeReq(), { onModel: () => {} });
        const { sessionId } = fake.last('execute')!;
        expect(fake.last('execute')?.marketTime).toBe(true);
        const request = { tickerId: 'BTCUSDT', timeframe: '60', session: 'extended', from: 1, to: 3 };
        fake.reply({ kind: 'fetchMarketTime', reqId: 4, sessionId, request });
        expect(marketTime).toHaveBeenCalledWith({ ...request, signal: expect.any(AbortSignal) });

        if (action === 'cancel') fake.reply({ kind: 'cancelMarketTime', reqId: 4, sessionId });
        else if (action === 'stop') session.stop();
        else engine.terminate();

        expect(marketTime.mock.calls[0]?.[0].signal?.aborted).toBe(true);
        finish?.();
        await flush();
        expect(fake.last('fetchMarketTimeResult')).toBeUndefined();
    });

    it('done({ cancelled: true }) balances pendingRuns and flushes dirtyBars without firing onDone', () => {
        const fake = new FakeWorker();
        const engine = new PineWorkerEngine({ createWorker: () => fake });
        const onDone = vi.fn();
        const session = engine.execute(makeReq(), { onModel: () => {}, onDone });
        const sid = fake.last('execute')!.sessionId;

        session.update({ Length: 20 }); // pendingRuns = 2
        session.notifyBars(); // coalesced into dirtyBars = true
        expect(fake.posted.filter((m) => m.kind === 'notifyBars')).toHaveLength(0);

        // Superseded initial run reports cancelled done: decrements pendingRuns (2 -> 1), does NOT fire onDone.
        fake.reply({ kind: 'done', sessionId: sid, cancelled: true });
        expect(onDone).not.toHaveBeenCalled();
        expect(fake.posted.filter((m) => m.kind === 'notifyBars')).toHaveLength(0);

        // Second run finishes normally: fires onDone once, pendingRuns (1 -> 0), flushes dirtyBars.
        fake.reply({ kind: 'done', sessionId: sid });
        expect(onDone).toHaveBeenCalledTimes(1);
        expect(fake.posted.filter((m) => m.kind === 'notifyBars')).toHaveLength(1);
    });

    it('replies empty to a stray fetchMarketTime without hanging', async () => {
        const fake = new FakeWorker();
        const engine = new PineWorkerEngine({ createWorker: () => fake });
        const session = engine.execute(makeReq(), { onModel: () => {} });
        const { sessionId } = fake.last('execute')!;
        expect('marketTime' in fake.last('execute')!).toBe(false);

        const request = { tickerId: 'BTCUSDT', timeframe: '60', from: 1, to: 3 };
        fake.reply({ kind: 'fetchMarketTime', reqId: 11, sessionId, request });
        await flush();
        expect(fake.last('fetchMarketTimeResult')).toEqual({ kind: 'fetchMarketTimeResult', reqId: 11 });

        // Also for an unknown/stopped session when a marketTime source IS configured.
        const fakeWithSource = new FakeWorker();
        const engineWithSource = new PineWorkerEngine({ createWorker: () => fakeWithSource, marketTime: async () => undefined });
        const s2 = engineWithSource.execute(makeReq(), { onModel: () => {} });
        const sid2 = fakeWithSource.last('execute')!.sessionId;
        s2.stop();
        fakeWithSource.reply({ kind: 'fetchMarketTime', reqId: 12, sessionId: sid2, request });
        await flush();
        expect(fakeWithSource.last('fetchMarketTimeResult')).toEqual({ kind: 'fetchMarketTimeResult', reqId: 12 });
        session.stop();
    });

    it('terminate cleans up sessions, footprints, prepares, and contextWaits; stop or late replies do not respawn a worker', async () => {
        const workers: FakeWorker[] = [];
        const createWorker = vi.fn(() => {
            const w = new FakeWorker();
            workers.push(w);
            return w;
        });
        const unsubscribe = vi.fn();
        const footprints = Object.assign(
            async () => new Promise<Array<{ openTime: number; levels: [] }>>(() => {}),
            { onChange: () => unsubscribe },
        );
        let finishFetch: ((bars: OHLCV[]) => void) | undefined;
        let finishMarketTime: (() => void) | undefined;
        const marketTime = vi.fn<MarketTimeSource>(() => new Promise((resolve) => {
            finishMarketTime = () => resolve(undefined);
        }));
        const engine = new PineWorkerEngine({ createWorker, footprints, marketTime });

        const preparePromise = engine.prepare('//src', 'ind-1');
        const session = engine.execute(
            makeReq({ fetchSeries: () => new Promise<OHLCV[]>((resolve) => { finishFetch = resolve; }) }),
            { onModel: () => {} },
        );
        const firstWorker = workers[0]!;
        const sid = firstWorker.last('execute')!.sessionId;
        const ctxPromise = session.getContext!();

        // Trigger in-flight fetchFootprints (subscribes onChange), fetchSeries, and fetchMarketTime.
        firstWorker.reply({ kind: 'fetchFootprints', reqId: 1, sessionId: sid, symbol: 'BTCUSDT', timeframe: '60', range: {} });
        firstWorker.reply({ kind: 'fetchSeries', reqId: 2, sessionId: sid, symbol: 'ETHUSDT', timeframe: '60', range: {} });
        firstWorker.reply({ kind: 'fetchMarketTime', reqId: 3, sessionId: sid, request: { tickerId: 'BTCUSDT', timeframe: '60', from: 1, to: 2 } });

        engine.terminate();

        await expect(preparePromise).rejects.toThrow('PineWorkerEngine terminated');
        await expect(ctxPromise).resolves.toBeNull();
        expect(unsubscribe).toHaveBeenCalledTimes(1);
        expect(marketTime.mock.calls[0]?.[0].signal?.aborted).toBe(true);

        // stop() and late async replies must NOT spawn a new worker.
        const postedBefore = firstWorker.posted.length;
        session.stop();
        finishFetch?.([bar(9)]);
        finishMarketTime?.();
        await flush();
        expect(createWorker).toHaveBeenCalledTimes(1);
        expect(firstWorker.posted).toHaveLength(postedBefore);
    });

    it('flags a footprint source on execute and serves the worker fetchFootprints round-trip from it', async () => {
        const fake = new FakeWorker();
        const footprintBars = [{ openTime: 2, levels: [{ price: 100, buyVolume: 3, sellVolume: 1 }] }];
        let asked: { symbol: string; timeframe: string; range: unknown } | null = null;
        const engine = new PineWorkerEngine({
            createWorker: () => fake,
            footprints: async (symbol, timeframe, range) => ((asked = { symbol, timeframe, range }), footprintBars),
        });
        engine.execute(makeReq(), { onModel: () => {} });
        expect(fake.last('execute')).toMatchObject({ footprints: true });

        fake.reply({ kind: 'fetchFootprints', reqId: 9, sessionId: fake.last('execute')!.sessionId, symbol: 'BTCUSDT', timeframe: '60', range: { from: 1, limit: 2 } });
        await flush();
        expect(asked).toEqual({ symbol: 'BTCUSDT', timeframe: '60', range: { from: 1, limit: 2 } });
        expect(fake.last('fetchFootprintsResult')).toMatchObject({ reqId: 9, bars: footprintBars });
    });

    it('without a footprint source: execute carries no flag, and a stray request answers empty', async () => {
        const fake = new FakeWorker();
        const engine = new PineWorkerEngine({ createWorker: () => fake });
        engine.execute(makeReq(), { onModel: () => {} });
        expect('footprints' in fake.last('execute')!).toBe(false);

        fake.reply({ kind: 'fetchFootprints', reqId: 3, sessionId: fake.last('execute')!.sessionId, symbol: 'BTCUSDT', timeframe: '60', range: {} });
        await flush();
        expect(fake.last('fetchFootprintsResult')).toMatchObject({ reqId: 3, bars: [] });
    });

    it('relays a footprint source failure as an error result', async () => {
        const fake = new FakeWorker();
        const engine = new PineWorkerEngine({
            createWorker: () => fake,
            footprints: async () => {
                throw new Error('order flow unavailable');
            },
        });
        engine.execute(makeReq(), { onModel: () => {} });
        fake.reply({ kind: 'fetchFootprints', reqId: 4, sessionId: fake.last('execute')!.sessionId, symbol: 'BTCUSDT', timeframe: '60', range: {} });
        await flush();
        expect(fake.last('fetchFootprintsResult')).toMatchObject({ reqId: 4, error: 'order flow unavailable' });
    });

    it('refines reactsToViewport in place and routes errors', () => {
        const fake = new FakeWorker();
        const engine = new PineWorkerEngine({ createWorker: () => fake });
        const req = makeReq();
        const errs: Error[] = [];
        engine.execute(req, { onModel: () => {}, onError: (e) => errs.push(e) });
        const sid = fake.last('execute')!.sessionId;

        fake.reply({ kind: 'reactsToViewport', sessionId: sid, value: true });
        expect(req.prepared.reactsToViewport).toBe(true);

        fake.reply({ kind: 'error', sessionId: sid, message: 'boom' });
        expect(errs[0]?.message).toBe('boom');
    });
});
