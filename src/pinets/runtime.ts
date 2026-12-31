import { PineTS, Indicator, MapImportResolver, resolveImports } from 'pinets';
import type {
    PreparedScript,
    ExecutionMarket,
    VisibleBarRange,
    FetchSeries,
    EngineAlert,
    EngineWarning,
} from '@luxalgo/vela/plugin';
import type { OHLCV } from '@luxalgo/vela/plugin';
import type { InputValue, InputSchema } from '@luxalgo/vela/plugin';
import type { IndicatorModel } from '@luxalgo/vela/plugin';
import { normalizeContext, declarationExecuted } from './normalizeContext';
import { toScene } from './toScene';
import { UNTITLED_TITLE } from './PineRun';
import { mapInputs } from './inputsMeta';
import { mapProps, applyProps } from './propsMeta';
import { ensurePineTablePatch } from './tablePatch';
import { ensurePineMarkerPatch } from './markerPatch';
import { chartTickerOf, isChartSeries, isChartSymbol, seriesEnd, syminfoForSymbol, toKlines, type PineKline } from './klines';
import { footprintSurface, type FootprintSource, type FootprintSurface } from './footprints';

/**
 * The transport-agnostic PineTS runtime: parse a script, run it once over bars,
 * and map the PineTS context to the neutral model. Shared by the in-process
 * `PineEngine` and the worker-backed `PineWorkerEngine` — neither the bars source
 * nor `fetchSeries` care whether they're in-process or across a worker boundary,
 * so the same code runs in both. This (with the `pinets/` mapper) is the only PineTS
 * coupling; everything above it is neutral.
 */

/** One static run's neutral result. */
export interface PineRunResult {
    /**
     * The neutral model — or null when the run never executed the script body (zero
     * bars: empty initial load, unresolved symbol). Such a run carries no declaration,
     * so mapping it would fabricate default metadata (`title: "Indicator"`,
     * `overlay: false`) that contradicts the static scan and would strand the
     * indicator's pane routing in the host. Callers emit NOTHING for a null model and
     * let the session re-run when bars arrive.
     */
    model: IndicatorModel | null;
    alerts: EngineAlert[];
    warnings: EngineWarning[];
    reactsToViewport: boolean;
    /** The raw run context — engines derive read-only snapshots from it (never exposed live). */
    ctx: unknown;
}

/** A reusable PineTS Indicator instance, recreated only when the input-set changes. */
export interface IndicatorCache {
    lastKey?: string;
    lastInd?: InstanceType<typeof Indicator>;
}

/** The serializable identity of a prepared script (safe to cross a worker boundary). */
export interface PineToken {
    source: string;
    instanceId: string;
    /**
     * The declaration's `overlay` when the AST scan resolved it to a literal (named or
     * positional); absent for a computed/variable value. Carried on the token so
     * {@link pineCtxToModel} can pin every computed model's pane routing to the
     * DECLARATION — the runtime context is a lossy source for it (see there).
     */
    declaredOverlay?: boolean;
    /**
     * The sources of the libraries the script imports (and theirs), keyed by import path
     * (`user/library/version`), resolved once at prepare. Plain strings, so they cross the
     * worker boundary with the token; every run links them from here and never asks the
     * resolver again. Absent when the script imports nothing or the engine has no resolver.
     */
    libraries?: Record<string, string>;
}

/** A library import as the resolver receives it (the shape PineTS passes). */
export interface PineLibraryImport {
    /** `user/library/version`, as written in the import statement. */
    path: string;
    user: string;
    /** The library's name: the title of its `library()` declaration. */
    name: string;
    version: number;
    /** Path of the library holding the import; undefined for the script itself. */
    importer?: string;
}

/**
 * Where the libraries of `import <user>/<library>/<version>` statements come from: a
 * function returning a library's Pine source, or null for a library it does not know.
 * Any PineTS import resolver (an object with `resolve(path, info)`) works as well.
 */
export type PineLibraryResolver =
    | ((path: string, info: PineLibraryImport) => string | null | undefined | Promise<string | null | undefined>)
    | { resolve(path: string, info: PineLibraryImport): Promise<string | null> };

const IMPORT_STATEMENT = /^[ \t]*import[ \t]+[^\s/]+\/[^\s/]+\/\d+/m;

/**
 * Fetch the sources of the libraries `source` imports, and theirs, through `resolver`.
 * Undefined when there is nothing to link. Throws, naming the import, when the resolver
 * does not know a library the script itself imports.
 */
export async function resolveLibraries(source: string, resolver: PineLibraryResolver | undefined): Promise<Record<string, string> | undefined> {
    if (!resolver || !IMPORT_STATEMENT.test(source)) return undefined;
    const fn = typeof resolver === 'function' ? resolver : (path: string, info: PineLibraryImport) => resolver.resolve(path, info);
    const libraries = await resolveImports(source, fn);
    return Object.keys(libraries).length > 0 ? libraries : undefined;
}

const linkers = new WeakMap<Record<string, string>, InstanceType<typeof MapImportResolver>>();

/**
 * The PineTS resolver serving a token's libraries. One per libraries object: an Indicator
 * re-links (re-transpiles) when it runs with a resolver serving other sources, so every
 * run of a session must see the same one.
 */
function linkerFor(libraries: Record<string, string>): InstanceType<typeof MapImportResolver> {
    let linker = linkers.get(libraries);
    if (!linker) {
        linker = new MapImportResolver({ libraries });
        linkers.set(libraries, linker);
    }
    return linker;
}

/**
 * Which scripts publish a declaration-props schema (the settings dialog's
 * "Properties" tab): every script, only `strategy()` scripts, or none.
 * Presentation-only — hidden props keep their source/spec values at run time,
 * and programmatic `setProps` overrides still apply.
 */
export type PropsVisibility = 'all' | 'strategy' | 'none';

/**
 * What the engines' `props` option accepts: a visibility mode, or an explicit
 * WHITELIST of prop keys — only those entries are published, in the LIST's
 * order, so the host controls both the subset and the layout of the Properties
 * tab. A script owning none of the whitelisted keys (e.g. an `indicator()`
 * under a strategy-only list) publishes no schema and gets no tab at all.
 */
export type PropsFilter = PropsVisibility | readonly string[];

/** The props schema `prepare` publishes under a filter (see {@link PropsFilter}). */
function propsFor(scanned: InstanceType<typeof Indicator>, defaultProps: Record<string, InputValue> | undefined, filter: PropsFilter): InputSchema[] {
    if (filter === 'none') return [];
    if (filter === 'strategy' && scanned.getDeclarationType() !== 'strategy') return [];
    const all = mapProps(scanned, defaultProps);
    if (typeof filter === 'string') return all;
    const byKey = new Map(all.map((p) => [p.key, p]));
    return filter.map((key) => byKey.get(key)).filter((p): p is InputSchema => p !== undefined);
}

/** Parse a Pine source: inputs + declaration-props schemas + metadata + viewport-dependence.
 *  No market data. `defaultProps` = the engine's configured prop defaults, folded into the
 *  props schema's effective `defval`s (beneath source-declared values); `propsVisibility`
 *  gates which scripts publish the schema — and which entries (default: every script,
 *  every mutable prop). */
export function preparePine(source: string, instanceId: string, defaultProps?: Record<string, InputValue>, propsVisibility: PropsFilter = 'all'): PreparedScript {
    return prepareScanned(Indicator.from(source), source, instanceId, defaultProps, propsVisibility, undefined);
}

/**
 * {@link preparePine} for a script that may import libraries: they are fetched through
 * `resolver` first, so inputs declared with an imported enum scan with their options, and
 * carried on the token for the runs. Rejects when the script imports a library the
 * resolver does not know.
 */
export async function preparePineWithLibraries(
    source: string,
    instanceId: string,
    defaultProps: Record<string, InputValue> | undefined,
    propsVisibility: PropsFilter = 'all',
    resolver: PineLibraryResolver | undefined,
): Promise<PreparedScript> {
    const libraries = await resolveLibraries(source, resolver);
    if (!libraries) return preparePine(source, instanceId, defaultProps, propsVisibility);
    const scanned = Indicator.from(source);
    await scanned.resolveImports(linkerFor(libraries));
    return prepareScanned(scanned, source, instanceId, defaultProps, propsVisibility, libraries);
}

function prepareScanned(
    scanned: InstanceType<typeof Indicator>,
    source: string,
    instanceId: string,
    defaultProps: Record<string, InputValue> | undefined,
    propsVisibility: PropsFilter,
    libraries: Record<string, string> | undefined,
): PreparedScript {
    const inputs = mapInputs(scanned.getInputsMeta());
    const props = propsFor(scanned, defaultProps, propsVisibility);
    // The declared overlay comes from the same AST scan that feeds the props schema:
    // `scanned.prop` lays the declaration call's resolved args over the spec defaults,
    // handling named AND positional forms and never matching comments, string literals,
    // or a plot's `force_overlay` — the raw-source regex this replaces mis-routed all of
    // those (`indicator("I", "i", true)` mounted its placeholder in a sub pane, then
    // jumped to the price pane when the first computed model landed). A non-boolean scan
    // means the script passes a variable the scanner can't resolve — keep the literal
    // regex as the placeholder guess (word-bounded: a `my_overlay = true` assignment must
    // not match), and leave `declaredOverlay` unset so the computed model keeps the
    // runtime's own answer.
    const scannedOverlay = scanned.prop.overlay;
    const declaredOverlay = typeof scannedOverlay === 'boolean' ? scannedOverlay : undefined;
    const overlay = declaredOverlay ?? /(?<![\w.$])overlay\s*[:=]\s*true/.test(source);
    // strategy() declares exactly like indicator() — without the alternative, every
    // strategy script showed a placeholder "Indicator" legend title until its first run.
    // The title argument comes in two shapes — positional (`indicator("X")`) and named
    // (`indicator(title = "X")`) — and the string itself may hold the OTHER quote or
    // escapes; missing any of these left the generic "Indicator" on the loading legend
    // for the script's whole first compute. Anchored to a line start so a commented-out
    // declaration above the real one can never win.
    const declared = /^\s*(?:indicator|strategy)\s*\(\s*(?:title\s*=\s*)?(["'])((?:\\.|(?!\1).)*)\1/m.exec(source)?.[2];
    const title = declared === undefined ? 'Indicator' : declared.replace(/\\(.)/g, '$1').trim() || UNTITLED_TITLE;
    // Statically detect viewport dependence so the orchestrator can route:
    // viewport-dependent scripts keep the (debounced) full-run path; others stream.
    const reactsToViewport = /chart\.(left|right)_visible_bar(_time)?\b/.test(source);
    const token: PineToken = { source, instanceId, ...(declaredOverlay !== undefined ? { declaredOverlay } : {}), ...(libraries ? { libraries } : {}) };
    return { language: 'pine', inputs, ...(props.length > 0 ? { props } : {}), meta: { title, overlay }, reactsToViewport, token };
}

/**
 * Normalize saved TradingView namespace-prefixed option strings (e.g.
 * `"line.style_dashed"` → `"style_dashed"`, `"size.small"` → `"small"`)
 * against the prepared input schema's `options` list so imported/persisted
 * workspace inputs don't fail PineTS's strict option whitelist.
 */
export function normalizeInputOverrides(inputs: Record<string, InputValue>, schemas?: readonly InputSchema[]): Record<string, InputValue> {
    if (!schemas || schemas.length === 0) return inputs;
    let byKey: Map<string, readonly string[]> | null = null;
    let out: Record<string, InputValue> | null = null;
    for (const [k, val] of Object.entries(inputs)) {
        if (typeof val !== 'string') continue;
        const dot = val.lastIndexOf('.');
        if (dot <= 0 || dot >= val.length - 1) continue;
        if (!byKey) {
            byKey = new Map();
            for (const s of schemas) {
                if (s.options && s.options.length > 0) byKey.set(s.key, s.options);
            }
        }
        const opts = byKey.get(k);
        if (!opts || opts.includes(val)) continue;
        const bare = val.slice(dot + 1);
        if (opts.includes(bare)) {
            if (!out) out = { ...inputs };
            out[k] = bare;
        }
    }
    return out ?? inputs;
}

/**
 * A fresh Indicator per (input, prop)-set: PineTS bakes input overrides at construction
 * and prop overrides via `.prop` writes, so reuse the last instance when both bags are
 * unchanged (live ticks / re-runs) to avoid re-transpiling on every poke.
 */
export function indicatorFor(
    cache: IndicatorCache,
    source: string,
    inputs: Record<string, InputValue>,
    props: Record<string, InputValue> = {},
    inputSchemas?: readonly InputSchema[],
): InstanceType<typeof Indicator> {
    const effectiveInputs = normalizeInputOverrides(inputs, inputSchemas);
    const key = JSON.stringify([effectiveInputs, props]);
    if (cache.lastKey !== key || !cache.lastInd) {
        const ind = new Indicator(source, effectiveInputs);
        applyProps(ind, props);
        cache.lastInd = ind;
        cache.lastKey = key;
    }
    return cache.lastInd;
}

/** Run a prepared script once over `bars`, returning the neutral model + alerts/warnings. */
export async function runPineStatic(opts: {
    ind: InstanceType<typeof Indicator>;
    bars: OHLCV[];
    market: ExecutionMarket;
    visibleRange: VisibleBarRange | undefined;
    prepared: PreparedScript;
    instanceId: string;
    inputs: Record<string, InputValue>;
    props?: Record<string, InputValue>;
    fetchSeries: FetchSeries | undefined;
    /** Host order-flow source behind `request.footprint()`; absent ≡ the call answers `na`. */
    footprints?: FootprintSource;
}): Promise<PineRunResult> {
    const { ind, bars, market, visibleRange, prepared, instanceId, inputs, props, fetchSeries, footprints } = opts;
    ensurePineTablePatch();
    ensurePineMarkerPatch();
    const klines = toKlines(bars, market.timeframe, market.symbolInfo, Date.now());
    // The virtual provider: serve the chart's own series in-memory (the bars Vela
    // owns), but route any OTHER (symbol, timeframe) — i.e. request.security HTF/LTF/
    // cross-symbol — back to Vela's cache-backed gateway. PineTS reuses this same
    // provider for its secondary contexts, so MTF data is real and timeframe-separated.
    // Footprints ride the same object as PineTS's optional `getFootprintData` surface,
    // present only when the host supplied a source.
    const source = {
        getMarketData: (sym?: string, tf?: string, limit?: number, sDate?: number, eDate?: number) =>
            isChartSeries(sym, tf, market) ? Promise.resolve(klines) : secondaryKlines(fetchSeries, market, sym, tf, limit, sDate, eDate),
        getSymbolInfo: async (sym?: string) => syminfoForSymbol(market, sym),
        ...footprintSurface(footprints, () => market.symbol, () => market.timeframe, () => seriesEnd(klines, market.timeframe)),
    };
    const pine = new PineTS(source as never, chartTickerOf(market), market.timeframe, klines.length);
    const libraries = (prepared.token as PineToken).libraries;
    if (libraries) pine.setImportResolver(linkerFor(libraries));
    await pine.ready();
    // Feed the chart viewport so `chart.left/right_visible_bar_time` resolve to the
    // visible window; a no-op for scripts that don't reference those built-ins.
    if (visibleRange) pine.setVisibleRange(visibleRange.left, visibleRange.right);
    const ctx = (await pine.run(ind)) as PineCtx;
    const reactsToViewport = typeof pine.usesVisibleRange === 'function' ? pine.usesVisibleRange() : false;

    return {
        model: declarationExecuted(ctx) ? pineCtxToModel(ctx, instanceId, prepared, inputs, props ?? {}, bars[0]?.time) : null,
        alerts: (ctx.alerts ?? []).map(mapAlert),
        warnings: (ctx.warnings ?? []).map(mapWarning),
        reactsToViewport,
        ctx, // raw run context — engines derive read-only snapshots from it (never exposed live)
    };
}

/**
 * Map a PineTS run/stream context to the neutral indicator model. `anchorTime` is the
 * time of the FIRST bar this run executed over — index-aligned renderers align the
 * model's dense arrays and `bar_index` drawings to the chart through it (offset 0 when
 * the run spanned the whole chart, the norm).
 */
export function pineCtxToModel(ctx: unknown, instanceId: string, prepared: PreparedScript, inputs: Record<string, InputValue>, props: Record<string, InputValue>, anchorTime?: number): IndicatorModel {
    const { model } = toScene(normalizeContext(ctx), instanceId);
    // Pane routing must follow the DECLARATION. Vela re-routes an indicator's pane when
    // the first computed model's `overlay` disagrees with the prepared meta, and the
    // runtime context is a lossy source for that flag — the strategy runtime drops
    // positional declaration args, so `strategy("S", "s", true)` executes with
    // `config.overlay: false` and would tear the placeholder off the price pane. The
    // statically scanned declaration is the truth; a host's prop override
    // (`setProps({ overlay })`, mutable per the Pine spec) is the one legitimate
    // runtime divergence and stays on top of it.
    const overlay = typeof props.overlay === 'boolean' ? props.overlay : (prepared.token as PineToken).declaredOverlay;
    if (overlay !== undefined) {
        model.overlay = overlay;
        model.paneHint = overlay ? 'price' : 'new';
    }
    model.inputs = prepared.inputs;
    model.inputValues = { ...defaultsOf(prepared.inputs), ...normalizeInputOverrides(inputs, prepared.inputs) };
    if (prepared.props) {
        model.props = prepared.props;
        model.propValues = { ...defaultsOf(prepared.props), ...props };
    }
    if (anchorTime != null) model.anchorTime = anchorTime;
    return model;
}

/** Klines for a secondary (non-chart) series via Vela's cache-backed gateway. */
export async function secondaryKlines(
    fetchSeries: FetchSeries | undefined,
    market: ExecutionMarket,
    sym: string | undefined,
    tf: string | undefined,
    limit?: number,
    sDate?: number,
    eDate?: number,
): Promise<PineKline[]> {
    if (!fetchSeries || !sym || !tf) return [];
    const sameSymbol = isChartSymbol(market, sym);
    const session = sameSymbol ? market.session : undefined;
    const bars = await fetchSeries(sym, tf, { from: sDate, to: eDate, limit, ...(session ? { session } : {}) });
    return toKlines(bars, tf, sameSymbol ? market.symbolInfo : undefined, Date.now());
}

/** The streaming provider a live PineTS session polls (see {@link makeLiveProvider}). */
export interface LiveProvider extends FootprintSurface {
    markDirty(): void;
    getMarketData(ticker: string, tf: string, limit?: number, sDate?: number, eDate?: number): Promise<unknown[]>;
    getSymbolInfo(ticker?: string): Promise<Record<string, unknown>>;
}

/**
 * A provider adapter that serves the chart's OWN live bars to a streaming PineTS
 * instance (no extra network). Dedupes so the stream only re-executes when the
 * bars actually change (or when `markDirty()` forces it, e.g. on a visible-range
 * change). Mirrors `IProvider.getMarketData(ticker, tf, limit, sDate, eDate)`:
 * `sDate == null` = the stream's initial full-history load; non-null = a live
 * poll for the tail, where an EMPTY result means "no change — skip execution".
 * Shared by the in-process live engine and the worker's streaming session (the
 * only difference is how `getBars` is backed: a closure vs a message-fed array).
 * `footprints` (optional) becomes the provider's `getFootprintData` surface — the
 * stream re-reads the forming bar's footprint whenever its OHLCV signature moves.
 */
export function makeLiveProvider(getBars: () => OHLCV[], getMarket: () => ExecutionMarket, fetchSeries: FetchSeries | undefined, footprints?: FootprintSource): LiveProvider {
    let lastKey = '';
    let dirty = false;
    return {
        ...footprintSurface(footprints, () => getMarket().symbol, () => getMarket().timeframe, () => {
            const market = getMarket();
            return seriesEnd(toKlines(getBars(), market.timeframe, market.symbolInfo), market.timeframe);
        }),
        markDirty: () => {
            dirty = true;
        },
        getMarketData: async (ticker, tf, limit, sDate, eDate) => {
            // Secondary series (request.security HTF/LTF/cross-symbol) → cache-backed gateway.
            const market = getMarket();
            if (!isChartSeries(ticker, tf, market)) {
                return secondaryKlines(fetchSeries, market, ticker, tf, limit, sDate, eDate);
            }
            const klines = toKlines(getBars(), market.timeframe, market.symbolInfo, Date.now());
            // Initial load (no sDate): full history.
            if (sDate == null) return klines;
            // Streaming update: only the forming candle + any newer bars.
            const tail = klines.filter((k) => k.openTime >= sDate);
            const last = tail[tail.length - 1];
            const sig = last ? `${tail.length}|${last.openTime}|${last.close}|${last.high}|${last.low}|${last.volume}` : '';
            if (!dirty && sig === lastKey) return []; // unchanged → no re-execution
            dirty = false;
            lastKey = sig;
            return tail;
        },
        getSymbolInfo: async (ticker) => syminfoForSymbol(getMarket(), ticker),
    };
}

/** A running live stream (see {@link openLiveStream}). */
export interface LiveStreamHandle {
    stop(): void;
    setVisibleRange(left: number, right: number): void;
    /** Force the next poll through the provider's dedupe (e.g. after a viewport change). */
    markDirty(): void;
    /** The most recent raw run context (null before the first streamed evaluation). */
    lastCtx(): unknown;
}

/**
 * Open ONE persistent streaming PineTS session over the caller's bars: PineTS polls the
 * {@link makeLiveProvider} adapter (its dedupe makes quiet polls free) and re-executes only
 * the forming/new bars per tick; each emission maps to a neutral model stamped with the
 * stream's anchor (its first bar — the history is frozen at open, so a deepened chart needs
 * a REOPEN, not a poke). Shared by the in-process live engine and the worker's live
 * sessions — the transport differs, the session logic doesn't.
 */
export function openLiveStream(opts: {
    token: PineToken;
    cache: IndicatorCache;
    prepared: PreparedScript;
    inputs: Record<string, InputValue>;
    props?: Record<string, InputValue>;
    bars: () => OHLCV[];
    market: () => ExecutionMarket;
    fetchSeries?: FetchSeries;
    /** Host order-flow source behind `request.footprint()`; absent ≡ the call answers `na`. */
    footprints?: FootprintSource;
    visibleRange?: VisibleBarRange;
    onModel(model: IndicatorModel): void;
    onAlert?(alert: EngineAlert): void;
    onWarning?(warning: EngineWarning): void;
    onError?(error: Error): void;
}): LiveStreamHandle {
    const bars = opts.bars();
    ensurePineTablePatch();
    ensurePineMarkerPatch();    
    const ind = indicatorFor(opts.cache, opts.token.source, opts.inputs, opts.props ?? {}, opts.prepared.inputs);
    const anchorTime = bars[0]?.time;
    // pageSize = full length: the initial drain must emit ONE complete model (a smaller
    // page would mount a partial one); ≥1 so an empty array can't zero the page size.
    const initialLen = Math.max(1, bars.length);
    const provider = makeLiveProvider(opts.bars, opts.market, opts.fetchSeries, opts.footprints);
    const pine = new PineTS(provider as never, chartTickerOf(opts.market()), opts.market().timeframe, initialLen);
    if (opts.token.libraries) pine.setImportResolver(linkerFor(opts.token.libraries));
    if (opts.visibleRange) pine.setVisibleRange(opts.visibleRange.left, opts.visibleRange.right);
    const evt = pine.stream(ind, { live: true, interval: 1000, pageSize: initialLen }) as {
        on(e: string, cb: (arg: unknown) => void): void;
        stop(): void;
    };
    let stopped = false;
    let lastCtx: unknown = null;
    evt.on('data', (ctx) => {
        if (stopped) return;
        lastCtx = ctx;
        // A tick that never executed the script body (a stream opened over zero bars)
        // carries no declaration — emit nothing rather than a fabricated default model
        // (same rule as runPineStatic's null model).
        if (!declarationExecuted(ctx)) return;
        try {
            opts.onModel(pineCtxToModel(ctx, opts.token.instanceId, opts.prepared, opts.inputs, opts.props ?? {}, anchorTime));
        } catch (err) {
            opts.onError?.(err instanceof Error ? err : new Error(String(err)));
        }
    });
    evt.on('alert', (a) => opts.onAlert?.(mapAlert(a as never)));
    evt.on('warning', (w) => opts.onWarning?.(mapWarning(w as never)));
    evt.on('error', (e) => opts.onError?.(e instanceof Error ? e : new Error(String(e))));
    return {
        stop: () => {
            stopped = true;
            evt.stop();
        },
        setVisibleRange: (left, right) => {
            pine.setVisibleRange(left, right);
            provider.markDirty();
        },
        markDirty: () => provider.markDirty(),
        lastCtx: () => lastCtx,
    };
}

interface PineCtx {
    alerts?: RawAlert[];
    warnings?: RawWarning[];
}
interface RawAlert {
    id?: unknown;
    message?: unknown;
    title?: string;
    time?: unknown;
    bar_index?: unknown;
    freq?: string;
}
interface RawWarning {
    message?: unknown;
    method?: string;
    bar?: unknown;
}

function defaultsOf(inputs: PreparedScript['inputs']): Record<string, InputValue> {
    const out: Record<string, InputValue> = {};
    for (const input of inputs) out[input.key] = input.defval;
    return out;
}

export function mapAlert(a: RawAlert): EngineAlert {
    return {
        id: String(a.id ?? ''),
        message: String(a.message ?? ''),
        title: a.title,
        time: Number(a.time ?? 0),
        barIndex: Number(a.bar_index ?? 0),
        freq: a.freq,
    };
}

export function mapWarning(w: RawWarning): EngineWarning {
    return { message: String(w.message ?? ''), method: w.method, bar: Number(w.bar ?? 0) };
}
