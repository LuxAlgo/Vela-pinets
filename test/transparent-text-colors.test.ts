import { describe, it, expect } from 'vitest';
import { INVISIBLE_COLOR, isTransparentColor, normTextColor } from '../src/pinets/colors';
import { indicatorFor, runPineStatic, preparePine } from '../src/pinets/runtime';
import type { OHLCV, IndicatorModel } from '@luxalgo/vela/plugin';

const SOURCE = `//@version=5
indicator("transparent text colors", overlay=true)
if barstate.islast
    label.new(bar_index, high, "TEXT transp. 100", color=color.blue, textcolor=color.new(color.white, 100))
    label.new(bar_index - 1, high, "RGB transp. 100", color=color.blue, textcolor=color.rgb(255, 255, 255, 100))
    label.new(bar_index - 2, high, "TEXT transp. 50", color=color.blue, textcolor=color.new(color.white, 50))
    label.new(bar_index - 3, high, "BG transp. 100", color=color.new(color.red, 100), textcolor=color.white)
    label.new(bar_index - 4, high, "TEXT na", color=color.blue, textcolor=na)
    label.new(bar_index - 5, high, "TEXT default", color=color.blue)
    box.new(bar_index - 6, high, bar_index - 2, low, text="BOX text transp. 100", text_color=color.new(color.white, 100), bgcolor=color.new(color.blue, 70))
    box.new(bar_index - 6, high, bar_index - 2, low, text="BOX text na", text_color=na, bgcolor=color.blue)
    var t = table.new(position.top_right, 1, 2)
    table.cell(t, 0, 0, "CELL transp. 100", text_color=color.new(color.white, 100))
    table.cell(t, 0, 1, "CELL transp. 50", text_color=color.new(color.white, 50))
    line.new(bar_index - 6, high, bar_index, high, color=color.new(color.yellow, 100))
plotshape(barstate.islast, "ps_t100", text="PS transp. 100", color=color.blue, textcolor=color.new(color.white, 100))
plotshape(barstate.islast, "ps_na", text="PS na", color=color.blue, textcolor=na)
`;

function makeBars(n: number): OHLCV[] {
    return Array.from({ length: n }, (_, i) => ({
        time: 1_700_000_000_000 + i * 60_000,
        open: 100 + i,
        high: 105 + i,
        low: 95 + i,
        close: 102 + i,
        volume: 10,
    }));
}

async function runModel(): Promise<IndicatorModel> {
    const prepared = preparePine(SOURCE, 'transp-text-1');
    const res = await runPineStatic({
        ind: indicatorFor({}, SOURCE, {}),
        bars: makeBars(15),
        market: { symbol: 'TEST', timeframe: '60' },
        visibleRange: undefined,
        prepared,
        instanceId: 'transp-text-1',
        inputs: {},
        fetchSeries: undefined,
    });
    return res.model!;
}

describe('fully transparent text colors (real PineTS run)', () => {
    it('maps fully transparent label textcolor to INVISIBLE_COLOR while keeping na/omitted undefined', async () => {
        const model = await runModel();
        const byText = (txt: string) => model.labels?.find((l) => l.text === txt);

        const hexTransp = byText('TEXT transp. 100');
        expect(hexTransp?.noFill).toBe(false);
        expect(hexTransp?.textColor).toBe(INVISIBLE_COLOR);

        const rgbTransp = byText('RGB transp. 100');
        expect(rgbTransp?.noFill).toBe(false);
        expect(rgbTransp?.textColor).toBe(INVISIBLE_COLOR);

        const semiTransp = byText('TEXT transp. 50');
        expect(semiTransp?.textColor).toMatch(/^#ffffff80$/i);

        const bgTransp = byText('BG transp. 100');
        expect(bgTransp?.noFill).toBe(true);
        expect(bgTransp?.textColor).toMatch(/^#ffffff$/i);

        expect(byText('TEXT na')?.textColor).toBeUndefined();
        expect(byText('TEXT default')?.textColor).toBeUndefined();
    });

    it('maps fully transparent box text_color to INVISIBLE_COLOR while keeping na undefined', async () => {
        const model = await runModel();
        const byText = (txt: string) => model.boxes?.find((b) => b.text === txt);

        expect(byText('BOX text transp. 100')?.textColor).toBe(INVISIBLE_COLOR);
        expect(byText('BOX text na')?.textColor).toBeUndefined();
    });

    it('maps fully transparent table cell text_color to INVISIBLE_COLOR', async () => {
        const model = await runModel();
        const table = model.tables?.[0];
        expect(table).toBeDefined();
        expect(table?.cells[0]?.[0]?.textColor).toBe(INVISIBLE_COLOR);
        expect(table?.cells[1]?.[0]?.textColor).toMatch(/^#ffffff80$/i);
    });

    it('maps fully transparent plotshape textcolor to INVISIBLE_COLOR while keeping na undefined', async () => {
        const model = await runModel();
        const byText = (txt: string) => model.labels?.find((l) => l.text === txt);

        expect(byText('PS transp. 100')?.textColor).toBe(INVISIBLE_COLOR);
        expect(byText('PS na')?.textColor).toBeUndefined();
    });

    it('keeps fully transparent lines invisible', async () => {
        const model = await runModel();
        expect(model.lines?.[0]?.invisible).toBe(true);
    });
});

describe('normTextColor unit checks', () => {
    it.each([
        '#FFFFFF00',
        '#00000000',
        '#fff0',
        'rgba(255, 255, 255, 0)',
        'rgba(0,0,0,0.00)',
        'transparent',
    ])('maps fully transparent %s to INVISIBLE_COLOR', (c) => {
        expect(isTransparentColor(c)).toBe(true);
        expect(normTextColor(c)).toBe(INVISIBLE_COLOR);
    });

    it.each([undefined, null, NaN, '', 'na', 'NA', 'nan'])('maps missing/na %s to undefined', (c) => {
        expect(isTransparentColor(c)).toBe(false);
        expect(normTextColor(c)).toBeUndefined();
    });

    it.each(['#FFFFFF', '#FFFFFF80', 'rgb(255, 0, 0)', 'rgba(255, 255, 255, 0.5)'])('preserves visible color %s', (c) => {
        expect(isTransparentColor(c)).toBe(false);
        expect(normTextColor(c)).toBe(c);
    });
});
