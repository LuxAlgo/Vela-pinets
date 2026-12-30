import { build } from 'esbuild';

export const workerFilename = 'vela.pinets-worker.global.js';

// Both the hosted file and the Blob must run without access to the page's module graph.
export async function bundleWorker(entry: string, minify: boolean): Promise<string> {
    const result = await build({
        entryPoints: [entry],
        bundle: true,
        write: false,
        format: 'iife',
        platform: 'browser',
        minify,
        sourcemap: false,
        target: 'es2020',
    });
    const code = result.outputFiles[0]?.text;
    if (!code) throw new Error('Empty Pine worker bundle');
    return code;
}
