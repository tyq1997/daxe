/** 首次启动引导的纯逻辑（TAN-9868）：可跳过、可回退、状态持久化。 */

export type OnboardingStepId = 'team' | 'workspace' | 'agent';

export interface OnboardingStep {
  id: OnboardingStepId;
  title: string;
  description: string;
  /** 主按钮文案。 */
  cta: string;
}

export const ONBOARDING_STEPS: OnboardingStep[] = [
  {
    id: 'team',
    title: '创建你的第一个团队',
    description: '创建团队后才能继续。团队标识将用于生成事项编号。',
    cta: '继续',
  },
  {
    id: 'agent',
    title: '接入一个智能体',
    description: '从本机已安装的智能体中选择，也可以稍后再接入。',
    cta: '继续',
  },
  {
    id: 'workspace',
    title: '选择工作目录',
    description: '可选。需要智能体在指定目录执行任务时，可以在这里设置。',
    cta: '完成',
  },
];

export const ONBOARDING_STORAGE_KEY = 'daex.onboarding.v1';

export interface OnboardingState {
  completed: boolean;
  skipped: boolean;
  /** 已完成到第几步（0 基）。 */
  step: number;
  updatedAt: string;
}

export interface OnboardingStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export const DEFAULT_STATE: OnboardingState = {
  completed: false,
  skipped: false,
  step: 0,
  updatedAt: '1970-01-01T00:00:00.000Z',
};

export function loadOnboardingState(
  storage: OnboardingStorage | null,
  now: () => Date = () => new Date(),
): OnboardingState {
  if (!storage) return { ...DEFAULT_STATE, updatedAt: now().toISOString() };
  try {
    const raw = storage.getItem(ONBOARDING_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_STATE, updatedAt: now().toISOString() };
    const parsed = JSON.parse(raw) as Partial<OnboardingState>;
    const step = Number.isInteger(parsed.step) ? Math.max(0, Math.min(ONBOARDING_STEPS.length - 1, parsed.step as number)) : 0;
    return {
      completed: parsed.completed === true,
      skipped: parsed.skipped === true,
      step,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : now().toISOString(),
    };
  } catch {
    return { ...DEFAULT_STATE, updatedAt: now().toISOString() };
  }
}

export function saveOnboardingState(
  storage: OnboardingStorage | null,
  state: OnboardingState,
): void {
  if (!storage) return;
  try {
    storage.setItem(ONBOARDING_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // 隐私模式/配额满：忽略，不影响使用
  }
}

/** 是否应该自动弹引导：没有项目且没完成/没跳过。 */
export function shouldAutoOpen(state: OnboardingState, projectCount: number): boolean {
  if (state.completed || state.skipped) return false;
  return projectCount === 0;
}

export function canAdvance(state: OnboardingState): boolean {
  return state.step < ONBOARDING_STEPS.length - 1;
}

export function nextState(state: OnboardingState, now: () => Date = () => new Date()): OnboardingState {
  if (!canAdvance(state)) {
    return { ...state, completed: true, step: ONBOARDING_STEPS.length - 1, updatedAt: now().toISOString() };
  }
  return { ...state, step: state.step + 1, updatedAt: now().toISOString() };
}

export function prevState(state: OnboardingState, now: () => Date = () => new Date()): OnboardingState {
  return { ...state, step: Math.max(0, state.step - 1), updatedAt: now().toISOString() };
}

/** 跳过：标记 skipped，不影响正常使用（验收 3）。 */
export function skipState(state: OnboardingState, now: () => Date = () => new Date()): OnboardingState {
  return { ...state, skipped: true, updatedAt: now().toISOString() };
}

/** 完成：标记 completed（示例数据是否写入由调用方决定）。 */
export function completeState(state: OnboardingState, now: () => Date = () => new Date()): OnboardingState {
  return {
    ...state,
    completed: true,
    step: ONBOARDING_STEPS.length - 1,
    updatedAt: now().toISOString(),
  };
}
