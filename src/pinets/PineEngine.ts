import { snapshotFromCtx } from './contextSnapshot';
import type {
    ScriptingEngine,
    EngineCapabilities,
    PreparedScript,
    ExecutionRequest,
    ExecutionHandlers,
    ExecutionSession,
} from '@luxalgo/vela/plugin';
import type { OHLCV } from '@luxalgo/vela/plugin';
import type { InputValue } from '@luxalgo/vela/plugin';
import type { MarketTimeSource } from './marketTime';
import {
    preparePineWithLibraries,
    indicatorFor,
    runPineStatic,
    openLiveStream,
    type LiveStreamHandle,
    type IndicatorCache,
    type PineLibraryResolver,
    type PineToken,
    type PropsFilter,
} from './runtime';
import { watchFootprints, type FootprintSource } from './footprints';
import { rememberRefusals } from './refusals';

/** The prepared token plus the in-process Indicator cache (reused across re-runs/ticks). */
type PineSession = PineToken & IndicatorCache;

/** Options for {@link PineEngine}. */
export interface PineEngineOptions {
    /**
     * Host-level defaults for declaration props (`initial_capital`, `precision`, …),
     * applied BENEATH source-declared values: a script that declares the prop keeps
     * its own value; a script that omits it gets the host's default instead of the
     * Pine spec one. Folded into the props schema's `defval`s at prepare, so the
     * settings dialog opens on them and "Reset defaults" restores them.
     */
    defaultProps?: Record<string, InputValue>;
    /**
     * Which scripts publish the declaration-props schema (drives whether the
     * settings dialog shows a "Properties" tab): `'all'` (default) every script,
     * `'strategy'` only `strategy()` scripts, `'none'` no script — or an explicit
     * WHITELIST of prop keys, published in the list's order (a script owning none
     * of the listed keys gets no tab). Presentation-only: hidden props keep their
     * source/spec values, and `setProps` still applies.
     */
    props?: PropsFilter;
    /**
     * Per-bar volume footprints for Pine's `request.footprint()`. Vela owns bars, not
     * order flow, so a host with a footprint-capable data source supplies this; the
     * engine exposes it to PineTS as its provider's optional `getFootprintData`
     * surface. Absent ≡ `request.footprint()` answers `na` on every bar.
     */
    footprints?: FootprintSource;
    /** Batched trading-day and period windows for Pine time built-ins. */
    marketTime?: MarketTimeSource;
    /**
     * Where the libraries of `import <user>/<library>/<version>` statements come from.
     * Asked at prepare for each library a script imports (and theirs); a script importing
     * a library it does not know fails to prepare, naming the import. Absent ≡ a script
     * with an `import` fails to run.
     */
    importResolver?: PineLibraryResolver;
}

/**
 * The in-process PineTS implementation of `ScriptingEngine`. Both the static run
 * and the live stream go through the shared `runtime` — the same code the
 * worker-backed `PineWorkerEngine` runs — so this class is just the in-process
 * wiring to the port. Vela owns market data and passes bars into `execute`;
 * this engine never fetches.
 */
export class PineEngine implements ScriptingEngine {
    readonly language = 'pine';
    readonly capabilities: EngineCapabilities = { streaming: true, visibleRange: true, inputs: true, props: true };
    private readonly defaultProps: Record<string, InputValue> | undefined;
    private readonly propsVisibility: PropsFilter;
    private readonly footprints: FootprintSource | undefined;
    private readonly marketTime: MarketTimeSource | undefined;
    private readonly importResolver: PineLibraryResolver | undefined;

    constructor(opts: PineEngineOptions = {}) {
        this.defaultProps = opts.defaultProps;
        this.propsVisibility = opts.props ?? 'all';
        this.footprints = opts.footprints;
        this.marketTime = opts.marketTime;
        this.importResolver = opts.importResolver;
    }

    prepare(source: string, instanceId: string): Promise<PreparedScript> {
        return preparePineWithLibraries(source, instanceId, this.defaultProps, this.propsVisibility, this.importResolver);
    }

    execute(req: ExecutionRequest, handlers: ExecutionHandlers): ExecutionSession {
        const token = req.prepared.token as PineSession;
        const getBars = req.getBars ?? ((): OHLCV[] => req.bars);
        let inputs: Record<string, InputValue> = { ...(req.inputs ?? {}) };
        let props: Record<string, InputValue> = { ...(req.props ?? {}) };
        let visibleRange = req.visibleRange;
        let stopped = false;
        // One gateway per session: a series the source refused is never asked for again.
        const fetchSeries = rememberRefusals(req.fetchSeries);
        // A run reads its footprint history once: when the source gains more of it, the
        // watch has the whole run redone (`rerun`, set by the mode below).
        let rerun = (): void => {};
        const watch = this.footprints ? watchFootprints(this.footprints, () => rerun()) : undefined;
        const footprints: FootprintSource | undefined = watch ? (symbol, timeframe, range) => watch.ask(symbol, timeframe, range) : undefined;

        // ── Live streaming: one persistent context, re-executes only the forming bar per tick ──
        if (req.mode === 'live' && this.capabilities.streaming) {
            let stream: LiveStreamHandle | null = null;
            let started = false;

            const start = (): void => {
                if (stopped) return;
                started = true;
                stream?.stop();
                watch?.runStarted(true);
                stream = openLiveStream({
                    token,
                    cache: token,
                    prepared: req.prepared,
                    inputs,
                    props,
                    bars: getBars,
                    market: () => req.market,
                    fetchSeries,
                    footprints,
                    marketTime: this.marketTime,
                    visibleRange,
                    onModel: (m) => {
                        if (!stopped) handlers.onModel(m);
                        watch?.runEnded(); // the stream's first run is in; later models find no run to end
                    },
                    onAlert: (a) => handlers.onAlert?.(a),
                    onWarning: (w) => handlers.onWarning?.(w),
                    onError: (e) => {
                        handlers.onError?.(e);
                        watch?.runEnded();
                    },
                });
            };
            // The stream's history is frozen at start(), footprints included: restart it.
            rerun = (): void => {
                if (started && !stopped) start();
            };
            // Policy A: during a history backfill the stream must not start — its history
            // length is FROZEN at start() (ticks only re-feed the tail), so a stream begun
            // over a partial history would never see the rest. `'complete'` starts it.
            if (req.historyState !== 'backfill') start();

            return {
                getContext: (select) => {
                    const ctx = stream?.lastCtx() ?? null;
                    return Promise.resolve(ctx === null ? null : snapshotFromCtx(ctx, stopped ? 'idle' : 'streaming', select));
                },
                stop: () => {
                    stopped = true;
                    watch?.stop();
                    stream?.stop();
                },
                update: (next, nextProps) => {
                    inputs = { ...inputs, ...next };
                    if (nextProps) props = { ...props, ...nextProps };
                    if (started) start(); // re-stream with the new inputs/props baked in
                },
                setVisibleRange: (range) => {
                    visibleRange = range;
                    if (started) stream?.setVisibleRange(range.left, range.right); // deferred — start() applies it
                },
                notifyBars: (reason) => {
                    if (reason === 'backfill') return; // partial history — keep holding
                    if (reason === 'complete') {
                        // (Re)start over the FULL history: a stream running through the
                        // backfill has its history frozen at the pre-backfill length.
                        start();
                        return;
                    }
                    if (started) stream?.markDirty();
                },
            };
        }

        // ── Static: run on demand; re-run whenever the session is poked ──
        // Policy A: while the chart's history backfill is in progress, every run is
        // HELD (state changes merge meanwhile) — the `'complete'` notification fires
        // the first run over the full history. Backfill pokes are ignored outright.
        let deferred = req.historyState === 'backfill';
        let lastCtx: unknown = null;
        let dirty = false;
        let runSeq = 0;
        let activeRun: { id: number; abort: AbortController; done: boolean } | null = null;

        const launchRun = (): void => {
            if (stopped || deferred || !dirty || activeRun !== null) return;
            dirty = false;
            const id = ++runSeq;
            const run = { id, abort: new AbortController(), done: false };
            activeRun = run;
            watch?.runStarted();
            void (async (): Promise<void> => {
                try {
                    const outcome = await runPineStatic({
                        ind: indicatorFor(token, token.source, inputs, props),
                        bars: getBars(),
                        market: req.market,
                        visibleRange,
                        prepared: req.prepared,
                        instanceId: token.instanceId,
                        inputs,
                        props,
                        fetchSeries,
                        footprints,
                        marketTime: this.marketTime,
                        signal: run.abort.signal,
                    });
                    if (stopped || id !== runSeq) return;
                    lastCtx = outcome.ctx;
                    run.done = true;
                    req.prepared.reactsToViewport = outcome.reactsToViewport; // refine in place
                    for (const a of outcome.alerts) handlers.onAlert?.(a);
                    for (const w of outcome.warnings) handlers.onWarning?.(w);
                    // A null model = the run never executed (zero bars): emit nothing — the
                    // host keeps its prepared placeholder and pokes the session when bars land.
                    if (outcome.model) handlers.onModel(outcome.model);
                    handlers.onDone?.();
                } catch (err) {
                    run.done = true;
                    if (!stopped && id === runSeq) {
                        handlers.onError?.(err instanceof Error ? err : new Error(String(err)));
                    }
                } finally {
                    if (activeRun === run) activeRun = null;
                    watch?.runEnded();
                    if (!stopped && !deferred && dirty && activeRun === null) launchRun();
                }
            })();
        };

        const scheduleRun = (supersede: boolean): void => {
            if (stopped || deferred) return;
            dirty = true;
            if (supersede) {
                runSeq += 1;
                if (activeRun && !activeRun.done) activeRun.abort.abort();
            }
            if (activeRun === null) launchRun();
        };

        rerun = (): void => {
            scheduleRun(false);
        };
        scheduleRun(false);

        return {
            getContext: (select) =>
                Promise.resolve(
                    lastCtx === null
                        ? null
                        : snapshotFromCtx(lastCtx, !stopped && activeRun !== null && !activeRun.done ? 'computing' : 'idle', select),
                ),
            stop: () => {
                stopped = true;
                runSeq += 1;
                if (activeRun && !activeRun.done) activeRun.abort.abort();
                watch?.stop();
            },
            update: (next, nextProps) => {
                inputs = { ...inputs, ...next };
                if (nextProps) props = { ...props, ...nextProps };
                scheduleRun(true);
            },
            setVisibleRange: (range) => {
                visibleRange = range;
                scheduleRun(true);
            },
            notifyBars: (reason) => {
                if (reason === 'backfill') return;
                if (reason === 'complete') deferred = false;
                scheduleRun(false);
            },
        };
    }

}
