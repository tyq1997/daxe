import { type ReactElement } from 'react';
import { type OnboardingState, type OnboardingStorage } from './steps.ts';
export interface OnboardingWizardProps {
    /** 初始状态（缺省从 localStorage 读）。 */
    initial?: OnboardingState;
    storage?: OnboardingStorage;
    onClose?: () => void;
    /** 完成时调用（例如写入示例数据）。 */
    onFinish?: () => void | Promise<void>;
    /** 跳过（不写入示例数据）。 */
    onSkip?: () => void;
    /** 每步的额外内容（如目录选择器）；缺省只显示说明。 */
    renderStep?: (stepId: string) => ReactElement | null;
}
/**
 * 3 步首次启动向导（可跳过）。
 *
 * 步骤内容与进度逻辑在 steps.ts（纯函数、可单测）；这里只负责渲染与交互。
 */
export declare function OnboardingWizard({ initial, storage: storageProp, onClose, onFinish, onSkip, renderStep, }: OnboardingWizardProps): ReactElement;
