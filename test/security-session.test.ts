import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ExecutionMarket, FetchSeries, IndicatorModel, LineLikeSeries, OHLCV } from '@luxalgo/vela/plugin';
import { PineEngine } from '../src/pinets/PineEngine';
import { PineWorkerEngine } from '../src/pinets-worker/PineWorkerEngine';
import { makeLiveProvider } from '../src/pinets/runtime';
import { loadLoopbackWorker } from './fixtures/loopbackWorker';

const market: ExecutionMarket = {
    symbol: 'CME_MINI:ES1!',
    timeframe: '5',
    session: 'extended',
    symbolInfo: { ticker: 'ES1!', tickerid: 'CME_MINI:ES1!', timezone: 'America/Chicago', session: '0830-1515', session_extended: '1700-1600' },
};
const bar = (time: number, close: number): OHLCV => ({ time, open: close, high: close, low: close, close, volume: 1 });
const bars = [bar(Date.UTC(2026, 0, 12, 8), 105), bar(Date.UTC(2026, 0, 12, 15), 110)]; // 02:00 and 09:00 Chicago
const minutes = bars.flatMap((b) => Array.from({ length: 5 }, (_, i) => bar(b.time + i * 60_000, b.close - 4 + i)));
const fetchSeries: FetchSeries = async (_sym, _tf, range) => range.session === 'extended' ? minutes : minutes.slice(5);

const source = `//@version=6
indicator("Session probe")
mins = request.security_lower_tf(syminfo.tickerid, "1", close)
plot(array.size(mins), "Count")
plot(request.security(syminfo.tickerid, "1", close), "Last")`;

let loopback: Awaited<ReturnType<typeof loadLoopbackWorker>>;
beforeAll(async () => { loopback = await loadLoopbackWorker(); });
afterAll(() => loopback.restore());

describe.each([
    ['in-process', new PineEngine()],
    ['worker', new PineWorkerEngine({ createWorker: () => loopback.worker })],
] as const)('same-symbol requests %s', (_name, engine) => {
    it.each(['static', 'live'] as const)('returns all five minutes overnight and during regular hours (%s)', async (mode) => {
        const prepared = await engine.prepare(source, mode);
        const models: IndicatorModel[] = [];
        const errors: Error[] = [];
        const session = engine.execute({ prepared, market, bars, mode, fetchSeries }, {
            onModel: (model) => models.push(model),
            onError: (error) => errors.push(error),
        });
        try {
            await vi.waitFor(() => expect(models.length + errors.length).toBeGreaterThan(0));
            if (errors[0]) throw errors[0];
            const values = (title: string) => (models[0]!.series.find((s) => s.title === title) as LineLikeSeries).points.map((p) => p.value);
            expect(values('Count')).toEqual([5, 5]);
            expect(values('Last')).toEqual([105, 110]);
        } finally {
            session.stop();
        }
    });
});

describe('secondary series routing', () => {
    it.each(['regular', 'extended', 'all', undefined])('keeps the chart session (%s) and the requested chart type', async (session) => {
        const fetch = vi.fn<FetchSeries>(async () => []);
        const provider = makeLiveProvider(() => bars, () => ({ ...market, session, symbolInfo: undefined }), fetch);
        await provider.getMarketData('ES1!;heikinashi', '60', 10, 100, 200);
        expect(fetch).toHaveBeenCalledWith('ES1!;heikinashi', '60', { from: 100, to: 200, limit: 10, ...(session ? { session } : {}) });
    });

    it('recognizes the bare chart ticker without applying its session to another ticker or venue', async () => {
        const fetch = vi.fn<FetchSeries>(async () => []);
        const provider = makeLiveProvider(() => bars, () => market, fetch);
        for (const sym of [market.symbol, 'es1!', 'NQ1!', 'OTHER:ES1!']) await provider.getMarketData(sym, '1');
        expect(fetch.mock.calls.map(([, , range]) => range.session)).toEqual(['extended', 'extended', undefined, undefined]);
        expect(await provider.getSymbolInfo('ES1!')).toMatchObject({ timezone: 'America/Chicago' });
    });

    it('uses the resolved ticker and session close when the chart names a futures root', async () => {
        const time = Date.UTC(2026, 0, 12, 21); // 15:00 Chicago
        const fetch = vi.fn<FetchSeries>(async () => [bar(time, 100)]);
        const provider = makeLiveProvider(() => bars, () => ({ ...market, symbol: 'CME:ES', session: 'regular' }), fetch);
        const hourly = await provider.getMarketData('ES1!', '60');
        expect(fetch.mock.calls[0]![2].session).toBe('regular');
        expect(hourly[0]).toMatchObject({ closeTime: time + 15 * 60_000 });
    });
});
