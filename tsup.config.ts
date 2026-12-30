import { defineConfig } from 'tsup';
import type { Plugin } from 'esbuild';
import { mkdir, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { bundleWorker, workerFilename } from './worker-bundle';

const inlineWorker = (): Plugin => ({
    name: 'inline-worker',
    setup(build) {
        const PREFIX = 'inline-worker:';
        build.onResolve({ filter: /^inline-worker:/ }, (args) => ({
            path: resolve(args.resolveDir, args.path.slice(PREFIX.length)),
            namespace: 'inline-worker',
        }));
        build.onLoad({ filter: /.*/, namespace: 'inline-worker' }, async (args) => {
            const code = await bundleWorker(args.path, true);
            // Only the library build cleans dist. Its ESM pass owns the one hosted copy.
            const { format, outdir } = build.initialOptions;
            if (format === 'esm' && outdir) {
                await mkdir(outdir, { recursive: true });
                await writeFile(resolve(outdir, workerFilename), code);
            }
            return { contents: `export default ${JSON.stringify(code)};`, loader: 'js', watchFiles: [args.path] };
        });
    },
});

/**
 * Maps `@luxalgo/vela*` imports onto the page global for the IIFE builds: the addon
 * script loads NEXT TO `vela.global.js` and shares its one Vela instance — bundling a
 * second Vela would duplicate the SDK registries, not just the bytes.
 */
const velaAsGlobal = (): Plugin => ({
    name: 'vela-as-global',
    setup(build) {
        build.onResolve({ filter: /^@luxalgo\/vela(\/|$)/ }, (args) => ({ path: args.path, namespace: 'vela-as-global' }));
        build.onLoad({ filter: /.*/, namespace: 'vela-as-global' }, () => ({ contents: 'module.exports = window.Vela;', loader: 'js' }));
    },
});

export default defineConfig([
    // Library build — ESM + CJS + types; Vela and pinets stay external (the peers).
    {
        name: 'lib',
        entry: { index: 'src/index.ts', klines: 'src/klines.ts' },
        format: ['esm', 'cjs'],
        dts: true,
        sourcemap: false,
        clean: true,
        treeshake: true,
        external: ['pinets', '@luxalgo/vela', /^@luxalgo\/vela\//],
        esbuildPlugins: [inlineWorker()],
    },
    // Browser globals — `window.VelaPinets`, pinets + the inlined worker bundled, in the
    // same dev/prod pair as Vela: `vela-pinets.global.js` readable, `.global.min.js` for CDN.
    {
        name: 'browser-dev',
        entry: { 'vela-pinets': 'src/browser.ts' },
        format: ['iife'],
        globalName: 'VelaPinets',
        platform: 'browser',
        sourcemap: false,
        clean: false,
        treeshake: true,
        minify: false,
        esbuildPlugins: [inlineWorker(), velaAsGlobal()],
    },
    {
        name: 'browser-min',
        entry: { 'vela-pinets': 'src/browser.ts' },
        format: ['iife'],
        globalName: 'VelaPinets',
        platform: 'browser',
        outExtension: () => ({ js: '.global.min.js' }),
        sourcemap: false,
        clean: false,
        treeshake: true,
        minify: true,
        esbuildPlugins: [inlineWorker(), velaAsGlobal()],
    },
]);
