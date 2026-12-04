/**
 * The host-facing market-calendar seam behind Pine time built-ins (`time_tradingday`,
 * `time(tf)`, `time_close(tf)`, …).
 *
 * Vela owns bars, never exchange trading calendars — so a host with resolved trading-day
 * and higher-timeframe period windows supplies a {@link MarketTimeSource} to either engine.
 * Without a source, or when the source returns `undefined` for a dataset, PineTS uses its
 * own built-in time calculations.
 *
 * The shapes below are structurally identical to PineTS's `MarketTime*` types (declared
 * here rather than imported from `pinets` so this package builds, types, and emits
 * declarations cleanly against any `pinets` version).
 */

/** Half-open range in the raw chart candle open-time key space (epoch ms). */
export interface MarketTimeRange {
    from: number;
    to: number;
}

/** One dataset calendar query passed by PineTS to the host {@link MarketTimeSource}. */
export interface MarketTimeRequest extends MarketTimeRange {
    tickerId: string;
    session?: string;
    timeframe: string;
    signal?: AbortSignal;
}

/** One trading-day assignment covering candle open times in `[from, to)`. */
export interface MarketTradingDay extends MarketTimeRange {
    tradingDay: number;
}

/** One higher-timeframe period window covering candle open times in `[from, to)`. */
export interface MarketTimePeriod extends MarketTimeRange {
    openTime: number;
    closeTime: number;
}

/** Coverage ranges and resolved windows for a calendar table. */
export interface MarketTimeCoverage<T> {
    coverage: readonly MarketTimeRange[];
    windows: readonly T[];
}

/** Batched trading-day and higher-timeframe period tables for one executing dataset. */
export interface MarketTimeSnapshot {
    tradingDays?: MarketTimeCoverage<MarketTradingDay>;
    periods?: Readonly<Record<string, MarketTimeCoverage<MarketTimePeriod>>>;
}

/** Host callback supplying market-calendar windows for Pine time built-ins. */
export type MarketTimeSource = (request: MarketTimeRequest) => Promise<MarketTimeSnapshot | undefined>;
