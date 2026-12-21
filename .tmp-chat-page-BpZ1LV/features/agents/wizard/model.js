/** 建 Agent 向导状态机（TAN-9895）：纯逻辑，便于单测。 */
/** 各 Agent 的真实可执行命令/探测参数（与服务端 AGENT_PRESETS 对齐）。 */
export const AGENT_COMMANDS = {
    dsh: { command: 'dsh', args: ['--headless', '--json', '--prompt'], detectArgs: ['--version'] },
    codex: { command: 'codex', args: ['exec', '--json', '-'], detectArgs: ['--version'] },
    claude: { command: 'claude', args: ['-p'], detectArgs: ['--version'] },
    gemini: { command: 'gemini', args: [], detectArgs: ['--version'] },
    workbuddy: { command: 'workbuddy', args: [], detectArgs: ['--version'] },
};
export const AGENT_TYPES = [
    { key: 'dsh', label: 'DSH（内置）' },
    { key: 'codex', label: 'Codex' },
    { key: 'claude', label: 'Claude' },
    { key: 'gemini', label: 'Gemini' },
    { key: 'coze', label: '扣子 Coze（API）', apiType: true },
    { key: 'workbuddy', label: 'WorkBuddy' },
];
export function initialState(input = {}) {
    return {
        step: 'mode',
        mode: 'local',
        deviceId: '',
        deviceName: '',
        existing: null,
        agentType: 'dsh',
        name: '',
        serverUrl: input.serverUrl ?? '',
        token: '',
        botId: '',
        probe: [],
        error: '',
    };
}
export function stepsOf(state) {
    return state.mode === 'local'
        ? ['mode', 'origin', 'type', 'probe', 'config', 'done']
        : ['mode', 'device', 'origin', 'type', 'probe', 'config', 'done'];
}
export function canGoNext(state) {
    switch (state.step) {
        case 'mode':
            return state.mode === 'local' || state.deviceId !== '';
        case 'device':
            return state.deviceId !== '';
        case 'origin':
            return state.existing !== null;
        case 'type':
            return AGENT_TYPES.some((item) => item.key === state.agentType);
        case 'probe':
            return true;
        case 'config': {
            if (!state.name.trim())
                return false;
            if (state.agentType === 'coze')
                return state.token.trim() !== '' && state.botId.trim() !== '';
            return true;
        }
        default:
            return false;
    }
}
export function nextStep(state) {
    if (!canGoNext(state))
        return { ...state, error: '请先完成当前步骤必填项' };
    const steps = stepsOf(state);
    const index = steps.indexOf(state.step);
    const step = steps[Math.min(index + 1, steps.length - 1)];
    return { ...state, step, error: '' };
}
export function prevStep(state) {
    const steps = stepsOf(state);
    const index = steps.indexOf(state.step);
    const step = steps[Math.max(index - 1, 0)];
    return { ...state, step, error: '' };
}
/** 提交给 POST /api/agents 的载荷（与 AgentForm 的 adapterType 对齐）。 */
export function buildCreatePayload(state) {
    if (!state.name.trim())
        throw new Error('name 不能为空');
    if (state.agentType === 'coze') {
        // 扣子凭据必须走密钥保险库（M9），当前不提供明文 env 落库的创建路径
        throw new Error('扣子 Coze 暂未开放：请先在密钥保险库配置 token/botId（或使用 API 接入）');
    }
    const base = {
        name: state.name.trim(),
        adapterType: state.agentType,
        presetKey: state.agentType,
        enabled: true,
        ...(state.mode === 'remote' ? { deviceId: state.deviceId } : {}),
    };
    const preset = AGENT_COMMANDS[state.agentType];
    return {
        ...base,
        command: preset.command,
        args: preset.args,
        detectArgs: preset.detectArgs,
    };
}
/** 本机探测请求：真实执行 detectArgs（服务端 POST /api/agents/detect）。 */
export function detectRequest(state) {
    if (state.agentType === 'coze') {
        throw new Error('扣子为 HTTP 型 Agent，无需本机探测');
    }
    const preset = AGENT_COMMANDS[state.agentType];
    return { command: preset.command, args: preset.detectArgs };
}
/** 探测结果摘要（步骤 5 展示）。 */
export function probeSummary(probe) {
    if (probe.length === 0)
        return '尚未探测';
    const ok = probe.filter((item) => item.status === 'ok').length;
    return `${ok}/${probe.length} 个 Agent 可用`;
}
export function probeBadge(item) {
    if (item.status === 'ok')
        return item.version ? `可用 ${item.version}` : '可用';
    if (item.status === 'logged-out')
        return '未登录';
    if (item.status === 'missing')
        return '未安装';
    if (item.status === 'timeout')
        return '探测超时';
    return '异常';
}
//# sourceMappingURL=model.js.map