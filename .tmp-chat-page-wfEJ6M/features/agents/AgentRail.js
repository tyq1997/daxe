import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
import { useCallback, useEffect, useMemo, useState } from 'react';
import { createApiClient } from "../../lib/api.js";
import { useAgentStatus } from "../../hooks/use-agent-status.js";
const STATUS_LABEL = {
    working: '工作中',
    idle: '空闲',
    offline: '离线',
    error: '异常',
    paused: '已暂停',
};
/** 右侧智能体栏：常驻显示状态，支持新增/改名/启停/删除，完整管理页走 #/agents。 */
export function AgentRail() {
    const client = useMemo(() => createApiClient(), []);
    const { items: statuses, counts, error: statusError } = useAgentStatus();
    const [agents, setAgents] = useState([]);
    const [error, setError] = useState('');
    const [busy, setBusy] = useState(false);
    const [selected, setSelected] = useState(() => typeof location === 'undefined'
        ? null
        : new URLSearchParams(location.hash.split('?')[1] ?? '').get('agent'));
    useEffect(() => {
        const sync = () => setSelected(new URLSearchParams(location.hash.split('?')[1] ?? '').get('agent'));
        window.addEventListener('hashchange', sync);
        return () => window.removeEventListener('hashchange', sync);
    }, []);
    const load = useCallback(async () => {
        try {
            const result = await client.get('/api/agents');
            setAgents(result.items ?? []);
            setError('');
        }
        catch (cause) {
            setError(cause instanceof Error ? cause.message : '加载智能体失败');
        }
    }, [client]);
    useEffect(() => {
        void load();
    }, [load]);
    const statusOf = (id) => statuses.find((item) => item.agentId === id)?.status ?? 'offline';
    // TAN-10996：不再展示假的「内置 agent 正在安装」条目；只显示用户添加/连接的 Agent。
    const visibleAgents = agents.filter((agent) => !(agent.name === 'DSH' && agent.adapterType === 'dsh'));
    const create = async () => {
        const name = prompt('新建智能体名称');
        if (!name?.trim())
            return;
        setBusy(true);
        try {
            await client.post('/api/agents', {
                name: name.trim(),
                presetKey: 'dsh',
                adapterType: 'dsh',
                command: 'dsh',
                args: ['--headless', '--json', '--prompt'],
                enabled: true,
            });
            await load();
        }
        catch (cause) {
            setError(cause instanceof Error ? cause.message : '创建失败');
        }
        finally {
            setBusy(false);
        }
    };
    const rename = async (agent) => {
        const name = prompt('修改智能体名称', agent.name);
        if (!name?.trim() || name.trim() === agent.name)
            return;
        setBusy(true);
        try {
            await client.patch(`/api/agents/${encodeURIComponent(agent.id)}`, { name: name.trim(), version: agent.version });
            await load();
        }
        catch (cause) {
            setError(cause instanceof Error ? cause.message : '保存失败');
        }
        finally {
            setBusy(false);
        }
    };
    const toggle = async (agent) => {
        setBusy(true);
        try {
            await client.post(`/api/agents/${encodeURIComponent(agent.id)}/enabled`, { enabled: !agent.enabled });
            await load();
        }
        catch (cause) {
            setError(cause instanceof Error ? cause.message : '切换失败');
        }
        finally {
            setBusy(false);
        }
    };
    const remove = async (agent) => {
        if (!confirm(`删除智能体「${agent.name}」？此操作不可撤销。`))
            return;
        setBusy(true);
        try {
            await client.delete(`/api/agents/${encodeURIComponent(agent.id)}`);
            await load();
        }
        catch (cause) {
            setError(cause instanceof Error ? cause.message : '删除失败');
        }
        finally {
            setBusy(false);
        }
    };
    return (_jsxs("aside", { className: "agent-rail", "data-testid": "agent-rail", "aria-label": "\u667A\u80FD\u4F53\u72B6\u6001", children: [_jsxs("header", { className: "agent-rail__head", children: [_jsxs("div", { children: [_jsx("h2", { children: "\u667A\u80FD\u4F53" }), _jsxs("p", { children: [visibleAgents.length, " \u4E2A \u00B7 \u5DE5\u4F5C\u4E2D ", counts.working, " \u00B7 \u7A7A\u95F2 ", counts.idle] })] }), _jsx("button", { type: "button", onClick: () => void create(), disabled: busy, title: "\u65B0\u5EFA\u667A\u80FD\u4F53", children: "\uFF0B" })] }), (error || statusError) && _jsx("p", { className: "agent-rail__error", children: error || statusError }), _jsxs("ul", { className: "agent-rail__list", children: [visibleAgents.map((agent) => {
                        const status = statusOf(agent.id);
                        return (_jsxs("li", { className: `agent-rail__item is-${status}${selected === agent.id ? ' is-active' : ''}`, role: "button", tabIndex: 0, onClick: () => {
                                location.hash = `#/chat?agent=${encodeURIComponent(agent.id)}`;
                            }, onKeyDown: (event) => {
                                if (event.key === 'Enter' || event.key === ' ') {
                                    event.preventDefault();
                                    location.hash = `#/chat?agent=${encodeURIComponent(agent.id)}`;
                                }
                            }, children: [_jsx("span", { className: "agent-rail__dot", "aria-hidden": "true" }), _jsxs("div", { className: "agent-rail__main", children: [_jsx("strong", { title: agent.name, children: agent.name }), _jsxs("span", { className: "agent-rail__meta", children: [STATUS_LABEL[status], " \u00B7 ", agent.adapterType] })] }), _jsxs("div", { className: "agent-rail__actions", onClick: (event) => event.stopPropagation(), children: [_jsx("button", { type: "button", title: "\u6539\u540D", onClick: () => void rename(agent), children: "\u6539\u540D" }), _jsx("button", { type: "button", title: agent.enabled ? '停用' : '启用', onClick: () => void toggle(agent), children: agent.enabled ? '停' : '启' }), _jsx("button", { type: "button", title: "\u5220\u9664", onClick: () => void remove(agent), children: "\u5220" })] })] }, agent.id));
                    }), visibleAgents.length === 0 && (_jsxs("li", { className: "agent-rail__empty", children: [_jsx("span", { children: "\u8FD8\u6CA1\u6709\u667A\u80FD\u4F53" }), _jsx("a", { href: "#/agents", "data-testid": "agent-rail-add", children: "\u6DFB\u52A0 / \u8FDE\u63A5 Agent \u2192" })] }))] }), _jsx("footer", { className: "agent-rail__foot", children: _jsx("a", { href: "#/agents", children: "\u667A\u80FD\u4F53\u7BA1\u7406" }) })] }));
}
//# sourceMappingURL=AgentRail.js.map