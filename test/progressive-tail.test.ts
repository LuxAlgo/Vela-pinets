import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import vm from 'node:vm';
import type { OHLCV, IndicatorModel } from '@luxalgo/vela/plugin';
import type { MainToWorker, WorkerToMain } from '../src/pinets-worker/protocol';

/**
 * End-to-end tests for two-stage tail-first progressive execution in the real
 * compiled worker bundle (`worker_default`).
 *
 * When a chart holds `bars.length > progressiveTailBars * 2`, Stage 1 paints
 * the last `progressiveTailBars` bars immediately (stamped with `anchorTime`),
 * and Stage 2 promotes seamlessly to the full-history run in the background.
 */
function spawnRealWorker(): {
    send: (msg: MainToWorker) => void;
    messages: WorkerToMain[];
    waitFor: (pred: (msgs: WorkerToMain[]) => boolean, ms?: number) => Promise<void>;
} {
    const dist = readFileSync(resolve(import.meta.dirname, '..', 'dist', 'index.js'), 'utf8');
    const decl = dist.indexOf('var worker_default =');
    const end = dist.indexOf('// src/pinets-worker/PineWorkerEngine.ts');
    if (decl < 0 || end < 0) throw new Error('worker_default not found in dist/index.js — run build first');
    const sandbox: { worker_default?: string } = {};
    vm.runInNewContext(dist.slice(decl, end).trim(), sandbox);

    let listener: ((e: { data: unknown }) => void) | null = null;
    const messages: WorkerToMain[] = [];
    const scope: Record<string, unknown> = {
        console,
        setTimeout,
        clearTimeout,
        setInterval,
        clearInterval,
        AbortController,
        AbortSignal,
        Promise,
        Map,
        Set,
        WeakMap,
        WeakSet,
        Array,
        Object,
        Number,
        String,
        Boolean,
        Math,
        Date,
        RegExp,
        Error,
        TypeError,
        RangeError,
        JSON,
        Intl,
        URL,
        URLSearchParams,
        TextEncoder,
        TextDecoder,
        performance,
        crypto,
        Float64Array,
        Float32Array,
        Int32Array,
        Uint32Array,
        Uint8Array,
        ArrayBuffer,
        DataView,
        fetch: globalThis.fetch,
        postMessage(msg: WorkerToMain) {
            messages.push(msg);
        },
        addEventListener(type: string, fn: (e: { data: unknown }) => void) {
            if (type === 'message') listener = fn;
        },
        removeEventListener() {},
    };
    scope.self = scope;
    scope.globalThis = scope;
    vm.runInNewContext(sandbox.worker_default!, scope);

    return {
        send: (msg) => listener?.({ data: msg }),
        messages,
        waitFor: async (pred, ms = 5000) => {
            const deadline = Date.now() + ms;
            while (!pred(messages)) {
                if (Date.now() > deadline) throw new Error('timed out waiting for worker message');
                await new Promise((r) => setTimeout(r, 15));
            }
        },
    };
}

function makeBars(count: number): OHLCV[] {
    const t0 = Date.UTC(2026, 0, 5, 14, 30);
    const out: OHLCV[] = [];
    let p = 21000;
    for (let i = 0; i < count; i += 1) {
        const o = p;
        const c = o + ((i % 5) - 2) * 2;
        out.push({ time: t0 + i * 60_000, open: o, high: Math.max(o, c) + 1, low: Math.min(o, c) - 1, close: c, volume: 100 });
        p = c;
    }
    return out;
}

const SIMPLE_SMA = `//@version=6
indicator("Simple SMA", overlay=true)
plot(ta.sma(close, 5), "SMA")
`;

function seriesPointCount(model: IndicatorModel): number {
    const s = model.series[0];
    return s && 'points' in s ? s.points.length : 0;
}

describe('two-stage progressive tail execution (worker)', () => {
    it('static session: emits fast tail-anchored preview first, then full-history model', async () => {
        const w = spawnRealWorker();
        w.send({ kind: 'prepare', reqId: 1, source: SIMPLE_SMA, instanceId: 'prog-static' });
        await w.waitFor((ms) => ms.some((m) => m.kind === 'prepared'));
        const prep = w.messages.find((m) => m.kind === 'prepared');
        if (!prep || prep.kind !== 'prepared' || !prep.prepared) throw new Error('prepare failed');

        const bars = makeBars(120);
        w.messages.length = 0;
        w.send({
            kind: 'execute',
            sessionId: 1,
            mode: 'static',
            prepared: prep.prepared,
            market: { symbol: 'NQ1!', timeframe: '1', symbolInfo: { ticker: 'NQ1!', name: 'NQ1!' } },
            bars,
            inputs: {},
            props: {},
            progressiveTailBars: 30,
        });

        await w.waitFor((ms) => ms.some((m) => m.kind === 'done'));
        const models = w.messages.filter((m): m is { kind: 'model'; sessionId: number; model: IndicatorModel } => m.kind === 'model').map((m) => m.model);
        expect(models).toHaveLength(2);
        // Stage 1: tail preview anchored at bars[90].time with 30 points
        expect(models[0]!.anchorTime).toBe(bars[90]!.time);
        expect(seriesPointCount(models[0]!)).toBe(30);
        // Stage 2: full-history model anchored at bars[0].time with all 120 points
        expect(models[1]!.anchorTime).toBe(bars[0]!.time);
        expect(seriesPointCount(models[1]!)).toBe(120);
    });

    it('live session: emits fast tail preview first, then promotes to full-history live stream', async () => {
        const w = spawnRealWorker();
        w.send({ kind: 'prepare', reqId: 1, source: SIMPLE_SMA, instanceId: 'prog-live' });
        await w.waitFor((ms) => ms.some((m) => m.kind === 'prepared'));
        const prep = w.messages.find((m) => m.kind === 'prepared');
        if (!prep || prep.kind !== 'prepared' || !prep.prepared) throw new Error('prepare failed');

        const bars = makeBars(120);
        w.messages.length = 0;
        w.send({
            kind: 'execute',
            sessionId: 2,
            mode: 'live',
            prepared: prep.prepared,
            market: { symbol: 'NQ1!', timeframe: '1', symbolInfo: { ticker: 'NQ1!', name: 'NQ1!' } },
            bars,
            inputs: {},
            props: {},
            progressiveTailBars: 30,
        });

        await w.waitFor((ms) => ms.filter((m) => m.kind === 'model').length >= 2);
        const models = w.messages.filter((m): m is { kind: 'model'; sessionId: number; model: IndicatorModel } => m.kind === 'model').map((m) => m.model);
        expect(models[0]!.anchorTime).toBe(bars[90]!.time);
        expect(seriesPointCount(models[0]!)).toBe(30);
        expect(models[1]!.anchorTime).toBe(bars[0]!.time);
        expect(seriesPointCount(models[1]!)).toBe(120);

        w.send({ kind: 'stop', sessionId: 2 });
    });

    it('live session stopped after Stage 1 cancels Stage 2 cleanly', async () => {
        const w = spawnRealWorker();
        w.send({ kind: 'prepare', reqId: 1, source: SIMPLE_SMA, instanceId: 'prog-cancel' });
        await w.waitFor((ms) => ms.some((m) => m.kind === 'prepared'));
        const prep = w.messages.find((m) => m.kind === 'prepared');
        if (!prep || prep.kind !== 'prepared' || !prep.prepared) throw new Error('prepare failed');

        const bars = makeBars(120);
        w.messages.length = 0;
        w.send({
            kind: 'execute',
            sessionId: 3,
            mode: 'live',
            prepared: prep.prepared,
            market: { symbol: 'NQ1!', timeframe: '1', symbolInfo: { ticker: 'NQ1!', name: 'NQ1!' } },
            bars,
            inputs: {},
            props: {},
            progressiveTailBars: 30,
        });

        // Wait for Stage 1 preview, then stop immediately before Stage 2 timer (50ms) fires
        await w.waitFor((ms) => ms.filter((m) => m.kind === 'model').length >= 1);
        w.send({ kind: 'stop', sessionId: 3 });
        await new Promise((r) => setTimeout(r, 150));

        const models = w.messages.filter((m) => m.kind === 'model');
        expect(models).toHaveLength(1);
    });
});
