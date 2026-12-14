// `@luxalgo/vela-pinets/klines` as a host uses it: feeding its own bars to PineTS without
// the engines, and without paying for them.
import { describe, it, expect } from 'vitest';
import * as esbuild from 'esbuild';
import { PineTS } from 'pinets';
import type { ExecutionMarket, OHLCV } from '@luxalgo/vela/plugin';
import { chartTickerOf, isChartSeries, seriesEnd, syminfoForSymbol, toKlines } from '../src/klines';

const HOUR = 3_600_000;
const T0 = Date.UTC(2026, 0, 12, 14, 30); // 09:30 in New York
const bars = (close: number): OHLCV[] => Array.from({ length: 7 }, (_, i) => ({ time: T0 + i * HOUR, open: close, high: close + 1, low: close - 1, close: close + i, volume: 10 }));
const NY: ExecutionMarket = {
    symbol: 'ACME',
    timeframe: '60',
    symbolInfo: { ticker: 'ACME', tickerid: 'ACME', type: 'stock', timezone: 'America/New_York', session: '0930-1600', mintick: 0.01 },
};

const SOURCE = `//@version=6
indicator("host data")
plot(time_close, "tc")
plot(request.security("OTHER", "60", close), "other")
plot(syminfo.type == "stock" ? 1 : 0, "stock")`;

const values = (ctx: unknown, title: string): unknown[] => (ctx as { plots: Record<string, { data: Array<{ value: unknown }> }> }).plots[title]!.data.map((p) => p.value);

describe('the klines entry', () => {
    it('bundles alone: no PineTS, no Vela, no worker', async () => {
        const out = await esbuild.build({ entryPoints: ['src/klines.ts'], bundle: true, write: false, format: 'esm', metafile: true, external: ['pinets', '@luxalgo/*', 'inline-worker:*'] });
        expect(Object.keys(out.metafile.inputs).sort()).toEqual(['src/klines.ts', 'src/pinets/klines.ts']);
        expect(Object.values(out.metafile.outputs).flatMap((o) => o.imports)).toEqual([]);
    });

    it('backs a host-written PineTS provider: chart series, secondary series and symbol facts', async () => {
        const provider = {
            getMarketData: async (sym?: string, tf?: string) =>
                isChartSeries(sym, tf, NY) ? toKlines(bars(100), NY.timeframe, NY.symbolInfo) : toKlines(bars(500), tf, syminfoForSymbol(NY, sym)),
            getSymbolInfo: async (sym?: string) => syminfoForSymbol(NY, sym),
        };
        const ctx = await new PineTS(provider as never, chartTickerOf(NY), NY.timeframe, 7).run(SOURCE);
        const closes = values(ctx, 'tc');
        expect(closes[0]).toBe(T0 + HOUR);
        expect(closes[6]).toBe(Date.UTC(2026, 0, 12, 21, 0)); // 15:30 + 1h stops at 16:00
        expect(values(ctx, 'other')[5]).toBe(505); // the last full hour, closed on both series
        expect(values(ctx, 'stock').at(-1)).toBe(1);
    });

    it('leaves a 24/7 market to the default PineTS applies, which seriesEnd agrees with', async () => {
        const klines = toKlines(bars(100), '60', { timezone: 'Etc/UTC', session: '24x7' });
        expect(klines.every((k) => !('closeTime' in k))).toBe(true);
        const provider = { getMarketData: async () => klines, getSymbolInfo: async () => syminfoForSymbol({ symbol: 'BTCUSDT', timeframe: '60' }) };
        const ctx = await new PineTS(provider as never, 'BTCUSDT', '60', 7).run('//@version=6\nindicator("x")\nplot(time_close, "tc")');
        expect(values(ctx, 'tc').at(-1)).toBe(seriesEnd(klines, '60'));
    });

    it('never touches the host bars', () => {
        const own = bars(100);
        const before = structuredClone(own);
        toKlines(own, '60', NY.symbolInfo);
        expect(own).toEqual(before);
    });
});

describe('seriesEnd', () => {
    it('prefers the last close time, then the timeframe, and admits what it cannot know', () => {
        expect(seriesEnd(toKlines(bars(1), '60', NY.symbolInfo), '60')).toBe(Date.UTC(2026, 0, 12, 21, 0));
        expect(seriesEnd(toKlines(bars(1), '60'), '60')).toBe(T0 + 7 * HOUR);
        expect(seriesEnd(toKlines(bars(1), '1W'), '1W')).toBeUndefined();
        expect(seriesEnd([], '60')).toBeUndefined();
    });

    it('honors valid explicit closeTime on weekly and monthly bars', () => {
        const weeklyEnd = Date.UTC(2026, 0, 16, 21, 0);
        const monthlyEnd = Date.UTC(2026, 1, 1);
        const weekly = toKlines([{ time: T0, open: 1, high: 2, low: 0.5, close: 1.5, volume: 10, closeTime: weeklyEnd }], '1W', NY.symbolInfo);
        const monthly = toKlines([{ time: Date.UTC(2026, 0, 1), open: 1, high: 2, low: 0.5, close: 1.5, volume: 10, closeTime: monthlyEnd }], '1M', NY.symbolInfo);
        expect(weekly[0]!.closeTime).toBe(weeklyEnd);
        expect(seriesEnd(weekly, '1W')).toBe(weeklyEnd);
        expect(monthly[0]!.closeTime).toBe(monthlyEnd);
        expect(seriesEnd(monthly, '1M')).toBe(monthlyEnd);
    });
});

describe('chart addressing', () => {
    it('separates a heikin-ashi chart from the standard series of the same symbol', () => {
        const ha: ExecutionMarket = { ...NY, chartStyle: 'heikinashi' };
        expect(chartTickerOf(NY)).toBe('ACME');
        expect(chartTickerOf(ha)).toBe('ACME;heikinashi');
        expect(isChartSeries('ACME;heikinashi', '60', ha)).toBe(true);
        expect(isChartSeries('ACME', '60', ha)).toBe(false);
        expect(isChartSeries('ACME', '240', NY)).toBe(false);
        expect(isChartSeries(undefined, undefined, NY)).toBe(true);
    });
});
