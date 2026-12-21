import type { ReactElement } from 'react';
import type { RunView } from './api.ts';
export interface RunListProps {
    runs: readonly RunView[];
    selectedId?: string | null;
    onSelect?: (runId: string) => void;
}
/** 运行列表：状态、耗时、token、issue 关联。 */
export declare function RunList({ runs, selectedId, onSelect }: RunListProps): ReactElement;
