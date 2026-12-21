import { createElement, useMemo } from 'react';
/** 纯展示面板（.ts + createElement，便于 Node 直接渲染测试）。 */
export function ProjectAgentsPanel(props) {
    const { state, options, previewCount = 0, busy = false, notice } = props;
    const memberIds = useMemo(() => new Set(state.agents.map((item) => item.agentId)), [state.agents]);
    return createElement('section', { className: 'project-agents', 'data-testid': 'project-agents' }, createElement('header', { className: 'project-agents__head' }, createElement('h2', null, '项目智能体'), createElement('label', { className: 'project-agents__auto' }, createElement('input', {
        type: 'checkbox',
        checked: state.autoAssignNewIssues,
        onChange: (event) => props.onToggleAuto?.(event.target.checked),
    }), '新建事项自动继承默认智能体')), createElement('div', { className: 'project-agents__default' }, createElement('label', null, '默认智能体', createElement('select', {
        value: state.defaultAgentId ?? '',
        onChange: (event) => props.onToggleDefault?.(event.target.value || null),
    }, createElement('option', { value: '' }, '未设置'), ...state.agents.map((agent) => createElement('option', { key: agent.agentId, value: agent.agentId }, agent.name))))), createElement('ul', { className: 'project-agents__pool' }, ...options.map((agent) => createElement('li', { key: agent.id, className: memberIds.has(agent.id) ? 'is-member' : '' }, createElement('label', null, createElement('input', {
        type: 'checkbox',
        checked: memberIds.has(agent.id),
        onChange: () => props.onToggleMember?.(agent.id),
    }), createElement('span', { className: 'agent-avatar', 'data-status': agent.status }), agent.name, createElement('span', { className: 'agent-status' }, agent.enabled ? agent.status : 'disabled'), createElement('span', { className: 'agent-runs' }, `运行中 ${state.agents.find((item) => item.agentId === agent.id)?.activeRuns ?? 0}`))))), createElement('div', { className: 'project-agents__batch' }, createElement('button', { type: 'button', onClick: props.onPreview, disabled: busy || !state.defaultAgentId }, '预览批量指派'), createElement('button', { type: 'button', onClick: props.onAssign, disabled: busy || !state.defaultAgentId }, '指派给默认智能体'), createElement('span', { 'data-testid': 'batch-preview' }, `未指派事项：${previewCount}`)), notice ? createElement('p', { className: 'project-agents__notice' }, notice) : null);
}
//# sourceMappingURL=ProjectAgentsPanel.js.map