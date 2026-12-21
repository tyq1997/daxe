import { type ReactElement } from 'react';
export interface EmptyStateProps {
    title?: string;
    description?: string;
    actionLabel?: string;
    onAction?: () => void;
    /** 重置演示数据（二次确认由调用方负责）。 */
    onReset?: () => void;
    /** 插画风格：列表为空 / 无搜索结果 / 首次启动。 */
    kind?: 'first-run' | 'no-results' | 'empty';
}
/** 空态插画 + 行动按钮（TAN-9868 交付物之一；纯 SVG，不依赖图片资源）。 */
export declare function EmptyState({ title, description, actionLabel, onAction, onReset, kind, }: EmptyStateProps): ReactElement;
