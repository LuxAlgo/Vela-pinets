import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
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
plot(time_tradingday)
`;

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

describe.each(['in-process', 'worker'] as const)('%s market time', (kind) => {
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
});
