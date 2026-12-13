import { describe, it, expect } from 'vitest';
import { indicatorFor, normalizeInputOverrides, preparePine } from '../src/pinets/runtime';
import type { InputSchema } from '@luxalgo/vela/plugin';

describe('normalizeInputOverrides — TradingView namespace-prefixed option coercion', () => {
    it('strips namespace prefixes like line.style_dashed when the bare constant is in options', () => {
        const schemas: InputSchema[] = [
            { key: 'cegaplinetype', title: 'Line Type', type: 'string', defval: 'style_dashed', options: ['style_dashed', 'style_dotted', 'style_solid'] },
            { key: 'sz', title: 'Size', type: 'string', defval: 'small', options: ['tiny', 'small', 'normal'] },
            { key: 'custom', title: 'Custom', type: 'string', defval: 'foo.bar', options: ['foo.bar', 'baz'] },
        ];
        const out = normalizeInputOverrides(
            { cegaplinetype: 'line.style_dashed', sz: 'size.small', custom: 'foo.bar', invalid: 'line.nonexistent' },
            schemas,
        );
        expect(out).toEqual({
            cegaplinetype: 'style_dashed',
            sz: 'small',
            custom: 'foo.bar',
            invalid: 'line.nonexistent',
        });
    });

    it('lets indicatorFor construct PineTS Indicator without throwing on saved line.style_dashed inputs', () => {
        const src = `//@version=6
indicator("Style Test", overlay=true)
ceStyle = input.string(line.style_dotted, "Style", options=[line.style_dotted, line.style_solid, line.style_dashed])
plot(close)
`;
        const prepared = preparePine(src, 'style-1');
        expect(() => indicatorFor({}, src, { ceStyle: 'line.style_dashed' }, {}, prepared.inputs)).not.toThrow();
    });
});
