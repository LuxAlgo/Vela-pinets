import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PineTS } from 'pinets';
import type { ExecutionRequest, IndicatorModel, OHLCV, ScriptingEngine } from '@luxalgo/vela/plugin';
import { PineEngine, PineWorkerEngine } from '../src/index';
import type { MarketTimeRequest, MarketTimeSnapshot, MarketTimeSource } from '../src/index';
import { loadLoopbackWorker } from './fixtures/loopbackWorker';

const HOUR = 3_600_000;
const DAY = Date.UTC(2024, 0, 2);
const OPEN = DAY + 2 * HOUR;
const END = OPEN + 2 * HOUR;
const BARS: OHLCV[] = [OPEN, OPEN + HOUR].map((time) => ({ time, open: 2, high: 3, low: 1, close: 2, volume: 10 }));
const SCRIPT = `//@version=6
indicator("Market time")
plot(time, "raw")
plot(time_tradingday, "chart")
plot(time("D"), "periodOpen")
plot(time_close("D"), "periodClose")
plot(request.security("EX:PRIMARY", "120", time_tradingday, lookahead = barmerge.lookahead_on), "inherited")
plot(request.security(ticker.modify(syminfo.tickerid, session.regular), "60", time_tradingday), "explicit")
plot(request.security("EX:OTHER", "60", time_tradingday), "other")
`;
const SIMPLE_SCRIPT = `//@version=6
indicator("Trading day")
plot(time_tradingday, "td")
`;
const INPUT_SCRIPT = `//@version=6
indicator("Trading day with input")
v = input.int(1, "v")
plot(time_tradingday, "td")
plot(v, "v")
`;

// End-to-end through the real engines — meaningful only when the installed PineTS
// supports the 7th options argument with `marketTime`. On older PineTS builds (e.g.
// npm 0.13.2) the proxy/concurrency tests cover the plumbing and this suite self-skips.
const pinetsHasMarketTime = await (async (): Promise<boolean> => {
    let called = false;
    try {
        const Ctor = PineTS as unknown as new (
            source: unknown,
            tickerId?: string,
            timeframe?: string,
            limit?: number,
            sDate?: number,
            eDate?: number,
            options?: { marketTime?: MarketTimeSource },
        ) => PineTS;
        const pine = new Ctor(
            [{ openTime: OPEN, open: 1, high: 1, low: 1, close: 1, volume: 1 }],
            'EX:PRIMARY',
            '60',
            1,
            undefined,
            undefined,
            {
                marketTime: async () => {
                    called = true;
                    return undefined;
                },
            },
        );
        await pine.run(SIMPLE_SCRIPT);
    } catch {
        return false;
    }
    return called;
})();

const requestOf = async (engine: ScriptingEngine, source: string): Promise<ExecutionRequest> => ({
    prepared: await engine.prepare(source, 'market-time'),
    market: { symbol: 'EX:PRIMARY', timeframe: '60', session: 'extended' },
    bars: BARS,
    mode: 'static',
});

function values(model: IndicatorModel, title: string): Array<number | null> {
    const series = model.series.find((s) => s.title === title);
    return series && 'points' in series ? series.points.map((p) => p.value) : [];
}

describe.skipIf(!pinetsHasMarketTime).each(['in-process', 'worker'] as const)('%s market time', (kind) => {
    let engine: ScriptingEngine;
    let source: MarketTimeSource;
    let cleanup: (() => void) | undefined;

    beforeAll(async () => {
        const marketTime: MarketTimeSource = (request) => source(request);
        if (kind === 'worker') {
            const loopback = await loadLoopbackWorker();
            const proxy = new PineWorkerEngine({ createWorker: () => loopback.worker, marketTime });
            engine = proxy;
            cleanup = () => {
                proxy.terminate();
                loopback.restore();
            };
        } else {
            engine = new PineEngine({ marketTime });
        }
    });
    afterAll(() => cleanup?.());

    it.each(['static', 'live'] as const)('serves calendar windows for each executing dataset in %s mode', async (mode) => {
        const seen: MarketTimeRequest[] = [];
        const coverage = [{ from: OPEN, to: END }];
        source = async (request) => {
            seen.push(request);
            const tradingDay = request.tickerId === 'EX:OTHER' ? DAY + 3 * 24 * HOUR
                : request.session === 'regular' ? DAY + 2 * 24 * HOUR
                : request.timeframe === '120' ? DAY + 24 * HOUR : DAY;
            return {
                tradingDays: { coverage, windows: [{ from: OPEN, to: END, tradingDay }] },
                periods: { '1D': { coverage, windows: [{ from: OPEN, to: END, openTime: OPEN - HOUR, closeTime: END + HOUR }] } },
            };
        };
        const req = await requestOf(engine, SCRIPT);
        req.mode = mode;
        const fetchSeries = vi.fn<NonNullable<ExecutionRequest['fetchSeries']>>(async (_ticker, timeframe) =>
            timeframe === '120' ? [{ ...BARS[0]!, closeTime: END }] : BARS,
        );
        req.fetchSeries = fetchSeries;
        const models: IndicatorModel[] = [];
        const errors: Error[] = [];
        const session = engine.execute(req, { onModel: (model) => models.push(model), onError: (err) => errors.push(err) });
        try {
            await vi.waitFor(() => expect(models.length + errors.length).toBeGreaterThan(0));
            expect(errors).toEqual([]);
            const model = models[0]!;
            expect(values(model, 'raw')).toEqual([OPEN, OPEN + HOUR]);
            expect(values(model, 'chart')).toEqual([DAY, DAY]);
            expect(values(model, 'periodOpen')).toEqual([OPEN - HOUR, OPEN - HOUR]);
            expect(values(model, 'periodClose')).toEqual([END + HOUR, END + HOUR]);
            expect(values(model, 'inherited')).toEqual([DAY + 24 * HOUR, DAY + 24 * HOUR]);
            expect(values(model, 'explicit')).toEqual([DAY + 2 * 24 * HOUR, DAY + 2 * 24 * HOUR]);
            expect(values(model, 'other')).toEqual([DAY + 3 * 24 * HOUR, DAY + 3 * 24 * HOUR]);
            expect(seen.map(({ tickerId, timeframe, session }) => [tickerId, timeframe, session])).toEqual([
                ['EX:PRIMARY', '60', 'extended'],
                ['EX:PRIMARY', '120', 'extended'],
                ['EX:PRIMARY', '60', 'regular'],
                ['EX:OTHER', '60', undefined],
            ]);
            expect(seen[0]).toMatchObject({ from: OPEN, to: OPEN + HOUR + 1, signal: expect.any(AbortSignal) });
            expect(fetchSeries.mock.calls.map(([tickerId, timeframe, { session }]) => [tickerId, timeframe, session])).toEqual([
                ['EX:PRIMARY', '120', 'extended'],
                ['EX:PRIMARY', '60', 'regular'],
                ['EX:OTHER', '60', undefined],
            ]);
        } finally {
            session.stop();
        }
    });

    it.each(['static', 'live'] as const)('aborts an outstanding %s request on stop', async (mode) => {
        let received: MarketTimeRequest | undefined;
        let finish: ((snapshot: MarketTimeSnapshot | undefined) => void) | undefined;
        source = (request) => {
            received = request;
            return new Promise((resolve) => { finish = resolve; });
        };
        const req = await requestOf(engine, SIMPLE_SCRIPT);
        req.mode = mode;
        const onModel = vi.fn();
        const onError = vi.fn();
        const session = engine.execute(req, { onModel, onError });
        try {
            await vi.waitFor(() => expect(received?.signal?.aborted).toBe(false));
        } finally {
            session.stop();
        }
        await vi.waitFor(() => expect(received?.signal?.aborted).toBe(true));
        finish?.(undefined);
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(onModel).not.toHaveBeenCalled();
        expect(onError).not.toHaveBeenCalled();
    });

    it('uses a distinct AbortSignal per static re-run across 16 runs without aborting completed runs', async () => {
        const signals: AbortSignal[] = [];
        const coverage = [{ from: OPEN, to: END }];
        source = async (request) => {
            if (request.signal) signals.push(request.signal);
            return { tradingDays: { coverage, windows: [{ from: OPEN, to: END, tradingDay: DAY }] } };
        };
        const req = await requestOf(engine, SIMPLE_SCRIPT);
        const models: IndicatorModel[] = [];
        const errors: Error[] = [];
        const session = engine.execute(req, { onModel: (m) => models.push(m), onError: (e) => errors.push(e) });
        try {
            await vi.waitFor(() => expect(models.length).toBe(1));
            for (let i = 2; i <= 16; i += 1) {
                session.notifyBars();
                await vi.waitFor(() => expect(models.length).toBe(i));
            }
            expect(errors).toEqual([]);
            expect(signals).toHaveLength(16);
            expect(new Set(signals).size).toBe(16);
            expect(signals.every((s) => !s.aborted)).toBe(true);
        } finally {
            session.stop();
        }
    });

    it('aborts in-flight marketTime on update and setVisibleRange without onError, and later notifyBars runs cleanly', async () => {
        const requests: Array<{ req: MarketTimeRequest; resolve: (s: MarketTimeSnapshot | undefined) => void }> = [];
        source = (request) =>
            new Promise((resolve) => {
                requests.push({ req: request, resolve });
            });
        const req = await requestOf(engine, INPUT_SCRIPT);
        const inputKey = req.prepared.inputs[0]!.key;
        const models: IndicatorModel[] = [];
        const errors: Error[] = [];
        const session = engine.execute(req, { onModel: (m) => models.push(m), onError: (e) => errors.push(e) });
        try {
            await vi.waitFor(() => expect(requests).toHaveLength(1));
            expect(requests[0]!.req.signal?.aborted).toBe(false);

            session.update({ [inputKey]: 2 });
            await vi.waitFor(() => expect(requests[0]!.req.signal?.aborted).toBe(true));
            requests[0]!.resolve(undefined);

            await vi.waitFor(() => expect(requests).toHaveLength(2));
            expect(requests[1]!.req.signal?.aborted).toBe(false);

            session.setVisibleRange({ left: OPEN, right: END });
            await vi.waitFor(() => expect(requests[1]!.req.signal?.aborted).toBe(true));
            requests[1]!.resolve(undefined);

            await vi.waitFor(() => expect(requests).toHaveLength(3));
            const coverage = [{ from: OPEN, to: END }];
            requests[2]!.resolve({ tradingDays: { coverage, windows: [{ from: OPEN, to: END, tradingDay: DAY }] } });
            await vi.waitFor(() => expect(models).toHaveLength(1));
            expect(errors).toEqual([]);
            expect(values(models[0]!, 'td')).toEqual([DAY, DAY]);
            expect(values(models[0]!, 'v')).toEqual([2, 2]);

            session.notifyBars();
            await vi.waitFor(() => expect(requests).toHaveLength(4));
            const nextDay = DAY + 24 * HOUR;
            requests[3]!.resolve({ tradingDays: { coverage, windows: [{ from: OPEN, to: END, tradingDay: nextDay }] } });
            await vi.waitFor(() => expect(models).toHaveLength(2));
            expect(errors).toEqual([]);
            expect(values(models[1]!, 'td')).toEqual([nextDay, nextDay]);
        } finally {
            session.stop();
        }
    });
});
