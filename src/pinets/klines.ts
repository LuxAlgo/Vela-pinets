import type { ExecutionMarket, OHLCV } from '@luxalgo/vela/plugin';

/**
 * How a Vela market is described to PineTS: its bars as klines, the ticker its chart
 * series is addressed by, and its symbol facts. Pure functions, published as
 * `@luxalgo/vela-pinets/klines`, so only TYPE imports belong here: a value import of
 * `pinets` or Vela would make a host load the Pine runtime to convert an array.
 */

/** One bar in the shape PineTS reads. Times are Unix milliseconds. */
export interface PineKline {
    openTime: number;
    open: number;
    high: number;
    low: number;
    close: number;
    /** 0 where the bar carries no volume. */
    volume: number;
    /** When the bar closes (exclusive). Absent where PineTS is left to apply its own default. */
    closeTime?: number;
}

/** `HHMM-HHMM` → minutes-of-day span (wraps midnight when start > end, e.g. the
 *  futures trading day `1700-1600`); null for anything else (`24x7`, the synthesized
 *  `regular`, absent) — callers treat null as "no session vocabulary". */
function sessionSpan(s: unknown): { start: number; end: number } | null {
    if (typeof s !== 'string') return null;
    const m = /^(\d{2})(\d{2})-(\d{2})(\d{2})$/.exec(s);
    if (!m) return null;
    return { start: Number(m[1]) * 60 + Number(m[2]), end: Number(m[3]) * 60 + Number(m[4]) };
}

const inSpan = (m: number, s: { start: number; end: number }): boolean => (s.start <= s.end ? m >= s.start && m < s.end : m >= s.start || m < s.end);

/** Timezone offset per (tz, hour) via Intl, cached — one Intl call per distinct hour of
 *  data keeps a 10k-bar series in the sub-millisecond range. */
const tzOffsetCache = new Map<string, number>();
function wallMinuteOfDay(ts: number, tz: string): number | null {
    const key = `${tz}:${Math.floor(ts / 3_600_000)}`;
    let off = tzOffsetCache.get(key);
    if (off == null) {
        try {
            const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(ts);
            const g = (t: string): number => Number(parts.find((p) => p.type === t)?.value ?? NaN);
            off = Math.round((Date.UTC(g('year'), g('month') - 1, g('day'), g('hour') % 24, g('minute')) - ts) / 60_000);
        } catch {
            off = NaN;
        }
        if (tzOffsetCache.size > 100_000) tzOffsetCache.clear();
        tzOffsetCache.set(key, off);
    }
    if (Number.isNaN(off)) return null;
    return ((Math.floor(ts / 60_000) + off) % 1440 + 1440) % 1440;
}

/** Chart timeframe → minutes, for the closeTime cap. Intraday and daily only — W/M
 *  session closes need trading-day grouping this template-local pass cannot do, so
 *  they (like unknown spellings) keep the engine's own `open + tf` net. */
function tfMinutesFor(tf: string | undefined): number | null {
    if (tf == null) return null;
    if (/^\d+$/.test(tf)) return Number(tf);
    if (/^1?D$/i.test(tf)) return 1440;
    return null;
}

/**
 * The per-bar SESSION close for a series on a session market — TV convention, and what
 * the engine's kline contract asks providers for: `min(open + tf, the declared session
 * window's end)`. A daily bar labeled at the session open closes at the session end
 * (08:30 → 15:15), the last intraday bucket runs short (15:00 + 1h → 15:15), and a
 * trading-day roll span (`1700-1600`) closes next-day. Which window rules — regular or
 * extended — is read off the BARS themselves: any bar outside the regular span means
 * the series is the extended tape. Template-local like the widget's session shading:
 * holidays/early closes are deliberately NOT recomputed here (the resolved calendar
 * stays the truth for consumers that need them), and a bar outside every declared
 * window falls back to the engine's `open + tf` net. DST transitions inside one bar's
 * open→close span keep the offset of the open (off by the jump on those bars, twice a
 * year).
 */
function sessionCloser(bars: readonly OHLCV[], tf: string | undefined, syminfo: unknown): ((openMs: number) => number | null) | null {
    // `unknown` on purpose: callers hand over whatever symbol-info shape their feed
    // declares (the port type varies across host versions) — one narrowing here keeps
    // every call site assertion-free under either set of typings.
    const si = typeof syminfo === 'object' && syminfo != null ? (syminfo as Record<string, unknown>) : null;
    const tfMin = tfMinutesFor(tf);
    const regular = sessionSpan(si?.session);
    const tz = typeof si?.timezone === 'string' ? si.timezone : null;
    if (tfMin == null || regular == null || tz == null || bars.length === 0) return null;
    const extended = sessionSpan(si?.session_extended);
    let active = regular;
    if (extended) {
        for (const b of bars) {
            const m = wallMinuteOfDay(b.time, tz);
            if (m != null && !inSpan(m, regular) && inSpan(m, extended)) {
                active = extended;
                break;
            }
        }
    }
    return (openMs: number): number | null => {
        const m = wallMinuteOfDay(openMs, tz);
        if (m == null || !inSpan(m, active)) return null;
        const untilEnd = (active.end - m + 1440) % 1440 || 1440;
        return openMs + Math.min(tfMin, untilEnd) * 60_000;
    };
}

/** Tick-count timeframe (`1T`, `100T`, bare `T`): no fixed duration, so closed bars end
 *  at the next bar's open rather than `open + tf` (which PineTS would default to 1 day,
 *  leaving every bar unconfirmed). Matches Vela's grammar locally so this addon keeps its
 *  wide `@luxalgo/vela` peer range. */
function isTickTimeframe(tf: string | undefined): boolean {
    if (tf == null) return false;
    const m = /^(\d*)\s*[tT]$/.exec(tf.trim());
    if (!m) return false;
    return m[1] === '' || parseInt(m[1]!, 10) >= 1;
}

/** Valid explicit bar close: finite Unix ms strictly after the bar's open time. */
function explicitCloseTime(bar: OHLCV & { closeTime?: number }): number | undefined {
    const ct = bar.closeTime;
    return typeof ct === 'number' && Number.isFinite(ct) && ct > bar.time ? ct : undefined;
}

/** OHLCV → PineTS kline shape (openTime-keyed). `bars` are oldest first; `tf` and `syminfo`
 *  are the series' own, and without them no bar gets an inferred `closeTime`.
 *  - On a tick timeframe (`1T`, `10T`, …), every bar before the newest is already closed
 *    and closes at the next bar's open (capped at `now` when supplied so clock skew or a
 *    same-millisecond burst never misses `barstate.isconfirmed`). The newest bar emits no
 *    `closeTime` (it is still forming until another bar opens). Any `closeTime` carried on
 *    input bars is ignored on tick timeframes.
 *  - On a time-based timeframe, a bar's valid explicit exclusive `closeTime` (finite and
 *    strictly greater than `bar.time`) takes precedence. Otherwise, a session-market
 *    syminfo provides the session close as `closeTime`; continuous markets (and W/M) emit
 *    none and the engine's `open + tf` net applies. */
export function toKlines(bars: readonly (OHLCV & { closeTime?: number })[], tf?: string, syminfo?: unknown, now?: number): PineKline[] {
    const tick = isTickTimeframe(tf);
    let closer: ((openMs: number) => number | null) | null | undefined;
    return bars.map((b, i) => {
        const k: PineKline = { openTime: b.time, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume ?? 0 };
        let ct: number | null | undefined;
        if (tick) {
            const next = bars[i + 1];
            if (next) ct = now != null ? Math.min(next.time, now) : next.time;
        } else {
            ct = explicitCloseTime(b);
            if (ct === undefined) {
                if (closer === undefined) closer = sessionCloser(bars, tf, syminfo);
                ct = closer?.(b.time);
            }
        }
        if (ct != null) k.closeTime = ct;
        return k;
    });
}

/**
 * The ticker the CHART SERIES is addressed by — THE CHART TYPE IS THE TICKER, the single
 * channel through which PineTS learns it. On a bar-transforming style the chart's data
 * is its derived view, so the chart ticker is the EXTENDED ticker (`"SYM;heikinashi"`):
 * PineTS derives `chart.is_heikinashi` + the `syminfo.tickerid` suffix from it, and a
 * PLAIN same-symbol request becomes unambiguous — it can only mean STANDARD data
 * (routed through the gateway), never the in-memory view. Without this,
 * `security(ticker.standard(...), <chart tf>, …)` would collide with the chart series
 * and silently receive derived bars. Only the bar-transforming style matters — every
 * other Vela price style draws standard data.
 */
export function chartTickerOf(market: ExecutionMarket): string {
    return market.chartStyle === 'heikinashi' ? `${market.symbol};heikinashi` : market.symbol;
}

/**
 * Where a series of klines ends: its last bar's close time, else that bar's open plus
 * the timeframe — the net PineTS itself applies to bars without a close time. Undefined
 * where neither is known (no bars, a weekly or monthly bar without a close time).
 */
export function seriesEnd(klines: readonly PineKline[], tf: string | undefined): number | undefined {
    const last = klines[klines.length - 1];
    if (!last) return undefined;
    if (last.closeTime != null) return last.closeTime;
    const tfMin = tfMinutesFor(tf);
    return tfMin == null ? undefined : last.openTime + tfMin * 60_000;
}

/** True when PineTS is asking for the chart's own series (served in-memory) — addressed by {@link chartTickerOf}. */
export function isChartSeries(sym: string | undefined, tf: string | undefined, market: ExecutionMarket): boolean {
    return (sym == null || sym === chartTickerOf(market)) && (tf == null || tf === market.timeframe);
}

/** Pine's `syminfo` for the market's own symbol (`sym` omitted) or another one: the feed's
 *  `symbolInfo` for the former, a neutral placeholder built from the ticker for the latter
 *  and for a market that has none. */
export function syminfoForSymbol(market: ExecutionMarket, sym?: string): Record<string, unknown> {
    // A secondary symbol may arrive as an extended ticker ("SYM;heikinashi"); synthesize
    // the display fields from the PLAIN symbol (the modifier is a data-routing marker,
    // not part of the instrument's identity).
    const plain = sym ? sym.split(';')[0]! : sym;
    return plain && plain !== market.symbol ? syminfoFor({ symbol: plain, timeframe: market.timeframe }) : syminfoFor(market);
}

/** Symbol info for execution: prefer the feed's, else synthesize from the ticker. */
function syminfoFor(market: ExecutionMarket): Record<string, unknown> {
    if (market.symbolInfo) return pineSyminfo(market.symbolInfo);
    const symbol = market.symbol;
    const base = symbol.replace(/(USDT|USDC|USD|PERP|BUSD)$/i, '') || symbol;
    return {
        ticker: symbol,
        tickerid: symbol,
        main_tickerid: symbol,
        description: symbol,
        prefix: '',
        root: symbol,
        type: 'crypto',
        basecurrency: base,
        currency: 'USD',
        timezone: 'UTC',
        session: 'regular',
        mintick: 0.01,
        minmove: 1,
        pointvalue: 1,
        pricescale: 100,
    };
}

/**
 * The feed's symbol facts in Pine's `syminfo` vocabulary. Vela states a market without
 * volume data as the neutral fact `volume: false`; Pine names it `syminfo.volumetype ==
 * "n/a"`. A volumetype the feed sets itself wins. The host's object is never mutated:
 * a copy carries the mapped field.
 */
function pineSyminfo(info: Record<string, unknown>): Record<string, unknown> {
    const declared = typeof info.volumetype === 'string' && info.volumetype !== '';
    return info.volume === false && !declared ? { ...info, volumetype: 'n/a' } : info;
}
