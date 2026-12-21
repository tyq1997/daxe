import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
import { useCallback, useEffect, useMemo, useState } from 'react';
import { createApiClient } from "../../lib/api.js";
import { useAgentStatus } from "../../hooks/use-agent-status.js";
import { AgentForm } from "./AgentForm.js";
import { AgentMemory } from "./AgentMemory.js";
import { agentTeamHeaders } from "./team-auth.js";
import { labelTeamHeaders } from "../labels/team-auth.js";
import { readCurrentTeam } from "../teams/team-context.js";
import { AgentDetail, AgentStatusSummary } from "./AgentStatus.js";
import { HEALTH_LABEL, EMPTY_FORM, fromAgent, sortAgents } from "./logic.js";
/**
 * `/agents` 卡片墙（TAN-9849）。
 *
 * - 注册表 CRUD：新建/编辑/克隆/删除（删除二次确认）；
 * - 实时状态：`useAgentStatus`（HTTP + SSE），显示状态灯、并发占用、队列、当前 issue、心跳；
 * - 详情抽屉：最近运行、成功率、平均耗时、日志入口、启停与紧急停止；
 * - 空态引导（安装命令 + 文档链接）。
 */
export function AgentList() {
    const client = useMemo(() => createApiClient(), []);
    const { items: statuses, counts, error: statusError } = useAgentStatus();
    const [agents, setAgents] = useState([]);
    const [presets, setPresets] = useState([]);
    const [teams, setTeams] = useState([]);
    const [labels, setLabels] = useState([]);
    const [connection, setConnection] = useState(null);
    const [mcpConnection, setMcpConnection] = useState(null);
    const [mcpResult, setMcpResult] = useState('');
    const [connecting, setConnecting] = useState(false);
    const storedTeam = readCurrentTeam(typeof localStorage === 'undefined' ? null : localStorage);
    const currentTeamId = teams.find((team) => team.id === storedTeam)?.id ?? teams[0]?.id ?? '';
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState('');
    const [editing, setEditing] = useState(null);
    const [selected, setSelected] = useState(null);
    const [runs, setRuns] = useState([]);
    const [notice, setNotice] = useState('');
    const statusOf = useCallback((agent) => statuses.find((item) => item.agentId === agent.id), [statuses]);
    const load = useCallback(async () => {
        try {
            let labelError = '';
            const [agentList, presetList, teamList, labelList] = await Promise.all([
                client.get('/api/agents'),
                client.get('/api/agents/presets'),
                client.get('/api/teams', { headers: agentTeamHeaders() }).catch(() => null),
                client
                    .get('/api/labels', { headers: labelTeamHeaders(currentTeamId) })
                    .catch((cause) => {
                    labelError = cause instanceof Error ? cause.message : '标签加载失败';
                    return null;
                }),
            ]);
            setAgents(agentList.items ?? []);
            setPresets(presetList.items ?? []);
            setTeams(teamList?.items ?? []);
            setLabels(labelList?.items ?? []);
            setError(labelError ? `标签加载失败：${labelError}` : '');
        }
        catch (e) {
            setError(e instanceof Error ? e.message : '加载智能体失败');
        }
        finally {
            setLoading(false);
        }
    }, [client, currentTeamId]);
    useEffect(() => {
        void load();
    }, [load]);
    const selectedAgent = agents.find((agent) => agent.id === selected) ?? null;
    useEffect(() => {
        if (!selectedAgent) {
            setRuns([]);
            return;
        }
        void client
            .get('/api/runs', { query: { agentId: selectedAgent.id, limit: 200 } })
            .then((data) => setRuns(data.items ?? []))
            .catch(() => setRuns([]));
    }, [client, selectedAgent]);
    const remove = async (agent) => {
        if (typeof confirm === 'function' && !confirm(`删除智能体「${agent.name}」？该操作不可撤销。`))
            return;
        try {
            await client.delete(`/api/agents/${encodeURIComponent(agent.id)}`, { headers: agent.teamId ? agentTeamHeaders(agent.teamId) : {} });
            setNotice(`已删除 ${agent.name}`);
            setSelected(null);
            await load();
        }
        catch (e) {
            setError(e instanceof Error ? e.message : '删除失败');
        }
    };
    const toggleEnabled = async (agent, enabled) => {
        try {
            await client.post(`/api/agents/${encodeURIComponent(agent.id)}/enabled`, { enabled }, { headers: agent.teamId ? agentTeamHeaders(agent.teamId) : {} });
            await load();
        }
        catch (e) {
            setError(e instanceof Error ? e.message : '切换启用状态失败');
        }
    };
    const emergencyStop = async (agent) => {
        try {
            const result = await client.post(`/api/agents/${encodeURIComponent(agent.id)}/stop`, {});
            setNotice(`${agent.name}：已停止 ${result.canceled ?? 0} 个活跃 run`);
        }
        catch (e) {
            setError(e instanceof Error ? e.message : '紧急停止失败');
        }
    };
    const submit = async (payload) => {
        if (editing?.mode === 'edit' && editing.id) {
            const current = agents.find((agent) => agent.id === editing.id);
            if (!current)
                throw new Error('请刷新 Agent 列表后重试');
            const patch = { ...payload };
            delete patch['adapterType'];
            await client.patch(`/api/agents/${encodeURIComponent(editing.id)}`, {
                ...patch,
                version: current.version,
            }, { headers: current.teamId ? agentTeamHeaders(current.teamId) : {} });
        }
        else if (editing?.mode === 'clone' && editing.id) {
            await client.post(`/api/agents/${encodeURIComponent(editing.id)}/clone`, {
                name: payload['name'],
            }, { headers: editing.initial?.teamId ? agentTeamHeaders(editing.initial.teamId) : {} });
        }
        else {
            const input = payload;
            const agent = await client.post('/api/agents', input, { headers: input.teamId ? agentTeamHeaders(input.teamId) : {} });
            if (agent.adapterType === 'external')
                setConnection({ agent });
        }
        setEditing(null);
        setNotice('已保存');
        await load();
    };
    const probe = async (agent) => {
        try {
            const result = await client.post(`/api/agents/${encodeURIComponent(agent.id)}/probe`, {});
            setNotice(`${agent.name} · ${HEALTH_LABEL[result.health]}${result.healthDetail ? ` · ${result.healthDetail}` : ''}`);
            await load();
        }
        catch (error) {
            setError(error instanceof Error ? error.message : '检查连接失败');
        }
    };
    const changeKey = async (agent, revoke = false) => {
        setConnecting(true);
        const path = `/api/agents/${encodeURIComponent(agent.id)}/worker-key`;
        try {
            if (revoke) {
                await client.delete(path, { headers: agentTeamHeaders(agent.teamId) });
                setConnection({ agent });
                setNotice('连接密钥已撤销');
            }
            else {
                const result = await client.post(path, {}, { headers: agentTeamHeaders(agent.teamId) });
                setConnection({ agent, ...result });
            }
        }
        catch (error) {
            setError(error instanceof Error ? error.message : '更新连接密钥失败');
        }
        finally {
            setConnecting(false);
        }
    };
    /** TAN-11025：按 Agent 平台生成原生/兼容桥连接配置，凭据只显示一次。 */
    const createMcpConnection = async (agent) => {
        setConnecting(true);
        setMcpResult('');
        const platformId = agent.platformId
            ?? { codex: 'codex', workbuddy: 'workbuddy', dsh: 'deepseek-harness', coze: 'coze', external: 'doubao' }[agent.adapterType]
            ?? 'codex';
        try {
            const bridgePlatforms = ['coze', 'doubao', 'anti-gravity', 'openclaud', 'deepseek-superagent'];
            const result = await client.post('/api/mcp/connections', {
                name: agent.name,
                platformId,
                ...(bridgePlatforms.includes(platformId) ? { agentId: agent.id, mode: 'bridge' } : {}),
                scopes: ['read', 'write'],
                ...(agent.teamId ? { teamIds: [agent.teamId] } : {}),
                binding: 'local',
            });
            setMcpConnection({ agentId: agent.id, id: result.id, token: result.token, connection: result.connection });
        }
        catch (error) {
            setMcpResult(error instanceof Error ? error.message : '生成连接配置失败');
        }
        finally {
            setConnecting(false);
        }
    };
    const testMcpConnection = async () => {
        if (!mcpConnection)
            return;
        try {
            const result = await client.post(`/api/mcp/connections/${encodeURIComponent(mcpConnection.id)}/test`, { token: mcpConnection.token });
            setMcpResult(`工具发现：${result.discovery.ok ? result.discovery.tools.join(', ') : result.discovery.detail ?? '失败'}；写入：${result.write.detail}`);
        }
        catch (error) {
            setMcpResult(error instanceof Error ? error.message : '测试连接失败');
        }
    };
    const rotateMcpConnection = async () => {
        if (!mcpConnection)
            return;
        try {
            const result = await client.post(`/api/mcp/connections/${encodeURIComponent(mcpConnection.id)}/reconnect`, {});
            setMcpConnection({ ...mcpConnection, token: result.token });
            setMcpResult('已重连：旧密钥立即失效，请更新客户端环境变量');
        }
        catch (error) {
            setMcpResult(error instanceof Error ? error.message : '重连失败');
        }
    };
    const revokeMcpConnection = async () => {
        if (!mcpConnection)
            return;
        try {
            await client.delete(`/api/mcp/connections/${encodeURIComponent(mcpConnection.id)}`);
            setMcpResult('已撤销该连接凭据');
            setMcpConnection(null);
        }
        catch (error) {
            setMcpResult(error instanceof Error ? error.message : '撤销失败');
        }
    };
    const ordered = sortAgents(agents, (agent) => statusOf(agent)?.status ?? (agent.enabled ? 'idle' : 'offline'));
    const working = counts.working ?? 0;
    return (_jsxs("div", { className: "agents-page", "data-testid": "agents-page", children: [_jsxs("header", { className: "agents-head", children: [_jsxs("div", { children: [_jsx("h1", { children: "\u667A\u80FD\u4F53" }), _jsxs("p", { className: "muted", children: [agents.length, " \u4E2A \u00B7 \u5DE5\u4F5C\u4E2D ", working, " \u00B7 \u7A7A\u95F2 ", counts.idle ?? 0, " \u00B7 \u79BB\u7EBF ", counts.offline ?? 0] })] }), _jsx("button", { type: "button", "data-testid": "agent-create", onClick: () => setEditing({ mode: 'create' }), children: "\u65B0\u5EFA\u667A\u80FD\u4F53" })] }), notice && (_jsx("p", { className: "agents-notice", role: "status", children: notice })), (error || statusError) && (_jsx("p", { className: "agents-error", role: "alert", children: error || statusError })), _jsx(AgentMemory, { api: client, teams: teams, currentTeamId: currentTeamId }), loading && _jsx("p", { className: "muted", children: "\u52A0\u8F7D\u667A\u80FD\u4F53\u4E2D\u2026" }), !loading && agents.length === 0 && (_jsxs("section", { className: "agents-empty", "data-testid": "agents-empty", children: [_jsx("h2", { children: "\u8FD8\u6CA1\u6709\u667A\u80FD\u4F53" }), _jsx("p", { children: "\u4ECE\u9884\u8BBE\u5F00\u59CB\uFF0C\u6216\u5B89\u88C5 CLI \u540E\u6DFB\u52A0\uFF1A" }), _jsx("pre", { children: _jsx("code", { children: 'npm i -g @openai/codex\nnpm i -g @anthropic-ai/claude-code\nnpm i -g @google/gemini-cli' }) }), _jsxs("p", { children: ["\u6587\u6863\uFF1A", _jsx("a", { href: "#/settings/providers", children: "\u6A21\u578B\u4E0E\u5BC6\u94A5" }), " \u00B7", ' ', _jsx("a", { href: "https://gitee.com/Tanyongquan/daex", target: "_blank", rel: "noreferrer", children: "daxe \u4ED3\u5E93" })] }), _jsxs("div", { className: "agents-empty-actions", children: [_jsx("button", { type: "button", onClick: () => setEditing({ mode: 'create' }), children: "\u65B0\u5EFA\u667A\u80FD\u4F53" }), _jsx("button", { type: "button", onClick: () => setEditing({ mode: 'create', initial: { ...EMPTY_FORM, adapterType: 'external' } }), children: "\u8FDE\u63A5\u5916\u90E8 Agent" })] })] })), _jsx("section", { className: "agent-grid", "data-testid": "agent-grid", children: ordered.map((agent) => {
                    const status = statusOf(agent);
                    return (_jsxs("article", { className: `agent-card status-${status?.status ?? 'offline'}`, "data-testid": "agent-card", "data-agent-id": agent.id, children: [_jsxs("header", { className: "agent-card-head", children: [_jsx("button", { type: "button", className: "agent-card-title", onClick: () => setSelected(agent.id), children: agent.name }), _jsx("span", { className: "agent-health", title: agent.healthDetail ?? '', children: HEALTH_LABEL[agent.health] })] }), _jsx(AgentStatusSummary, { agent: agent, status: status }), _jsx("p", { className: "agent-card-desc muted", children: agent.description ?? (agent.adapterType === 'external' ? '外部 Agent · MCP / HTTP' : `${agent.adapterType} · ${agent.command ?? '未配置命令'}`) }), _jsxs("footer", { className: "agent-card-actions", children: [agent.adapterType === 'external'
                                        ? _jsx("button", { type: "button", onClick: () => setConnection({ agent }), children: "\u8FDE\u63A5\u4FE1\u606F" })
                                        : agent.command && _jsx("button", { type: "button", onClick: () => void probe(agent), children: "\u68C0\u67E5\u8FDE\u63A5" }), _jsx("button", { type: "button", onClick: () => setEditing({ mode: 'edit', id: agent.id, initial: fromAgent(agent) }), children: "\u7F16\u8F91" }), _jsx("button", { type: "button", onClick: () => setEditing({ mode: 'clone', id: agent.id, initial: { ...fromAgent(agent), name: `${agent.name} 副本` } }), children: "\u514B\u9686" }), _jsx("button", { type: "button", className: "danger", onClick: () => void remove(agent), "aria-label": `删除 ${agent.name}`, children: "\u5220\u9664" })] })] }, agent.id));
                }) }), editing && (_jsx(AgentForm, { mode: editing.mode, presets: presets, initial: editing.initial ?? { ...EMPTY_FORM, teamId: currentTeamId }, teams: teams, labels: labels, agentId: editing.id, onCancel: () => setEditing(null), onSubmit: submit })), connection && (_jsxs("section", { className: "agent-form", "aria-label": "\u5916\u90E8 Agent \u8FDE\u63A5\u4FE1\u606F", children: [_jsxs("h2", { children: [connection.agent.name, " \u00B7 \u8FDE\u63A5\u4FE1\u606F"] }), _jsx("p", { children: "\u5728\u5916\u90E8\u5BA2\u6237\u7AEF\u6DFB\u52A0 Streamable HTTP MCP\uFF0C\u5E76\u7528\u72EC\u7ACB\u5BC6\u94A5\u4F5C\u4E3A Bearer \u51ED\u636E\u3002" }), _jsx("p", { children: _jsxs("code", { children: [window.location.origin, connection.mcpPath ?? '/api/agent-worker/mcp'] }) }), connection.token && _jsxs("label", { className: "agent-field", children: [_jsx("span", { children: "\u8FDE\u63A5\u5BC6\u94A5\uFF08\u4EC5\u5728\u751F\u6210\u540E\u663E\u793A\uFF09" }), _jsx("input", { readOnly: true, value: connection.token, onFocus: (event) => event.target.select() })] }), _jsx("button", { type: "button", disabled: connecting, onClick: () => void changeKey(connection.agent), children: "\u751F\u6210\u65B0\u5BC6\u94A5\uFF08\u65E7\u5BC6\u94A5\u5931\u6548\uFF09" }), ' ', _jsx("button", { type: "button", disabled: connecting, onClick: () => void changeKey(connection.agent, true), children: "\u64A4\u9500\u5BC6\u94A5" }), ' ', _jsx("button", { type: "button", disabled: connecting, onClick: () => void createMcpConnection(connection.agent), children: "\u751F\u6210 MCP \u914D\u7F6E" }), ' ', _jsx("button", { type: "button", disabled: connecting, onClick: () => setConnection(null), children: "\u5173\u95ED" })] })), mcpConnection && (_jsxs("section", { className: "agent-form", "data-testid": "mcp-connection-config", "aria-label": "MCP \u8FDE\u63A5\u914D\u7F6E", children: [_jsxs("h2", { children: [mcpConnection.connection.label, " \u00B7 MCP \u8FDE\u63A5\u914D\u7F6E"] }), _jsxs("p", { className: "muted", children: ["\u63A8\u8350\uFF1A", mcpConnection.connection.recommended, " \u00B7 \u672C\u6B21\u65B9\u5F0F\uFF1A", mcpConnection.connection.mode, "\uFF08", mcpConnection.connection.credentialKind === 'worker_key' ? 'Worker 密钥' : '用户作用域凭据', "\uFF09 \u00B7 \u5B9E\u9645\u5165\u53E3\uFF1A", _jsx("code", { children: mcpConnection.connection.endpoint }), " \u00B7 \u51ED\u636E\u4EC5\u663E\u793A\u4E00\u6B21"] }), mcpConnection.connection.restriction && _jsx("p", { className: "muted", children: mcpConnection.connection.restriction }), _jsxs("p", { children: ["\u539F\u751F\u7AEF\u70B9\uFF1A", _jsx("code", { children: mcpConnection.connection.native.endpoint })] }), _jsx("pre", { "data-testid": "mcp-native-config", children: JSON.stringify(mcpConnection.connection.native.mcpJson, null, 2) }), _jsxs("p", { children: ["\u517C\u5BB9\u6865\u7AEF\u70B9\uFF1A", _jsx("code", { children: mcpConnection.connection.bridge.endpoint })] }), _jsx("pre", { children: JSON.stringify(mcpConnection.connection.bridge.mcpJson, null, 2) }), _jsxs("label", { className: "agent-field", children: [_jsx("span", { children: "\u4E00\u6B21\u6027\u51ED\u636E\uFF08\u4E0D\u8981\u5199\u5165\u4ED3\u5E93\uFF09" }), _jsx("input", { readOnly: true, value: mcpConnection.token, onFocus: (event) => event.target.select() })] }), _jsx("button", { type: "button", onClick: () => void testMcpConnection(), children: "\u53D1\u73B0\u5DE5\u5177\u5E76\u9A8C\u8BC1" }), ' ', _jsx("button", { type: "button", onClick: () => void rotateMcpConnection(), children: "\u91CD\u8FDE\uFF08\u8F6E\u6362\u5BC6\u94A5\uFF09" }), ' ', _jsx("button", { type: "button", onClick: () => void revokeMcpConnection(), children: "\u64A4\u9500\u8FDE\u63A5" }), ' ', _jsx("button", { type: "button", onClick: () => setMcpConnection(null), children: "\u5173\u95ED" }), mcpResult && _jsx("p", { role: "status", children: mcpResult })] })), selectedAgent && (_jsx(AgentDetail, { agent: selectedAgent, status: statusOf(selectedAgent), runs: runs, onClose: () => setSelected(null), onToggleEnabled: (enabled) => void toggleEnabled(selectedAgent, enabled), onStop: () => void emergencyStop(selectedAgent), onOpenLogs: (runId) => {
                    window.location.hash = `#/runs?run=${encodeURIComponent(runId)}`;
                } }))] }));
}
//# sourceMappingURL=AgentList.js.map