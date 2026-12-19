import { createElement, useCallback, useId, useState, type ReactElement } from 'react';
import type { AgentStepNavigation } from './AgentStep.tsx';
export { AgentOnboardingWizard, type AgentOnboardingWizardProps } from './AgentOnboardingWizard.tsx';
import {
  ONBOARDING_STEPS,
  DEFAULT_STATE,
  canAdvance,
  completeState,
  loadOnboardingState,
  nextState,
  prevState,
  saveOnboardingState,
  skipState,
  type OnboardingState,
  type OnboardingStorage,
} from './steps.ts';

export interface OnboardingWizardProps {
  hasTeam: boolean;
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
  renderAgent?: (navigation: AgentStepNavigation) => ReactElement;
}

function defaultStorage(): OnboardingStorage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

/**
 * 首次启动向导。创建团队后可以跳过剩余步骤。
 *
 * 步骤内容与进度逻辑在 steps.ts（纯函数、可单测）；这里只负责渲染与交互。
 */
export function OnboardingWizard({
  hasTeam,
  initial,
  storage: storageProp,
  onClose,
  onFinish,
  onSkip,
  renderStep,
  renderAgent,
}: OnboardingWizardProps): ReactElement {
  const agentFormId = useId();
  const storage = storageProp ?? defaultStorage();
  const [stored, setState] = useState<OnboardingState>(() =>
    hasTeam ? (initial ?? loadOnboardingState(storage)) : { ...DEFAULT_STATE });
  const state = hasTeam ? stored : DEFAULT_STATE;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const commit = useCallback(
    (next: OnboardingState) => {
      setState(next);
      saveOnboardingState(storage, next);
    },
    [storage],
  );

  const step = ONBOARDING_STEPS[state.step] ?? ONBOARDING_STEPS[0]!;
  const agentForm = step.id === 'agent' && renderAgent;

  const finish = useCallback(async () => {
    setBusy(true);
    setError(null);
    try {
      await onFinish?.();
      commit(completeState(state));
      onClose?.();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '初始化失败，可跳过稍后再试');
    } finally {
      setBusy(false);
    }
  }, [commit, onClose, onFinish, state]);

  const skip = useCallback(() => {
    if (!hasTeam) return;
    commit(skipState(state));
    onSkip?.();
    onClose?.();
  }, [commit, hasTeam, onClose, onSkip, state]);

  return createElement(
    'div',
    { className: 'onboarding', role: 'dialog', 'aria-modal': 'true', 'data-testid': 'onboarding' },
    createElement('div', { className: 'onboarding__backdrop' }),
    createElement(
      'section',
      { className: 'onboarding__panel', 'data-step': step.id },
      createElement(
        'header',
        { className: 'onboarding__header' },
        createElement('span', { className: 'onboarding__progress' }, `${state.step + 1} / ${ONBOARDING_STEPS.length}`),
        hasTeam ? createElement('button', { type: 'button', className: 'onboarding__skip', disabled: busy, onClick: skip }, '跳过') : null,
      ),
      createElement(
        'ol',
        { className: 'onboarding__dots', 'aria-hidden': 'true' },
        ...ONBOARDING_STEPS.map((item, index) =>
          createElement('li', {
            key: item.id,
            className: index === state.step ? 'is-active' : index < state.step ? 'is-done' : '',
          }),
        ),
      ),
      createElement('h2', { className: 'onboarding__title' }, step.title),
      createElement('p', { className: 'onboarding__desc' }, step.description),
      agentForm ? agentForm({ formId: agentFormId, advance: () => commit(nextState(state)), setBusy }) : renderStep?.(step.id) ?? null,
      error ? createElement('p', { className: 'onboarding__error', role: 'alert' }, error) : null,
      createElement(
        'div',
        { className: 'onboarding__actions' },
        state.step > 0
          ? createElement(
              'button',
              { type: 'button', disabled: busy, onClick: () => commit(prevState(state)) },
              '上一步',
            )
          : null,
        createElement(
          'button',
          {
            key: step.id,
            type: agentForm ? 'submit' : 'button',
            form: agentForm ? agentFormId : undefined,
            className: 'onboarding__primary',
            disabled: busy || !hasTeam,
            onClick: agentForm ? undefined : () => {
              if (!hasTeam) return;
              if (!canAdvance(state)) void finish();
              else commit(nextState(state));
            },
          },
          busy ? '处理中…' : step.cta,
        ),
      ),
    ),
  );
}
