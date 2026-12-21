/** 首次启动引导的纯逻辑（TAN-9868）：3 步、可跳过、可回退、状态持久化。 */
export const ONBOARDING_STEPS = [
    {
        id: 'workspace',
        title: '选择工作目录',
        description: '智能体在本机执行任务时使用这个目录作为工作区，可随时在设置里修改。',
        cta: '继续',
    },
    {
        id: 'agent',
        title: '接入一个智能体',
        description: '选一个已安装的 CLI（DSH / Codex / Claude…），或在设置里注册自定义命令。',
        cta: '继续',
    },
    {
        id: 'copilot',
        title: '试用对话副驾',
        description: '在右侧对话坞里用自然语言操作事项；写操作会先请求你确认。',
        cta: '完成',
    },
];
export const ONBOARDING_STORAGE_KEY = 'daex.onboarding.v1';
export const DEFAULT_STATE = {
    completed: false,
    skipped: false,
    step: 0,
    updatedAt: '1970-01-01T00:00:00.000Z',
};
export function loadOnboardingState(storage, now = () => new Date()) {
    if (!storage)
        return { ...DEFAULT_STATE, updatedAt: now().toISOString() };
    try {
        const raw = storage.getItem(ONBOARDING_STORAGE_KEY);
        if (!raw)
            return { ...DEFAULT_STATE, updatedAt: now().toISOString() };
        const parsed = JSON.parse(raw);
        const step = Number.isInteger(parsed.step) ? Math.max(0, Math.min(ONBOARDING_STEPS.length - 1, parsed.step)) : 0;
        return {
            completed: parsed.completed === true,
            skipped: parsed.skipped === true,
            step,
            updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : now().toISOString(),
        };
    }
    catch {
        return { ...DEFAULT_STATE, updatedAt: now().toISOString() };
    }
}
export function saveOnboardingState(storage, state) {
    if (!storage)
        return;
    try {
        storage.setItem(ONBOARDING_STORAGE_KEY, JSON.stringify(state));
    }
    catch {
        // 隐私模式/配额满：忽略，不影响使用
    }
}
/** 是否应该自动弹引导：没有项目且没完成/没跳过。 */
export function shouldAutoOpen(state, projectCount) {
    if (state.completed || state.skipped)
        return false;
    return projectCount === 0;
}
export function canAdvance(state) {
    return state.step < ONBOARDING_STEPS.length - 1;
}
export function nextState(state, now = () => new Date()) {
    if (!canAdvance(state)) {
        return { ...state, completed: true, step: ONBOARDING_STEPS.length - 1, updatedAt: now().toISOString() };
    }
    return { ...state, step: state.step + 1, updatedAt: now().toISOString() };
}
export function prevState(state, now = () => new Date()) {
    return { ...state, step: Math.max(0, state.step - 1), updatedAt: now().toISOString() };
}
/** 跳过：标记 skipped，不影响正常使用（验收 3）。 */
export function skipState(state, now = () => new Date()) {
    return { ...state, skipped: true, updatedAt: now().toISOString() };
}
/** 完成：标记 completed（示例数据是否写入由调用方决定）。 */
export function completeState(state, now = () => new Date()) {
    return {
        ...state,
        completed: true,
        step: ONBOARDING_STEPS.length - 1,
        updatedAt: now().toISOString(),
    };
}
//# sourceMappingURL=steps.js.map