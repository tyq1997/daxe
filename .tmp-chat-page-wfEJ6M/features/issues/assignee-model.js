/** AssigneePicker 的纯逻辑（.ts 便于 node 单测；.tsx 组件引用并再导出）。 */
const STATUS_LABEL = {
    idle: '空闲',
    working: '工作中',
    offline: '离线',
    error: '异常',
    paused: '禁用',
};
/** 不可选：禁用（paused/disabled）或离线。异常（error）仍可选，由使用方决定。 */
export function isAgentUnavailable(agent) {
    if (agent.enabled === false)
        return true;
    return agent.status === 'paused' || (agent.status === 'offline' && !agent.acceptsOfflineAssignment);
}
export function statusLabel(status) {
    return STATUS_LABEL[status] ?? status;
}
/** 头像文字：取前两个词首字母 / 中文前两字。 */
export function initials(name) {
    const trimmed = name.trim();
    if (!trimmed)
        return '?';
    const parts = trimmed.split(/\s+/);
    if (parts.length >= 2)
        return `${parts[0][0] ?? ''}${parts[1][0] ?? ''}`.toUpperCase();
    return [...trimmed].slice(0, 2).join('').toUpperCase();
}
/** 头像底色：按 id 稳定取色。 */
export function avatarColor(id) {
    const palette = ['#5E6AD2', '#27AE60', '#EB5757', '#F2994A', '#9B51E0', '#2D9CDB'];
    let hash = 0;
    for (const char of id)
        hash = (hash * 31 + char.charCodeAt(0)) % 997;
    return palette[hash % palette.length];
}
/** 默认加载器：/api/agents/status → AgentOption[]（DB status online/busy 映射为 runtime 状态）。 */
export async function loadAgentsFromApi(fetchImpl = fetch) {
    // 真实浏览器里 /api/agents/status 需要 x-daex-token；token 存在 localStorage['daex.token']。
    const token = (() => {
        try {
            return globalThis.localStorage?.getItem('daex.token') ?? '';
        }
        catch {
            return '';
        }
    })();
    const response = await fetchImpl('/api/agents/status', {
        headers: {
            accept: 'application/json',
            ...(token ? { 'x-daex-token': token } : {}),
        },
    });
    if (!response.ok)
        throw new Error(`加载智能体失败（HTTP ${response.status}）`);
    const body = (await response.json());
    return (body.items ?? []).map((item) => ({
        id: item.agentId ?? '',
        name: item.name ?? item.agentId ?? '未命名',
        status: item.status ?? 'offline',
        enabled: item.enabled !== false,
        ...(item.teamId !== undefined ? { teamId: item.teamId } : {}),
        ...(item.adapterType === 'external' ? { acceptsOfflineAssignment: true } : {}),
        source: item.adapterType === 'external' ? 'remote' : 'team',
    }));
}
//# sourceMappingURL=assignee-model.js.map