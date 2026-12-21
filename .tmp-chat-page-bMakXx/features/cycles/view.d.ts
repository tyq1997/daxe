import type { CycleRecord } from './api.ts';
/** TAN-11022：当前/未来/历史分组，供视图与单测复用。 */
export declare function groupCycles(cycles: CycleRecord[]): {
    active: CycleRecord[];
    upcoming: CycleRecord[];
    history: CycleRecord[];
};
export declare function progressPercent(cycle: CycleRecord): number;
