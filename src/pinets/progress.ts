import type { ExecutionHandlers } from '@luxalgo/vela/plugin';

export interface PineProgress {
    runId: number;
    phase: 'running' | 'complete';
    completed?: number;
    total?: number;
}

/** Run events for one indicator, identified by Vela's instance ID. */
export type PineProgressListener = (instanceId: string, progress: PineProgress) => void;

export type PineExecutionHandlers = ExecutionHandlers & {
    onProgress?(progress: PineProgress): void;
};

/** Tracks the current run so a superseded run cannot report completion. */
export function progressReporter(onProgress?: (progress: PineProgress) => void): {
    start(total?: number): number;
    update(runId: number, completed: number, total: number): void;
    finish(runId: number): void;
    stop(): void;
} {
    let current = 0;
    let active = false;
    let stopped = false;
    return {
        start: (total) => {
            const runId = ++current;
            active = true;
            if (!stopped) onProgress?.({
                runId, phase: 'running',
                ...(total !== undefined && total > 0 ? { completed: 0, total } : {}),
            });
            return runId;
        },
        update: (runId, completed, total) => {
            if (stopped || !active || runId !== current || total <= 0 || completed < 0 || completed >= total) return;
            onProgress?.({ runId, phase: 'running', completed, total });
        },
        finish: (runId) => {
            if (stopped || !active || runId !== current) return;
            active = false;
            onProgress?.({ runId, phase: 'complete' });
        },
        stop: () => {
            stopped = true;
            active = false;
        },
    };
}
