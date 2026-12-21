import { createElement, useCallback, useState } from 'react';
import { ONBOARDING_STEPS, canAdvance, completeState, loadOnboardingState, nextState, prevState, saveOnboardingState, skipState, } from "./steps.js";
function defaultStorage() {
    try {
        return typeof localStorage === 'undefined' ? null : localStorage;
    }
    catch {
        return null;
    }
}
/**
 * 3 步首次启动向导（可跳过）。
 *
 * 步骤内容与进度逻辑在 steps.ts（纯函数、可单测）；这里只负责渲染与交互。
 */
export function OnboardingWizard({ initial, storage: storageProp, onClose, onFinish, onSkip, renderStep, }) {
    const storage = storageProp ?? defaultStorage();
    const [state, setState] = useState(() => initial ?? loadOnboardingState(storage));
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState(null);
    const commit = useCallback((next) => {
        setState(next);
        saveOnboardingState(storage, next);
    }, [storage]);
    const step = ONBOARDING_STEPS[state.step] ?? ONBOARDING_STEPS[0];
    const finish = useCallback(async () => {
        setBusy(true);
        setError(null);
        try {
            await onFinish?.();
            commit(completeState(state));
            onClose?.();
        }
        catch (cause) {
            setError(cause instanceof Error ? cause.message : '初始化失败，可跳过稍后再试');
        }
        finally {
            setBusy(false);
        }
    }, [commit, onClose, onFinish, state]);
    const skip = useCallback(() => {
        commit(skipState(state));
        onSkip?.();
        onClose?.();
    }, [commit, onClose, onSkip, state]);
    return createElement('div', { className: 'onboarding', role: 'dialog', 'aria-modal': 'true', 'data-testid': 'onboarding' }, createElement('div', { className: 'onboarding__backdrop' }), createElement('section', { className: 'onboarding__panel', 'data-step': step.id }, createElement('header', { className: 'onboarding__header' }, createElement('span', { className: 'onboarding__progress' }, `${state.step + 1} / ${ONBOARDING_STEPS.length}`), createElement('button', { type: 'button', className: 'onboarding__skip', onClick: skip }, '跳过')), createElement('ol', { className: 'onboarding__dots', 'aria-hidden': 'true' }, ...ONBOARDING_STEPS.map((item, index) => createElement('li', {
        key: item.id,
        className: index === state.step ? 'is-active' : index < state.step ? 'is-done' : '',
    }))), createElement('h2', { className: 'onboarding__title' }, step.title), createElement('p', { className: 'onboarding__desc' }, step.description), renderStep?.(step.id) ?? null, error ? createElement('p', { className: 'onboarding__error', role: 'alert' }, error) : null, createElement('div', { className: 'onboarding__actions' }, state.step > 0
        ? createElement('button', { type: 'button', disabled: busy, onClick: () => commit(prevState(state)) }, '上一步')
        : null, createElement('button', {
        type: 'button',
        className: 'onboarding__primary',
        disabled: busy,
        onClick: () => {
            if (!canAdvance(state))
                void finish();
            else
                commit(nextState(state));
        },
    }, busy ? '处理中…' : step.cta))));
}
//# sourceMappingURL=OnboardingWizard.js.map