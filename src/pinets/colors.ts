/**
 * Detect explicit fully-transparent CSS colors (`#RRGGBB00`, `#RGB0`,
 * `rgba(…, 0)`, `transparent`). Unlike `na` / empty / missing, these
 * explicitly request invisible paint rather than "no color / use default".
 */
export function isTransparentColor(color: unknown): boolean {
    if (typeof color !== 'string') return false;
    const s = color.trim();
    if (!s) return false;
    if (s.toLowerCase() === 'transparent') return true;
    // #RRGGBBAA with AA === 00 → invisible
    const hex8 = /^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})$/.exec(s);
    if (hex8 && parseInt(hex8[1] ?? 'ff', 16) === 0) return true;
    // #RGBA with A === 0 → invisible
    if (/^#[0-9a-fA-F]{3}0$/.test(s)) return true;
    // rgba(…, 0) → invisible. rgb() carries no alpha — its last channel is blue.
    if (/^rgba\([^)]*,\s*0(?:\.0+)?\s*\)$/i.test(s)) return true;
    return false;
}

/**
 * Pine `na` color (and fully-transparent colors) mean "hide this segment".
 * Detect them so the model carries no color rather than a bogus one.
 */
export function isVisibleColor(color: unknown): color is string {
    if (typeof color !== 'string') return false;
    const s = color.trim();
    if (!s) return false;
    const lower = s.toLowerCase();
    if (lower === 'na' || lower === 'nan') return false;
    if (isTransparentColor(s)) return false;
    return true;
}

/** Returns the color string if visible, else the fallback (default undefined). */
export function normColor(color: unknown, fallback?: string): string | undefined {
    return isVisibleColor(color) ? color.trim() : fallback;
}

/**
 * Fully transparent per-point override, emitted for bars whose evaluated Pine
 * color is `na`: the renderer draws nothing for that bar's segment while the
 * point itself survives (fills keep their anchor, values stay readable).
 */
export const INVISIBLE_COLOR = '#00000000';

/**
 * Normalize a text color for labels, boxes, table cells, and markers.
 * Visible colors pass through; `na` or omitted returns `undefined` so Vela
 * applies the default text color; explicit fully-transparent colors
 * (`color.new(c, 100)`, `color.rgb(…, 100)`) map to `INVISIBLE_COLOR` so
 * hidden text stays invisible instead of falling back to the theme default.
 */
export function normTextColor(color: unknown): string | undefined {
    if (isVisibleColor(color)) return color.trim();
    if (isTransparentColor(color)) return INVISIBLE_COLOR;
    return undefined;
}
