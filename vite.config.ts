import { defineConfig } from 'vite';
import { dirname, resolve } from 'node:path';
import { bundleWorker, workerFilename } from './worker-bundle';

/**
 * Playground server: `npm run playground` serves playground/ with the ENGINE imported
 * straight from src/ (HMR) and Vela consumed as the built package (`file:../Vela`,
 * dist through its exports map — rebuild Vela there to see a Vela change here). Port
 * 5192 (Vela OS uses 5190, Vela-pro 5191).
 *
 * The `inline-worker:` scheme is resolved FOR REAL here (same semantics as the tsup
 * plugin): the worker entry is bundled into a self-contained IIFE string, so
 * `PineWorkerEngine` is fully functional and the worker path can be exercised end to
 * end. (vitest keeps its empty stub; unit tests inject fake workers instead.)
 */
export default defineConfig({
    root: 'playground',
    server: { port: 5192, strictPort: true },
    plugins: [
        {
            name: 'inline-worker',
            configureServer(server) {
                server.middlewares.use(`/${workerFilename}`, (_req, res, next) => {
                    bundleWorker(resolve('src/pinets-worker/worker.ts'), false).then((code) => {
                        res.setHeader('Content-Type', 'text/javascript');
                        res.end(code);
                    }, next);
                });
            },
            resolveId(id: string, importer?: string) {
                if (!id.startsWith('inline-worker:')) return undefined;
                const entry = resolve(dirname(importer ?? ''), id.slice('inline-worker:'.length));
                return `\0inline-worker\0${entry}`;
            },
            async load(id: string) {
                if (!id.startsWith('\0inline-worker\0')) return undefined;
                const entry = id.slice('\0inline-worker\0'.length);
                this.addWatchFile(entry);
                return `export default ${JSON.stringify(await bundleWorker(entry, false))};`;
            },
        },
    ],
});
