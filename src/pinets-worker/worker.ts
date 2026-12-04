import {
    preparePineWithLibraries,
    indicatorFor,
    runPineStatic,
    openLiveStream,
    type IndicatorCache,
    type PineLibraryImport,
    type PineLibraryResolver,
    type PineToken,
    type LiveStreamHandle,
} from '../pinets/runtime';
import { snapshotFromCtx } from '../pinets/contextSnapshot';
import { isSeriesRefusal, refusalError, refusalFields, rememberRefusals } from '../pinets/refusals';
import type { OHLCV } from '@luxalgo/vela/plugin';
import type { InputValue } from '@luxalgo/vela/plugin';
import type { MarketTimeSnapshot, MarketTimeSource } from '../pinets/marketTime';
import type { PreparedScript, ExecutionMarket, VisibleBarRange, FetchSeries } from '@luxalgo/vela/plugin';
import type { FootprintBar, FootprintSource } from '../pinets/footprints';
import type { MainToWorker, WorkerToMain } from './protocol';

/**
 * The worker entry: runs the shared PineTS `runtime` off the main thread. Built as
 * a self-contained IIFE bundle (`vela.pinets-worker.global.js`) and spawned by
 * `PineWorkerEngine`. Two session kinds:
 * - **static**: each `execute`/`update`/`setVisibleRange`/`notifyBars` triggers a
 *   fresh full run and posts the neutral model back;
 * - **live**: ONE persistent `pine.stream(...)` context polls a worker-local bar
 *   array that `bars` messages keep current — a tick sends one bar across and
 *   PineTS re-executes only the forming bar (true incremental streaming).
 */

/** Minimal worker-global surface (avoids needing the "webworker" tsconfig lib). */
interface WorkerScope {
    postMessage(message: unknown): void;
    addEventListener(type: 'message', listener: (event: { data: unknown }) => void): void;
}
const ctx = self as unknown as WorkerScope;
const post = (msg: WorkerToMain): void => ctx.postMessage(msg);

interface Session {
    id: number;
    mode: 'static' | 'live';
    prepared: PreparedScript;
    market: ExecutionMarket;
    bars: OHLCV[];
    inputs: Record<string, InputValue>;
    props: Record<string, InputValue>;
    visibleRange?: VisibleBarRange;
    cache: IndicatorCache;
    stopped: boolean;
    /** Raw context of the most recent evaluation (static run or streamed tick). */
    lastCtx: unknown;
    /**
     * The chart's history backfill is still in progress (policy A): hold every run —
     * merging state changes meanwhile — until history completes. For a STATIC session
     * the first `notifyBars` releases it (the main thread posts one only for
     * `'complete'`/ticks, never for backfill chunks), and skipped runs still ack with
     * `done` so the main thread's pending-run bookkeeping balances. For a LIVE session
     * the `restart: true` bars message (the 'complete' snapshot) starts the stream.
     */
    deferred: boolean;
    /** Serializes a STATIC session's runs FIFO — see {@link enqueueRun}. */
    chain: Promise<void>;
    /** LIVE only: the persistent stream handle; null until started (deferred) and after stop. */
    stream: LiveStreamHandle | null;
    /** The main thread's footprint source, proxied — undefined when the engine has none. */
    footprints: FootprintSource | undefined;
    marketTime?: MarketTimeSource;
    /** Monotonic generation counter for static runs (incremented on enqueue and stop). */
    runSeq: number;
    /** Per-run abort controller for the currently executing static run, if any. */
    runAbort: AbortController | null;
    /** The proxied gateway, per session: a series the source refused is never asked for again. */
    fetchSeries: FetchSeries;
}

/** A session's `error` message — a source's refusal keeps its fields, so the main thread rebuilds the same error. */
function errorMessage(sessionId: number, err: unknown): WorkerToMain {
    const message = err instanceof Error ? err.message : String(err);
    return { kind: 'error', sessionId, message, ...(isSeriesRefusal(err) ? { refusal: refusalFields(err) } : {}) };
}

const sessions = new Map<number, Session>();
const pendingFetch = new Map<number, { resolve: (bars: OHLCV[]) => void; reject: (err: Error) => void }>();
const pendingFootprints = new Map<number, { resolve: (bars: FootprintBar[]) => void; reject: (err: Error) => void }>();
const pendingMarketTime = new Map<number, (result: Extract<MainToWorker, { kind: 'fetchMarketTimeResult' }>) => void>();
const pendingImports = new Map<number, { resolve: (source: string | null) => void; reject: (err: Error) => void }>();
let fetchReqId = 0;

/**
 * Worker-side `fetchSeries`: the cache + network live on the main thread, so a
 * secondary fetch (request.security) round-trips there as a request/response pair.
 * PineTS awaits the provider's getMarketData, so awaiting this round-trip is fine.
 */
const fetchSeriesFor =
    (sessionId: number): FetchSeries =>
    (symbol, timeframe, range) =>
        new Promise<OHLCV[]>((resolve, reject) => {
            const reqId = ++fetchReqId;
            pendingFetch.set(reqId, { resolve, reject });
            post({ kind: 'fetchSeries', reqId, sessionId, symbol, timeframe, range });
        });

/**
 * Worker-side footprint source of one session: the same request/response pattern as
 * `fetchSeries`, answered by the engine's `footprints` option on the main thread.
 * PineTS awaits `getFootprintData` too, so the round-trip is transparent to the
 * script. Each ask names its session: the main thread listens to the source for it.
 */
const fetchFootprintsFor =
    (sessionId: number): FootprintSource =>
    (symbol, timeframe, range) =>
        new Promise<FootprintBar[]>((resolve, reject) => {
            const reqId = ++fetchReqId;
            pendingFootprints.set(reqId, { resolve, reject });
            post({ kind: 'fetchFootprints', reqId, sessionId, symbol, timeframe, range });
        });

function abortError(): Error {
    return typeof DOMException === 'function'
        ? new DOMException('Market time request was aborted', 'AbortError')
        : Object.assign(new Error('Market time request was aborted'), { name: 'AbortError' });
}

const fetchMarketTimeFor =
    (sessionId: number): MarketTimeSource =>
    ({ signal, ...request }) =>
        new Promise<MarketTimeSnapshot | undefined>((resolve, reject) => {
            if (signal?.aborted) {
                reject(abortError());
                return;
            }
            const reqId = ++fetchReqId;
            const cancel = (): void => {
                pendingMarketTime.delete(reqId);
                post({ kind: 'cancelMarketTime', reqId, sessionId });
                reject(abortError());
            };
            pendingMarketTime.set(reqId, (result) => {
                pendingMarketTime.delete(reqId);
                signal?.removeEventListener('abort', cancel);
                if (result.error !== undefined) reject(new Error(result.error));
                else resolve(result.snapshot);
            });
            signal?.addEventListener('abort', cancel, { once: true });
            post({ kind: 'fetchMarketTime', reqId, sessionId, request });
        });

/**
 * Worker-side import resolver: the engine's resolver is a main-thread function, so each
 * library a script imports round-trips there, like `fetchSeries`.
 */
const resolveImport: PineLibraryResolver = (path: string, info: PineLibraryImport) =>
    new Promise<string | null>((resolve, reject) => {
        const reqId = ++fetchReqId;
        pendingImports.set(reqId, { resolve, reject });
        const { user, name, version, importer } = info;
        post({ kind: 'resolveImport', reqId, path, info: { path, user, name, version, ...(importer ? { importer } : {}) } });
    });

/**
 * Enqueue a run on the session's FIFO chain instead of firing it loose. A run that awaits a
 * secondary fetch (request.security round-trips to the main thread) yields the event loop, so
 * two loose runs for the same session could complete OUT OF ORDER — the stale model would then
 * land last and overwrite the fresher one. Serializing per session makes the last-posted model
 * always the most recent. `runSession` never rejects (it posts `error` instead), so the chain
 * can't wedge.
 */
function enqueueRun(s: Session, supersede = false): void {
    const runId = ++s.runSeq;
    if (supersede) s.runAbort?.abort();
    s.chain = s.chain.then(() => runSession(s, runId));
}

/** Reconcile one delta bar into a live session's local array (the applyBar pattern). */
function applyWorkerBar(s: Session, bar: OHLCV): void {
    const last = s.bars[s.bars.length - 1];
    if (last && bar.time === last.time) s.bars[s.bars.length - 1] = bar;
    else if (!last || bar.time > last.time) s.bars.push(bar);
    // older than the tip → stale duplicate from a tail overlap, drop
}

/**
 * (Re)start a live session's persistent stream over its CURRENT local array. PineTS
 * re-executes only the forming/new bars per poll from here on; the provider's
 * signature dedupe makes quiet polls free. Never starts on an empty array (the
 * stream would throw reading its last candle).
 */
function startStream(s: Session): void {
    s.stream?.stop();
    s.stream = null;
    if (s.stopped || s.bars.length === 0) return;
    s.stream = openLiveStream({
        token: s.prepared.token as PineToken,
        cache: s.cache,
        prepared: s.prepared,
        inputs: s.inputs,
        props: s.props,
        bars: () => s.bars,
        market: () => s.market,
        fetchSeries: s.fetchSeries,
        footprints: s.footprints,
        marketTime: s.marketTime,
        visibleRange: s.visibleRange,
        onModel: (model) => {
            if (!s.stopped) post({ kind: 'model', sessionId: s.id, model });
        },
        onAlert: (alert) => post({ kind: 'alert', sessionId: s.id, alert }),
        onWarning: (warning) => post({ kind: 'warning', sessionId: s.id, warning }),
        onError: (e) => post(errorMessage(s.id, e)),
    });
}

async function runSession(s: Session, runId: number): Promise<void> {
    if (s.stopped) return;
    if (runId !== s.runSeq) {
        post({ kind: 'done', sessionId: s.id, cancelled: true });
        return;
    }
    const abort = new AbortController();
    s.runAbort = abort;
    try {
        const token = s.prepared.token as PineToken;
        const outcome = await runPineStatic({
            ind: indicatorFor(s.cache, token.source, s.inputs, s.props),
            bars: s.bars,
            market: s.market,
            visibleRange: s.visibleRange,
            prepared: s.prepared,
            instanceId: token.instanceId,
            inputs: s.inputs,
            props: s.props,
            fetchSeries: s.fetchSeries,
            footprints: s.footprints,
            marketTime: s.marketTime,
            signal: abort.signal,
        });
        if (s.runAbort === abort) s.runAbort = null;
        if (s.stopped) return;
        if (runId !== s.runSeq) {
            post({ kind: 'done', sessionId: s.id, cancelled: true });
            return;
        }
        post({ kind: 'reactsToViewport', sessionId: s.id, value: outcome.reactsToViewport });
        for (const a of outcome.alerts) post({ kind: 'alert', sessionId: s.id, alert: a });
        for (const w of outcome.warnings) post({ kind: 'warning', sessionId: s.id, warning: w });
        s.lastCtx = outcome.ctx;
        // A null model = the run never executed (zero bars): post no model, but still
        // ack with 'done' so the main thread's pending-run bookkeeping balances.
        if (outcome.model) post({ kind: 'model', sessionId: s.id, model: outcome.model });
        post({ kind: 'done', sessionId: s.id });
    } catch (err) {
        if (s.runAbort === abort) s.runAbort = null;
        if (s.stopped) return;
        if (runId !== s.runSeq) {
            post({ kind: 'done', sessionId: s.id, cancelled: true });
            return;
        }
        post(errorMessage(s.id, err));
    } finally {
        if (s.runAbort === abort) s.runAbort = null;
    }
}

ctx.addEventListener('message', (event) => {
    const msg = event.data as MainToWorker;
    switch (msg.kind) {
        case 'prepare':
            preparePineWithLibraries(msg.source, msg.instanceId, msg.defaultProps, msg.propsVisibility, msg.importResolver ? resolveImport : undefined).then(
                (prepared) => post({ kind: 'prepared', reqId: msg.reqId, prepared }),
                (err: unknown) => post({ kind: 'prepared', reqId: msg.reqId, error: err instanceof Error ? err.message : String(err) }),
            );
            return;
        case 'execute': {
            const s: Session = {
                id: msg.sessionId,
                mode: msg.mode ?? 'static',
                prepared: msg.prepared,
                market: msg.market,
                bars: msg.bars,
                inputs: msg.inputs,
                props: msg.props ?? {},
                visibleRange: msg.visibleRange,
                cache: {},
                stopped: false,
                deferred: msg.historyState === 'backfill',
                chain: Promise.resolve(),
                stream: null,
                lastCtx: null,
                footprints: msg.footprints ? fetchFootprintsFor(msg.sessionId) : undefined,
                marketTime: msg.marketTime ? fetchMarketTimeFor(msg.sessionId) : undefined,
                runSeq: 0,
                runAbort: null,
                fetchSeries: rememberRefusals(fetchSeriesFor(msg.sessionId)),
            };
            sessions.set(s.id, s);
            if (s.mode === 'live') {
                if (!s.deferred) startStream(s); // deferred streams start on the 'complete' restart snapshot
                return; // live sessions never ack — the main thread doesn't count their runs
            }
            if (s.deferred) post({ kind: 'done', sessionId: s.id }); // held run, acked
            else enqueueRun(s, false);
            return;
        }
        case 'update': {
            const s = sessions.get(msg.sessionId);
            if (!s) return;
            s.inputs = { ...s.inputs, ...msg.inputs };
            if (msg.props) s.props = { ...s.props, ...msg.props };
            if (s.mode === 'live') {
                if (!s.deferred) startStream(s); // re-stream with the merged inputs/props baked in
                return;
            }
            if (s.deferred) post({ kind: 'done', sessionId: s.id }); // merged; the deferred first run picks it up
            else enqueueRun(s, true);
            return;
        }
        case 'setVisibleRange': {
            const s = sessions.get(msg.sessionId);
            if (!s) return;
            s.visibleRange = msg.range;
            if (s.mode === 'live') {
                // Defensive — live mode excludes viewport-dependent scripts, but honor it.
                s.stream?.setVisibleRange(msg.range.left, msg.range.right);
                return;
            }
            if (s.deferred) post({ kind: 'done', sessionId: s.id }); // merged; the deferred first run picks it up
            else enqueueRun(s, true);
            return;
        }
        case 'notifyBars': {
            const s = sessions.get(msg.sessionId);
            if (!s || s.mode === 'live') return; // live bars travel via 'bars' deltas, never full snapshots
            s.bars = msg.bars;
            s.deferred = false; // only 'complete'/tick notifications reach the worker — run now
            enqueueRun(s, false);
            return;
        }
        case 'bars': {
            const s = sessions.get(msg.sessionId);
            if (!s || s.mode !== 'live') return;
            if (msg.restart) {
                // Full snapshot: history completed (or a restart) — stream over the whole depth.
                s.bars = msg.bars;
                s.deferred = false;
                startStream(s);
                return;
            }
            // Tail delta: the stream's own poll notices via the provider signature — no poke needed.
            for (const b of msg.bars) applyWorkerBar(s, b);
            return;
        }
        case 'getContext': {
            const s = sessions.get(msg.sessionId);
            const ctx = s ? (s.mode === 'live' ? (s.stream?.lastCtx() ?? null) : s.lastCtx) : null;
            const phase = !s || s.stopped ? 'idle' : s.mode === 'live' ? 'streaming' : 'idle';
            post({ kind: 'contextResult', reqId: msg.reqId, snapshot: ctx == null ? null : snapshotFromCtx(ctx, phase, msg.select) });
            return;
        }
        case 'stop': {
            const s = sessions.get(msg.sessionId);
            if (s) {
                s.stopped = true;
                s.runSeq += 1;
                s.stream?.stop(); // null-safe: a deferred live session never started
                s.runAbort?.abort();
                s.runAbort = null;
            }
            sessions.delete(msg.sessionId);
            return;
        }
        case 'fetchSeriesResult': {
            const p = pendingFetch.get(msg.reqId);
            if (!p) return;
            pendingFetch.delete(msg.reqId);
            if (msg.error) p.reject(msg.refusal ? refusalError(msg.error, msg.refusal) : new Error(msg.error));
            else p.resolve(msg.bars ?? []);
            return;
        }
        case 'fetchFootprintsResult': {
            const p = pendingFootprints.get(msg.reqId);
            if (!p) return;
            pendingFootprints.delete(msg.reqId);
            if (msg.error) p.reject(new Error(msg.error));
            else p.resolve(msg.bars ?? []);
            return;
        }
        case 'fetchMarketTimeResult':
            pendingMarketTime.get(msg.reqId)?.(msg);
            return;
        case 'resolveImportResult': {
            const p = pendingImports.get(msg.reqId);
            if (!p) return;
            pendingImports.delete(msg.reqId);
            if (msg.error) p.reject(new Error(msg.error));
            else p.resolve(msg.source ?? null);
            return;
        }
    }
});
