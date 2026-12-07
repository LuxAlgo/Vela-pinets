import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DataUnavailableError } from '@luxalgo/vela';
import { Indicator, PineTS } from 'pinets';
import type { EngineAlert, ExecutionRequest, IndicatorModel, OHLCV } from '@luxalgo/vela/plugin';
import { PineEngine } from '../src/pinets/PineEngine';
import { PineWorkerEngine } from '../src/pinets-worker/PineWorkerEngine';
import { progressReporter, type PineProgress } from '../src/pinets/progress';
import { makeLiveProvider, mapAlert, pineCtxToModel, runPineStatic } from '../src/pinets/runtime';
import { loadLoopbackWorker } from './fixtures/loopbackWorker';

describe('Pine run progress', () => {
    it('ignores stale, duplicate, and stopped run completions', () => {
        const events: PineProgress[] = [];
        const progress = progressReporter((event) => events.push(event));
        const first = progress.start();
        const second = progress.start();
        progress.finish(first);
        progress.finish(second);
        progress.finish(second);
        const third = progress.start();
        progress.stop();
        progress.finish(third);
        expect(events).toEqual([
            { runId: 1, phase: 'running' },
            { runId: 2, phase: 'running' },
            { runId: 2, phase: 'complete' },
            { runId: 3, phase: 'running' },
        ]);
    });

    it.each([
        '//@version=6\nindicator("Cumulative")\nvar float total = 0\ntotal += close\nplot(total)',
        '//@version=6\nstrategy("Trades")\nif bar_index == 2\n    strategy.entry("long", strategy.long)\nif bar_index == 5\n    strategy.close("long")\nplot(close)',
    ])('preserves unpaginated static output', async (source) => {
        const bars: OHLCV[] = Array.from({ length: 11 }, (_, i) => ({
            time: 1_700_000_000_000 + i * 60_000, open: i + 1, high: i + 2, low: i, close: i + 1, volume: 1,
        }));
        const market = { symbol: 'TEST', timeframe: '1' };
        const prepared = await new PineEngine().prepare(source, 'baseline');
        const result = await runPineStatic({
            ind: new Indicator(source), bars, market, visibleRange: undefined, prepared,
            instanceId: 'baseline', inputs: {}, fetchSeries: undefined,
        });
        const provider = makeLiveProvider(() => bars, () => market, undefined);
        const baseline = new PineTS(provider as never, market.symbol, market.timeframe, bars.length);
        const context = await baseline.run(new Indicator(source));
        expect(result.model).toEqual(pineCtxToModel(context, 'baseline', prepared, {}, {}, bars[0]!.time));
    });

    describe('progress through both engine implementations', () => {
        let worker: Awaited<ReturnType<typeof loadLoopbackWorker>>;
        let workerEngine: PineWorkerEngine;
        const observed: Array<{ instanceId: string; progress: PineProgress }> = [];
        const onProgress = (instanceId: string, progress: PineProgress): void => { observed.push({ instanceId, progress }); };
        beforeAll(async () => {
            worker = await loadLoopbackWorker();
            workerEngine = new PineWorkerEngine({ createWorker: () => worker.worker, onProgress });
        });
        afterAll(() => worker.restore());

        it('offers run progress directly to hosts without a progress-aware Vela', async () => {
            const bars: OHLCV[] = [{ time: 1_700_000_000_000, open: 1, high: 2, low: 0, close: 1, volume: 1 }];
            const source = '//@version=5\nindicator("Progress")\nplot(close)';
            for (const engine of [new PineEngine({ onProgress }), workerEngine]) {
                observed.length = 0;
                const prepared = await engine.prepare(source, 'host-progress');
                const session = engine.execute({
                    prepared, market: { symbol: 'TEST', timeframe: '1' }, bars, mode: 'static',
                }, { onModel: () => {} });
                await viWait(() => observed.length === 2);
                expect(observed).toEqual([
                    { instanceId: 'host-progress', progress: { runId: 1, phase: 'running', completed: 0, total: 1 } },
                    { instanceId: 'host-progress', progress: { runId: 1, phase: 'complete' } },
                ]);
                session.stop();
            }
        });

        it.each(['static', 'live'] as const)('reports actual %s runs through both engines', async (mode) => {
            const bars: OHLCV[] = Array.from({ length: 10 }, (_, i) => ({
                time: 1_700_000_000_000 + i * 60_000, open: i + 1, high: i + 2, low: i, close: i + 1, volume: 1,
            }));
            const source = '//@version=5\nindicator("Progress")\nplot(close)';
            const engines = [new PineEngine(), workerEngine];
            for (const engine of engines) {
                const prepared = await engine.prepare(source, `progress-${mode}`);
                const events: PineProgress[] = [];
                const models: IndicatorModel[] = [];
                const req: ExecutionRequest = {
                    prepared, market: { symbol: 'TEST', timeframe: '1' }, bars, mode, historyState: 'backfill',
                };
                const session = engine.execute(req, {
                    onModel: (model) => models.push(model),
                    onProgress: (progress) => {
                        if (progress.phase === 'running' && progress.runId === 1) expect(models).toHaveLength(0);
                        events.push(progress);
                    },
                });
                expect(events).toEqual([]);
                session.notifyBars('complete');
                await viWait(() => events.some((event) => event.runId === 1 && event.phase === 'complete'));
                const first = events.filter((event) => event.runId === 1);
                expect(first[0]).toEqual(mode === 'static'
                    ? { runId: 1, phase: 'running', completed: 0, total: 10 }
                    : { runId: 1, phase: 'running' });
                const counts = first.filter((event) => event.phase === 'running' && event.completed !== undefined)
                    .map((event) => event.completed!);
                expect(counts[0]).toBe(0);
                expect(counts.length).toBeGreaterThan(1);
                expect(counts.every((count, i) => count < 10 && (i === 0 || count > counts[i - 1]!))).toBe(true);
                expect(first.filter((event) => event.completed !== undefined).every((event) => event.total === 10)).toBe(true);
                expect(first.at(-1)).toEqual({ runId: 1, phase: 'complete' });
                session.update({});
                await viWait(() => events.some((event) => event.runId === 2 && event.phase === 'complete'));
                expect(events.find((event) => event.runId === 2)).toEqual(mode === 'static'
                    ? { runId: 2, phase: 'running', completed: 0, total: 10 }
                    : { runId: 2, phase: 'running' });
                session.stop();
            }
        }, 20_000);

        it.each(['static', 'live'] as const)('preserves %s indicator and strategy output across engines', async (mode) => {
            const bars: OHLCV[] = Array.from({ length: 48 }, (_, i) => ({
                time: 1_700_000_000_000 + i * 3_600_000, open: 100 + i, high: 102 + i, low: 99 + i, close: 101 + i, volume: 1,
            }));
            const scripts = [
                '//@version=6\nindicator("Parity")\nplot(ta.sma(close, 3), "sma")\nplot(request.security("OTHER", "60", close), "other")',
                '//@version=6\nstrategy("Parity strategy", overlay=true)\nif bar_index == 2\n    strategy.entry("long", strategy.long)\nif bar_index == 8\n    strategy.close("long")\nplot(close)',
            ];
            for (const source of scripts) {
                const results: IndicatorModel[] = [];
                for (const engine of [new PineEngine(), workerEngine]) {
                    const prepared = await engine.prepare(source, 'parity');
                    const models: IndicatorModel[] = [];
                    const errors: Error[] = [];
                    const session = engine.execute({
                        prepared, market: { symbol: 'TEST', timeframe: '60' }, bars, mode,
                        fetchSeries: async () => bars,
                    }, { onModel: (model) => models.push(model), onError: (error) => errors.push(error), onProgress: () => {} });
                    await viWait(() => models.length > 0 || errors.length > 0);
                    session.stop();
                    expect(errors).toEqual([]);
                    results.push(models[0]!);
                }
                expect(results[1]).toEqual(results[0]);
            }
        }, 20_000);

        it.each([
            '//@version=6\nindicator("Drawings")\nx = request.security("OTHER", "60", close)\na = request.security_lower_tf("OTHER", "15", close)\nplot(x + array.size(a))\nif bar_index % 10 == 0\n    line.new(bar_index, close, bar_index + 1, close)',
            '//@version=6\nstrategy("Order fills", calc_on_order_fills=true)\nif bar_index == 2\n    strategy.entry("long", strategy.long)\nif bar_index == 8\n    strategy.close("long")\nplot(close)',
        ])('matches an unwrapped live stream for requests, drawings and strategy execution', async (source) => {
            const bars: OHLCV[] = Array.from({ length: 32 }, (_, i) => ({
                time: 1_700_000_000_000 + i * 3_600_000, open: i + 1, high: i + 2, low: i, close: i + 1, volume: 1,
            }));
            const lowerBars: OHLCV[] = Array.from({ length: 128 }, (_, i) => ({
                time: 1_700_000_000_000 + i * 900_000, open: i + 1, high: i + 2, low: i, close: i + 1, volume: 1,
            }));
            const market = { symbol: 'TEST', timeframe: '60' };
            const fetchSeries = async (_symbol: string, tf: string): Promise<OHLCV[]> => tf === '15' ? lowerBars : bars;
            const prepared = await new PineEngine().prepare(source, 'baseline-live');
            const baselineModels: IndicatorModel[] = [];
            const baselineErrors: Error[] = [];
            const pine = new PineTS(makeLiveProvider(() => bars, () => market, fetchSeries) as never, market.symbol, market.timeframe, bars.length);
            const baseline = pine.stream(new Indicator(source), { live: true, interval: 1000, pageSize: bars.length });
            baseline.on('data', (ctx: unknown) => baselineModels.push(pineCtxToModel(ctx, 'baseline-live', prepared, {}, {}, bars[0]!.time)));
            baseline.on('error', (error: Error) => baselineErrors.push(error));
            await viWait(() => baselineModels.length > 0 || baselineErrors.length > 0);
            baseline.stop();
            expect(baselineErrors).toEqual([]);
            const comparable = (model: IndicatorModel) => ({
                ...model, lines: model.lines?.map((line) => ({ ...line, id: 'line' })),
            });
            for (const engine of [new PineEngine(), workerEngine]) {
                const enginePrepared = await engine.prepare(source, 'baseline-live');
                const models: IndicatorModel[] = [];
                const errors: Error[] = [];
                const session = engine.execute({ prepared: enginePrepared, market, bars, mode: 'live', fetchSeries }, {
                    onModel: (model) => models.push(model), onError: (error) => errors.push(error),
                });
                await viWait(() => models.length > 0 || errors.length > 0);
                session.stop();
                expect(errors).toEqual([]);
                expect(comparable(models[0]!)).toEqual(comparable(baselineModels[0]!));
            }
        }, 20_000);

        it('preserves live var state across last-bar updates and multiple new bars', async () => {
            const source = '//@version=6\nindicator("Live cumulative")\nvar float total = 0\ntotal += close\nplot(total)';
            for (const engine of [new PineEngine(), workerEngine]) {
                const bars: OHLCV[] = Array.from({ length: 40 }, (_, i) => ({
                    time: 1_700_000_000_000 + i * 60_000, open: i + 1, high: i + 2, low: i, close: i + 1, volume: 1,
                }));
                const prepared = await engine.prepare(source, 'live-state');
                const models: IndicatorModel[] = [];
                const errors: Error[] = [];
                const session = engine.execute({
                    prepared, market: { symbol: 'TEST', timeframe: '1' }, bars, getBars: () => bars, mode: 'live',
                }, { onModel: (model) => models.push(model), onError: (error) => errors.push(error) });
                const assertCurrent = async (): Promise<void> => {
                    const result = await runPineStatic({
                        ind: new Indicator(source), bars, market: { symbol: 'TEST', timeframe: '1' },
                        visibleRange: undefined, prepared, instanceId: 'live-state', inputs: {}, fetchSeries: undefined,
                    });
                    const points = (model: IndicatorModel) => model.series.flatMap((series) => 'points' in series ? [series.points] : []);
                    expect(points(models.at(-1)!)).toEqual(points(result.model!));
                };
                await viWait(() => models.length >= 1 || errors.length > 0);
                expect(errors).toEqual([]);
                await assertCurrent();
                bars[39] = { ...bars[39]!, close: 45, high: 45 };
                session.notifyBars();
                await viWait(() => models.length >= 2 || errors.length > 0);
                expect(errors).toEqual([]);
                await assertCurrent();
                bars.push(...[40, 41].map((i) => ({
                    time: 1_700_000_000_000 + i * 60_000, open: i + 1, high: i + 2, low: i, close: i + 1, volume: 1,
                })));
                session.notifyBars();
                await viWait(() => models.length >= 3 || errors.length > 0);
                expect(errors).toEqual([]);
                await assertCurrent();
                bars[41] = { ...bars[41]!, close: 48, high: 48 };
                session.notifyBars();
                await viWait(() => models.length >= 4 || errors.length > 0);
                expect(errors).toEqual([]);
                await assertCurrent();
                session.stop();
            }
        }, 30_000);

        it('matches unpaginated live barstate during a multi-bar catch-up', async () => {
            const source = '//@version=6\nindicator("Barstate")\nvar float visits = 0\nvarip float ticks = 0\nticks += close\nif barstate.islast\n    visits += 1\n    alert("last", alert.freq_all)\nplot(visits)\nplot(ticks)';
            const bars: OHLCV[] = Array.from({ length: 40 }, (_, i) => ({
                time: 1_700_000_000_000 + i * 60_000, open: i + 1, high: i + 2, low: i, close: i + 1, volume: 1,
            }));
            const market = { symbol: 'TEST', timeframe: '1' };
            const engine = new PineEngine();
            const prepared = await engine.prepare(source, 'barstate');
            const models: IndicatorModel[] = [];
            const baselineModels: IndicatorModel[] = [];
            const alerts: EngineAlert[] = [];
            const baselineAlerts: EngineAlert[] = [];
            const errors: Error[] = [];
            const session = engine.execute({ prepared, market, bars, getBars: () => bars, mode: 'live' }, {
                onModel: (model) => models.push(model), onError: (error) => errors.push(error),
                onAlert: (alert) => alerts.push(alert),
            });
            const provider = makeLiveProvider(() => bars, () => market, undefined);
            const pine = new PineTS(provider as never, market.symbol, market.timeframe, bars.length);
            const baseline = pine.stream(new Indicator(source), { live: true, interval: 1000, pageSize: bars.length });
            baseline.on('data', (ctx: unknown) => baselineModels.push(pineCtxToModel(ctx, 'barstate', prepared, {}, {}, bars[0]!.time)));
            baseline.on('alert', (alert: Parameters<typeof mapAlert>[0]) => baselineAlerts.push(mapAlert(alert)));
            await viWait(() => models.length >= 1 && baselineModels.length >= 1 || errors.length > 0);
            expect(errors).toEqual([]);
            bars.push(...[40, 41].map((i) => ({
                time: 1_700_000_000_000 + i * 60_000, open: i + 1, high: i + 2, low: i, close: i + 1, volume: 1,
            })));
            session.notifyBars();
            await viWait(() => models.length >= 2 && baselineModels.length >= 2 || errors.length > 0);
            expect(errors).toEqual([]);
            const points = (model: IndicatorModel) => model.series.flatMap((series) => 'points' in series ? [series.points] : []);
            expect(points(models.at(-1)!)).toEqual(points(baselineModels.at(-1)!));
            expect(alerts).toEqual(baselineAlerts);
            session.stop();
            baseline.stop();
        }, 20_000);

        it('stops reporting and emits no model when a live run is stopped mid-history', async () => {
            const bars: OHLCV[] = Array.from({ length: 60 }, (_, i) => ({
                time: 1_700_000_000_000 + i * 60_000, open: i + 1, high: i + 2, low: i, close: i + 1, volume: 1,
            }));
            for (const engine of [new PineEngine(), workerEngine]) {
                const prepared = await engine.prepare('//@version=5\nindicator("Stopped")\nplot(close)', 'stopped-live');
                const events: PineProgress[] = [];
                const models: IndicatorModel[] = [];
                let stopped = false;
                const session = engine.execute({ prepared, market: { symbol: 'TEST', timeframe: '1' }, bars, mode: 'live' }, {
                    onModel: (model) => models.push(model),
                    onProgress: (progress) => {
                        events.push(progress);
                        if ((progress.completed ?? 0) > 0) {
                            stopped = true;
                            session.stop();
                        }
                    },
                });
                await viWait(() => stopped);
                const count = events.length;
                await new Promise((resolve) => setTimeout(resolve, 100));
                expect(events).toHaveLength(count);
                expect(events.some((event) => event.phase === 'complete')).toBe(false);
                expect(models).toEqual([]);
            }
        }, 20_000);

        it('suppresses stale live progress when a run is superseded', async () => {
            const bars: OHLCV[] = Array.from({ length: 60 }, (_, i) => ({
                time: 1_700_000_000_000 + i * 60_000, open: i + 1, high: i + 2, low: i, close: i + 1, volume: 1,
            }));
            for (const engine of [new PineEngine(), workerEngine]) {
                const prepared = await engine.prepare('//@version=5\nindicator("Rerun")\nplot(close)', 'rerun-live');
                const events: PineProgress[] = [];
                const models: IndicatorModel[] = [];
                let restarted = false;
                const session = engine.execute({ prepared, market: { symbol: 'TEST', timeframe: '1' }, bars, mode: 'live' }, {
                    onModel: (model) => models.push(model),
                    onProgress: (progress) => {
                        events.push(progress);
                        if (!restarted && progress.runId === 1 && (progress.completed ?? 0) > 0) {
                            restarted = true;
                            session.update({});
                        }
                    },
                });
                await viWait(() => events.some((event) => event.runId === 2 && event.phase === 'complete'));
                const secondStart = events.findIndex((event) => event.runId === 2);
                expect(secondStart).toBeGreaterThan(0);
                expect(events.slice(secondStart).every((event) => event.runId === 2)).toBe(true);
                expect(events.some((event) => event.runId === 1 && event.phase === 'complete')).toBe(false);
                expect(models).toHaveLength(1);
                session.stop();
            }
        }, 20_000);

        it('counts only chart bars when a live run executes secondary data', async () => {
            const bars: OHLCV[] = Array.from({ length: 12 }, (_, i) => ({
                time: 1_700_000_000_000 + i * 3_600_000, open: i + 1, high: i + 2, low: i, close: i + 1, volume: 1,
            }));
            const secondary: OHLCV[] = Array.from({ length: 48 }, (_, i) => ({
                time: 1_700_000_000_000 + i * 900_000, open: i + 1, high: i + 2, low: i, close: i + 1, volume: 1,
            }));
            for (const engine of [new PineEngine(), workerEngine]) {
                const prepared = await engine.prepare('//@version=6\nindicator("Secondary")\nplot(request.security("OTHER", "15", close))', 'secondary-progress');
                const events: PineProgress[] = [];
                const errors: Error[] = [];
                const session = engine.execute({
                    prepared, market: { symbol: 'TEST', timeframe: '60' }, bars, mode: 'live',
                    fetchSeries: async () => secondary,
                }, { onModel: () => {}, onProgress: (progress) => events.push(progress), onError: (error) => errors.push(error) });
                await viWait(() => events.some((event) => event.phase === 'complete') || errors.length > 0);
                session.stop();
                expect(errors).toEqual([]);
                const counts = events.filter((event) => event.completed !== undefined);
                expect(counts.length).toBeGreaterThan(1);
                expect(counts.every((event, i) => event.total === 12 && event.completed! < 12 &&
                    (i === 0 || event.completed! > counts[i - 1]!.completed!))).toBe(true);
            }
        }, 20_000);

        it('does not report a live run until an empty history is populated', async () => {
            const bars: OHLCV[] = [];
            const source = '//@version=5\nindicator("Progress")\nplot(close)';
            const engines = [new PineEngine(), workerEngine];
            for (const engine of engines) {
                const prepared = await engine.prepare(source, 'empty-progress');
                const events: PineProgress[] = [];
                const session = engine.execute({
                    prepared, market: { symbol: 'TEST', timeframe: '1' }, bars, getBars: () => bars, mode: 'live',
                }, { onModel: () => {}, onProgress: (progress) => events.push(progress) });
                await new Promise((resolve) => setTimeout(resolve, 50));
                expect(events).toEqual([]);
                bars.push({ time: 1_700_000_000_000, open: 1, high: 2, low: 0, close: 1, volume: 1 });
                session.notifyBars('complete');
                await viWait(() => events.some((event) => event.phase === 'complete'));
                expect(events).toEqual([
                    { runId: 1, phase: 'running' },
                    { runId: 1, phase: 'running', completed: 0, total: 1 },
                    { runId: 1, phase: 'complete' },
                ]);
                session.stop();
                bars.length = 0;
            }
        }, 20_000);

        it.each(['static', 'live'] as const)('does not report a failed %s run as complete', async (mode) => {
            const bars: OHLCV[] = Array.from({ length: 50 }, (_, i) => ({
                time: 1_700_000_000_000 + i * 3_600_000, open: i + 1, high: i + 2, low: i, close: i + 1, volume: 1,
            }));
            const source = '//@version=6\nindicator("Progress")\nplot(request.security("FRED:CPIAUCSL", "60", close), "cpi")\nplot(close, "close")';
            const engines = [new PineEngine(), workerEngine];
            for (const engine of engines) {
                const prepared = await engine.prepare(source, 'failed-progress');
                const events: PineProgress[] = [];
                const errors: Error[] = [];
                const session = engine.execute({
                    prepared, market: { symbol: 'TEST', timeframe: '60' }, bars, mode,
                    fetchSeries: async (symbol, timeframe) => {
                        throw new DataUnavailableError({ reason: 'timeframe', symbol, timeframe, finest: '1M' });
                    },
                }, {
                    onModel: () => {}, onProgress: (progress) => events.push(progress), onError: (error) => errors.push(error),
                });
                await viWait(() => errors.length > 0);
                expect(events).toEqual(mode === 'static'
                    ? [{ runId: 1, phase: 'running', completed: 0, total: 50 }]
                    : [{ runId: 1, phase: 'running' }, { runId: 1, phase: 'running', completed: 0, total: 50 }]);
                session.stop();
            }
        }, 20_000);

        it.each(['static', 'live'] as const)('does not report completion after stopping a %s run during a secondary fetch', async (mode) => {
            const bars: OHLCV[] = Array.from({ length: 10 }, (_, i) => ({
                time: 1_700_000_000_000 + i * 3_600_000, open: i + 1, high: i + 2, low: i, close: i + 1, volume: 1,
            }));
            const source = '//@version=6\nindicator("Progress")\nplot(request.security("OTHER", "60", close))';
            for (const engine of [new PineEngine(), workerEngine]) {
                const prepared = await engine.prepare(source, 'stopped-progress');
                const events: PineProgress[] = [];
                let release: (() => void) | undefined;
                const session = engine.execute({
                    prepared, market: { symbol: 'TEST', timeframe: '60' }, bars, mode,
                    fetchSeries: () => new Promise<OHLCV[]>((resolve) => { release = () => resolve([]); }),
                }, { onModel: () => {}, onProgress: (progress) => events.push(progress) });
                await viWait(() => release !== undefined);
                session.stop();
                release!();
                await new Promise((resolve) => setTimeout(resolve, 50));
                expect(events).toEqual(mode === 'static'
                    ? [{ runId: 1, phase: 'running', completed: 0, total: 10 }]
                    : [{ runId: 1, phase: 'running' }, { runId: 1, phase: 'running', completed: 0, total: 10 }]);
            }
        }, 20_000);
    });

    async function viWait(condition: () => boolean): Promise<void> {
        const deadline = Date.now() + 10_000;
        while (!condition()) {
            if (Date.now() > deadline) throw new Error('timed out waiting for progress');
            await new Promise((resolve) => setTimeout(resolve, 20));
        }
    }
});
