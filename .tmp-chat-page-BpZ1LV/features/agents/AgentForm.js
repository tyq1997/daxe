import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
import { useEffect, useState } from 'react';
import { AGENT_PLATFORMS, findAgentPlatform } from '@daex/core/agent-platforms';
import { CODEX_APPROVAL_POLICIES, CODEX_SANDBOX_MODES, CODEX_UNSUPPORTED, buildCodexExecArgs, parseCodexExecArgs, } from '@daex/core/codex-cli';
import { createApiClient } from "../../lib/api.js";
import { agentTeamHeaders } from "./team-auth.js";
import { AGY_MODE_LABEL, EMPTY_FORM, buildAgyArgsFromForm, toAgentPayload, validateAgentForm, } from "./logic.js";
/**
 * 新建 / 编辑 / 克隆表单。
 *
 * 字段与 `POST/PATCH /api/agents` 对齐：adapterType、命令、参数、env、cwd、默认模型、并发上限；
 * 「自动处理模式」由服务端 `modelRef`（默认模型路由）承载，选择预设后自动带出命令与参数。
 */
export function AgentForm({ initial, presets, mode, teams = [], labels = [], agentId, onCancel, onSubmit, }) {
    const [values, setValues] = useState(initial ?? EMPTY_FORM);
    const [errors, setErrors] = useState({});
    const [submitError, setSubmitError] = useState('');
    const [busy, setBusy] = useState(false);
    const [capabilities, setCapabilities] = useState(null);
    const [actionResult, setActionResult] = useState('');
    const [cozeProfile, setCozeProfile] = useState(null);
    const [cozeEvidence, setCozeEvidence] = useState([]);
    const [memory, setMemory] = useState(null);
    const [memoryBusy, setMemoryBusy] = useState(false);
    // TAN-11031：Codex 可选配置。args 是唯一落库字段，这里只管结构化编辑与实际参数预览。
    const initialParsed = parseCodexExecArgs((initial ?? EMPTY_FORM).args.split(/\s+/).filter(Boolean));
    const [codexOptions, setCodexOptions] = useState({
        sandbox: initialParsed.options.sandbox ?? 'read-only',
        approval: initialParsed.options.approval ?? 'never',
        outputSchema: initialParsed.options.outputSchema ?? '',
    });
    const [codexProfile, setCodexProfile] = useState(null);
    const applyCodexOptions = (patch) => {
        const next = { ...codexOptions, ...patch };
        setCodexOptions(next);
        const args = buildCodexExecArgs({
            sandbox: next.sandbox,
            approval: next.approval,
            ...(next.outputSchema.trim() ? { outputSchema: next.outputSchema.trim() } : {}),
        });
        setValues((previous) => ({ ...previous, args: args.join(' ') }));
    };
    useEffect(() => {
        if (mode !== 'edit' || !agentId)
            return;
        if ((initial ?? EMPTY_FORM).platformId !== 'codex')
            return;
        void createApiClient()
            .get(`/api/agents/${encodeURIComponent(agentId)}/codex-profile`)
            .then(setCodexProfile)
            .catch(() => setCodexProfile(null));
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [mode, agentId]);
    const loadCapabilities = async () => {
        if (!agentId)
            return;
        try {
            setCapabilities(await createApiClient().get(`/api/agents/${encodeURIComponent(agentId)}/capabilities`));
        }
        catch (error) {
            setActionResult(error instanceof Error ? error.message : '读取能力状态失败');
        }
    };
    const loadCozeProfile = async () => {
        if (!agentId)
            return;
        try {
            setCozeProfile(await createApiClient().get(`/api/agents/${encodeURIComponent(agentId)}/coze-profile`));
        }
        catch (error) {
            setActionResult(error instanceof Error ? error.message : '读取扣子档案失败');
        }
    };
    const loadMemory = async () => {
        if (!agentId)
            return;
        try {
            setMemory(await createApiClient().get(`/api/agents/${encodeURIComponent(agentId)}/memory`, { headers: agentTeamHeaders(values.teamId) }));
        }
        catch (error) {
            setActionResult(error instanceof Error ? error.message : '读取团队记忆连接失败');
        }
    };
    useEffect(() => {
        if (mode === 'edit' && agentId) {
            void loadCapabilities();
            void loadMemory();
        }
    }, [mode, agentId]);
    useEffect(() => {
        if (mode === 'edit' && agentId && values.platformId === 'coze')
            void loadCozeProfile();
    }, [mode, agentId, values.platformId]);
    /** TAN-11026：绑定 / 检测 / 停用 / 重连团队记忆（主密钥不下发到前端）。 */
    const memoryAction = async (kind) => {
        if (!agentId)
            return;
        setMemoryBusy(true);
        setActionResult('');
        try {
            const result = await createApiClient().post(`/api/agents/${encodeURIComponent(agentId)}/memory/${kind}`, {}, { headers: agentTeamHeaders(values.teamId) });
            setMemory(result);
            setActionResult({
                bind: '已绑定团队记忆',
                check: `检测通过 · 工作区 ${result.workspace}`,
                disconnect: '已停用团队记忆连接，该 Agent 无法再读写',
                reconnect: '已重连团队记忆',
            }[kind]);
        }
        catch (error) {
            setActionResult(error instanceof Error ? error.message : '操作失败');
            // 检测失败时后端也记录了结论，刷新以便区分超时与权限问题。
            await loadMemory();
        }
        finally {
            setMemoryBusy(false);
        }
    };
    const capabilityAction = async (action) => {
        if (!agentId)
            return;
        const client = createApiClient();
        const base = `/api/agents/${encodeURIComponent(agentId)}`;
        try {
            if (action === 'test') {
                if (values.platformId === 'coze') {
                    // TAN-11033：扣子走真实 OpenAPI 校验（不消耗对话额度），把证据原样显示。
                    const result = await client.post(`${base}/coze-verify`, { smoke: false });
                    setCozeEvidence(result.evidence ?? []);
                    setActionResult(`扣子校验：${result.probe.status}`);
                    await loadCozeProfile();
                    return;
                }
                if (capabilities?.connection === 'bridge') {
                    await loadCapabilities();
                    setActionResult('已刷新：仅 15 分钟内的 Worker 实连心跳会显示「已验证」；请用连接配置入口做工具发现');
                }
                else {
                    const result = await client.post(`${base}/probe`, {});
                    setActionResult(`连接测试：${result.health}${result.healthDetail ? ` · ${result.healthDetail}` : ''}`);
                }
            }
            else if (action === 'reconnect') {
                if (capabilities?.connection === 'bridge') {
                    const result = await client.post(`${base}/worker-key`, {});
                    setActionResult(`已重新生成连接密钥：${result.mcpPath}`);
                }
                else {
                    await client.post(`${base}/enabled`, { enabled: true });
                    setActionResult('已重新启用本机执行');
                }
            }
            else {
                if (capabilities?.connection === 'bridge') {
                    await client.delete(`${base}/worker-key`);
                    setActionResult('已断开并撤销连接密钥');
                }
                else {
                    await client.post(`${base}/enabled`, { enabled: false });
                    setActionResult('已停用本机执行');
                }
            }
            await loadCapabilities();
        }
        catch (error) {
            setActionResult(error instanceof Error ? error.message : '操作失败');
        }
    };
    const set = (key, value) => {
        setValues((previous) => ({ ...previous, [key]: value }));
    };
    const applyPreset = (key) => {
        const preset = presets.find((item) => item.key === key);
        if (!preset)
            return;
        setValues((previous) => ({
            ...previous,
            platformId: findAgentPlatform(preset.key)?.id ?? '',
            adapterType: preset.key,
            command: preset.command ?? '',
            args: preset.args.join(' '),
            models: preset.models.join(', '),
            ...(previous.name.trim() ? {} : { name: preset.name }),
        }));
    };
    /** TAN-11024：切换平台时清理上一平台专属字段，避免残留配置造成错连。 */
    const selectPlatform = (id) => {
        const platform = id ? findAgentPlatform(id) : undefined;
        // TAN-11031：Codex 的启动参数由结构化选项生成（含 -c approval_policy），
        // 平台默认 args 里的 exec --json - 不带沙箱/审批，直接落库会让非交互执行行为不确定。
        const args = id === 'codex'
            ? buildCodexExecArgs({ sandbox: 'read-only', approval: 'never' })
            : (platform?.args ?? []);
        if (id === 'codex')
            setCodexOptions({ sandbox: 'read-only', approval: 'never', outputSchema: '' });
        setValues((previous) => ({
            ...previous,
            platformId: id,
            adapterType: platform?.adapterType ?? previous.adapterType,
            command: platform?.command ?? '',
            args: args.join(' '),
            models: (platform?.models ?? []).join(', '),
            env: '',
            cwd: '',
            teamId: platform?.requiresTeam ? previous.teamId ?? teams[0]?.id : previous.teamId,
        }));
    };
    const submit = async () => {
        const nextErrors = mode === 'clone'
            ? (values.name.trim() && values.name.trim().length <= 80 ? {} : { name: '请输入 1–80 字符的名称' })
            : validateAgentForm(values);
        setErrors(nextErrors);
        if (Object.keys(nextErrors).length > 0)
            return;
        setBusy(true);
        setSubmitError('');
        try {
            await onSubmit(mode === 'clone' ? { name: values.name.trim() } : toAgentPayload(values));
        }
        catch (error) {
            setSubmitError(error instanceof Error ? error.message : '保存失败');
        }
        finally {
            setBusy(false);
        }
    };
    const field = (label, key, extra = {}) => (_jsxs("label", { className: "agent-field", children: [_jsx("span", { children: label }), _jsx("input", { "aria-label": label, type: extra.type ?? 'text', value: values[key], placeholder: extra.placeholder, onChange: (event) => set(key, event.target.value) }), extra.hint && _jsx("small", { className: "muted", children: extra.hint }), errors[key] && (_jsx("small", { className: "field-error", role: "alert", "data-error-for": key, children: errors[key] }))] }));
    const selectedPlatform = values.platformId ? findAgentPlatform(values.platformId) : undefined;
    const isAntigravity = values.adapterType === 'antigravity' || values.platformId === 'anti-gravity';
    const bridgePlatform = selectedPlatform?.connection === 'bridge' || (!selectedPlatform && values.adapterType === 'external');
    /** TAN-11032：WorkBuddy 官方无 CLI，本机执行只能由用户自备 shim；命令字段保留为可选。 */
    const workbuddy = selectedPlatform?.id === 'workbuddy';
    const shellAgent = !bridgePlatform
        ? (selectedPlatform ? selectedPlatform.localCli || !selectedPlatform.command : !['external', 'coze'].includes(values.adapterType))
        : workbuddy;
    const eligibleLabels = labels.filter((label) => !label.teamId || !values.teamId || label.teamId === values.teamId);
    const selectedLabels = values.autoProcessLabels.split(',').filter(Boolean);
    return (_jsxs("section", { className: "agent-form", "data-testid": "agent-form", "aria-label": `${mode === 'edit' ? '编辑' : mode === 'clone' ? '克隆' : '新建'}智能体`, children: [_jsxs("header", { children: [_jsx("h2", { children: mode === 'edit' ? '编辑智能体' : mode === 'clone' ? '克隆智能体' : '新建智能体' }), _jsx("button", { type: "button", onClick: onCancel, "aria-label": "\u5173\u95ED\u8868\u5355", children: "\u00D7" })] }), mode === 'create' && (_jsxs("label", { className: "agent-field", children: [_jsx("span", { children: "\u4ECE\u9884\u8BBE\u5F00\u59CB" }), _jsxs("select", { "aria-label": "\u9884\u8BBE", defaultValue: "", onChange: (event) => applyPreset(event.target.value), children: [_jsx("option", { value: "", children: "\uFF08\u81EA\u5B9A\u4E49\uFF09" }), presets.filter((preset) => preset.key !== 'coze').map((preset) => (_jsx("option", { value: preset.key, children: preset.name }, preset.key)))] })] })), field('名称', 'name', { placeholder: '例如：Codex · 主力' }), mode === 'clone' ? _jsx("p", { className: "muted", children: "\u590D\u5236\u6267\u884C\u914D\u7F6E\u3002\u590D\u5236\u540E\u53EF\u5728\u7F16\u8F91\u4E2D\u542F\u7528\u6D3E\u5355\u3002" }) : _jsxs(_Fragment, { children: [_jsxs("label", { className: "agent-field", children: [_jsx("span", { children: "\u5E73\u53F0" }), _jsxs("select", { "aria-label": "\u5E73\u53F0", "data-testid": "agent-platform-select", value: values.platformId, disabled: mode !== 'create', onChange: (event) => selectPlatform(event.target.value), children: [values.platformId === '' && _jsxs("option", { value: "", children: ["\u65E7\u7C7B\u578B\uFF08", values.adapterType, "\uFF09"] }), AGENT_PLATFORMS.map((platform) => (_jsx("option", { value: platform.id, children: platform.label }, platform.id)))] }), _jsx("small", { className: "muted", children: "\u5171\u516B\u79CD\u5E73\u53F0\uFF1B\u5207\u6362\u5E73\u53F0\u4F1A\u6E05\u9664\u4E0A\u4E00\u5E73\u53F0\u7684\u547D\u4EE4\u3001\u53C2\u6570\u3001\u73AF\u5883\u53D8\u91CF\u4E0E\u56E2\u961F\u5B57\u6BB5\u3002" })] }), selectedPlatform?.reason && (_jsx("p", { className: "muted", "data-testid": "agent-platform-restriction", children: selectedPlatform.reason })), (bridgePlatform || isAntigravity) && (_jsxs("label", { className: "agent-field", children: [_jsx("span", { children: "\u6240\u5C5E\u56E2\u961F" }), _jsxs("select", { value: values.teamId ?? '', disabled: mode !== 'create', onChange: (event) => set('teamId', event.target.value), children: [_jsx("option", { value: "", children: "\u9009\u62E9\u56E2\u961F" }), teams.map((team) => _jsx("option", { value: team.id, children: team.name }, team.id))] }), errors['teamId'] && _jsx("small", { role: "alert", children: errors['teamId'] }), _jsx("small", { className: "muted", children: isAntigravity
                                    ? '反重力本机执行也按团队授权：绑定团队后可用 Worker MCP、同团队 Honcho 记忆与调度派单；能力状态以服务端实测为准。'
                                    : '保存到团队后可用 Worker MCP / HTTP 桥接；能力状态以服务端实测为准。' }), _jsx("small", { className: "muted", children: "\u4FDD\u5B58\u65F6\u81EA\u52A8\u7ED1\u5B9A\u8BE5\u56E2\u961F\u7684\u7EDF\u4E00 Honcho \u8BB0\u5FC6\uFF1B\u4E3B\u5BC6\u94A5\u7531 Daxe \u670D\u52A1\u7AEF\u6301\u6709\uFF0C\u4E0D\u4E0B\u53D1\u5230\u5E73\u53F0\u3002" })] })), selectedPlatform?.id === 'coze' && (_jsxs("fieldset", { className: "agent-field", "data-testid": "coze-config", children: [_jsx("legend", { children: "\u6263\u5B50\u53EF\u9009\u914D\u7F6E" }), field('扣子 Bot ID', 'cozeBotId', {
                                placeholder: '智能体开发页 URL 里 bot 后面的数字',
                            }), field('API 地址', 'cozeApiBase', {
                                placeholder: 'https://api.coze.cn（留空用默认）',
                            }), _jsxs("label", { className: "agent-field", children: [_jsx("span", { children: "\u6267\u884C\u65B9\u5F0F" }), _jsxs("select", { "aria-label": "\u6263\u5B50\u6267\u884C\u65B9\u5F0F", value: values.cozeMode, onChange: (event) => set('cozeMode', event.target.value), children: [_jsx("option", { value: "async", children: "\u975E\u6D41\u5F0F + \u8F6E\u8BE2\uFF08\u957F\u4EFB\u52A1\u66F4\u7A33\uFF09" }), _jsx("option", { value: "stream", children: "\u6D41\u5F0F SSE\uFF08\u8FB9\u751F\u6210\u8FB9\u770B\uFF09" })] })] }), field('轮询间隔（毫秒）', 'cozePollIntervalMs', {
                                type: 'number',
                                hint: '500–5000，官方建议 ≥1000',
                            }), _jsx("span", { children: "\u53EF\u9009\u80FD\u529B\uFF08\u9700\u8981\u56E2\u961F\uFF1B\u5B9E\u9645\u72B6\u6001\u4EE5\u670D\u52A1\u7AEF\u6863\u6848\u4E3A\u51C6\uFF09" }), _jsxs("label", { children: [_jsx("input", { type: "checkbox", checked: values.cozeEnableMcp, onChange: (event) => setValues((previous) => ({ ...previous, cozeEnableMcp: event.target.checked })) }), "Daxe MCP \u5DE5\u5177\u8C03\u7528\uFF08Worker \u5BC6\u94A5 + \u6263\u5B50\u63A7\u5236\u53F0\u5BFC\u5165 MCP \u63D2\u4EF6\uFF09"] }), _jsxs("label", { children: [_jsx("input", { type: "checkbox", checked: values.cozeEnableHoncho, onChange: (event) => setValues((previous) => ({ ...previous, cozeEnableHoncho: event.target.checked })) }), "\u540C\u56E2\u961F Honcho \u8BFB\u5199\uFF08\u7ECF MCP \u7684 memory \u5DE5\u5177\uFF09"] }), _jsxs("label", { children: [_jsx("input", { type: "checkbox", checked: values.cozeEnableScheduler, onChange: (event) => setValues((previous) => ({ ...previous, cozeEnableScheduler: event.target.checked })) }), "\u4F5C\u4E3A\u8C03\u5EA6 Agent\uFF08\u5468\u671F\u540C\u6B65 / \u6D3E\u5355 / \u7ED3\u679C\u56DE\u5199\uFF09"] }), _jsx("small", { className: "muted", children: "\u8BBF\u95EE\u4EE4\u724C\u8BF7\u5B58\u5230\u300C\u5BC6\u94A5\u300D\u91CC\u7684 provider=coze\uFF08label \u5EFA\u8BAE default \u6216 agent:<id>\uFF09\uFF1B\u4FDD\u5B58\u540E\u53EF\u5728\u7F16\u8F91\u9875\u300C\u6D4B\u8BD5\u8FDE\u63A5\u300D\u8BFB\u53D6\u771F\u5B9E Bot \u914D\u7F6E\u3002" })] })), workbuddy && (_jsxs("fieldset", { className: "agent-field", "data-testid": "workbuddy-config", children: [_jsx("legend", { children: "WorkBuddy \u63A5\u5165\u65B9\u5F0F" }), _jsxs("ul", { className: "muted", children: [_jsx("li", { children: "MCP \u5DE5\u5177\u8C03\u7528\uFF1A\u5728 WorkBuddy \u7684\u8FDE\u63A5\u5668\u91CC\u6DFB\u52A0 Daxe MCP \u5730\u5740\uFF08\u5199\u5165 ~/.workbuddy/mcp.json \u540E\u9700\u4FE1\u4EFB\u5E76\u91CD\u8F7D\uFF09\u3002" }), _jsx("li", { children: "\u8C03\u5EA6 Agent\uFF1A\u989D\u5916\u767B\u8BB0 Worker \u5BC6\u94A5\u6761\u76EE\uFF0C\u624D\u80FD\u7528 claim_issue / report_issue_result\uFF1B\u5E76\u5728\u6B64\u7ED1\u5B9A\u56E2\u961F\u3002" }), _jsx("li", { children: "\u5468\u671F\u540C\u6B65\uFF1A\u7531 WorkBuddy \u4FA7\u81EA\u52A8\u5316\u5B9A\u65F6\u89E6\u53D1\u9886\u53D6\uFF0CDaxe \u4E0D\u4F1A\u4E3B\u52A8\u5524\u9192\u684C\u9762\u5BA2\u6237\u7AEF\u3002" }), _jsx("li", { children: "\u56E2\u961F\u8BB0\u5FC6\uFF1A\u6309\u7ED1\u5B9A\u7684\u56E2\u961F\u8BFB\u5199 Honcho\uFF1B\u670D\u52A1\u7AEF\u672A\u914D\u7F6E Honcho \u65F6\u5982\u5B9E\u8FD4\u56DE\u300C\u672A\u914D\u7F6E\u300D\uFF0C\u4E0D\u8FD4\u56DE\u4F2A\u9020\u8BB0\u5FC6\u3002" }), _jsx("li", { children: "\u672C\u673A\u6267\u884C\uFF1A\u5B98\u65B9\u65E0 CLI\uFF0C\u547D\u4EE4\u7559\u7A7A\u5219\u53EA\u8D70 MCP\uFF0C\u4E0D\u4EA7\u751F\u672C\u673A run\u3002" })] })] })), shellAgent && _jsxs(_Fragment, { children: [field('命令', 'command', {
                                placeholder: isAntigravity ? 'agy 或 agy.exe 绝对路径' : workbuddy ? '留空 = 只用 MCP 桥接；有自备 shim 时填路径' : 'codex 或可执行文件路径',
                                ...(values.adapterType === 'dsh' ? { hint: 'Windows 上请填写 dsh.exe 的路径。' } : {}),
                                ...(workbuddy ? { hint: 'WorkBuddy 桌面端没有公开 CLI：这里的命令是用户自备的 shim，留空则本机不执行。' } : {}),
                                ...(isAntigravity ? { hint: '实测版本 1.5.23；未登录时 headless 会因 Google OAuth 失败。' } : {}),
                            }), !isAntigravity && field('参数', 'args', { placeholder: '空格分隔，任务正文通过标准输入传给自定义 CLI' }), isAntigravity && (_jsxs("fieldset", { className: "agent-field", "data-testid": "antigravity-options", children: [_jsx("legend", { children: "\u53CD\u91CD\u529B\u53EF\u9009\u914D\u7F6E\uFF08\u771F\u5B9E agy \u53C2\u6570\uFF09" }), _jsxs("label", { className: "agent-field", children: [_jsx("span", { children: "\u6267\u884C\u6A21\u5F0F\uFF08--mode\uFF09" }), _jsx("select", { "aria-label": "agy \u6267\u884C\u6A21\u5F0F", value: values.agyMode, onChange: (event) => set('agyMode', event.target.value), children: Object.entries(AGY_MODE_LABEL).map(([value, label]) => (_jsx("option", { value: value, children: label }, value))) })] }), _jsxs("label", { children: [_jsx("input", { type: "checkbox", "aria-label": "\u542F\u7528\u7EC8\u7AEF\u6C99\u7BB1", checked: values.agySandbox, onChange: (event) => setValues((previous) => ({ ...previous, agySandbox: event.target.checked })) }), "\u7EC8\u7AEF\u6C99\u7BB1\uFF08--sandbox\uFF09"] }), _jsxs("label", { children: [_jsx("input", { type: "checkbox", "aria-label": "\u8DF3\u8FC7\u6743\u9650\u786E\u8BA4", checked: values.agySkipPermissions, onChange: (event) => setValues((previous) => ({ ...previous, agySkipPermissions: event.target.checked })) }), "\u8DF3\u8FC7\u6743\u9650\u786E\u8BA4\uFF08--dangerously-skip-permissions\uFF09"] }), values.agySkipPermissions && values.agyMode !== 'accept-edits' && values.agyMode !== 'auto' && (_jsx("small", { className: "field-error", role: "alert", children: "\u5F53\u524D\u6A21\u5F0F\u7684\u5DE5\u5177\u8C03\u7528\u4F1A\u88AB\u8F6F\u62D2\u7EDD\uFF1B\u8BF7\u9009\u62E9 accept-edits / auto\uFF0C\u6216\u786E\u8BA4\u673A\u5668\u5DF2\u9694\u79BB\u3002" })), field('单次超时（秒）', 'agyTimeoutSeconds', { type: 'number', placeholder: '留空=不限（--print-timeout）' }), field('附加目录', 'agyAddDirs', { placeholder: '逗号分隔（--add-dir）' }), _jsxs("small", { className: "muted", "data-testid": "antigravity-args-preview", children: ["\u5B9E\u9645\u53C2\u6570\uFF1A", buildAgyArgsFromForm(values).join(' ')] }), _jsx("small", { className: "muted", children: "\u4EFB\u52A1\u6B63\u6587\u53EA\u7ECF stdin \u7684 stream-json \u6D88\u606F\u4E0B\u53D1\uFF0C\u4E0D\u4F1A\u8FDB\u5165\u547D\u4EE4\u884C\u3002" })] })), _jsxs("label", { className: "agent-field", children: [_jsx("span", { children: "\u975E\u654F\u611F\u73AF\u5883\u53D8\u91CF\uFF08\u6BCF\u884C KEY=VALUE\uFF09" }), _jsx("textarea", { "aria-label": "\u73AF\u5883\u53D8\u91CF", rows: 3, value: values.env, onChange: (event) => set('env', event.target.value) }), errors['env'] && _jsx("small", { className: "field-error", children: errors['env'] })] }), field('工作目录', 'cwd', { placeholder: 'C:\\work\\repo（可留空）' }), field('默认模型', 'modelRef', { placeholder: '模型 ID，可留空' }), values.platformId === 'codex' && (_jsxs("fieldset", { className: "agent-field", "data-testid": "codex-config", children: [_jsx("legend", { children: "Codex \u53EF\u9009\u914D\u7F6E" }), _jsxs("label", { className: "agent-field", children: [_jsx("span", { children: "\u6C99\u7BB1\u6A21\u5F0F" }), _jsx("select", { "aria-label": "\u6C99\u7BB1\u6A21\u5F0F", value: codexOptions.sandbox, onChange: (event) => applyCodexOptions({ sandbox: event.target.value }), children: CODEX_SANDBOX_MODES.map((mode) => (_jsx("option", { value: mode, children: mode }, mode))) })] }), _jsxs("label", { className: "agent-field", children: [_jsx("span", { children: "\u5BA1\u6279\u7B56\u7565" }), _jsx("select", { "aria-label": "\u5BA1\u6279\u7B56\u7565", value: codexOptions.approval, onChange: (event) => applyCodexOptions({ approval: event.target.value }), children: CODEX_APPROVAL_POLICIES.map((policy) => (_jsx("option", { value: policy, children: policy }, policy))) }), _jsxs("small", { className: "muted", children: ["codex exec \u6CA1\u6709 --ask-for-approval\uFF080.173.0 \u5B9E\u6D4B\u62A5 unexpected argument\uFF09\uFF0C\u8FD9\u91CC\u5199\u6210", ' ', "-c approval_policy=<\u503C>\u3002"] })] }), _jsxs("label", { className: "agent-field", children: [_jsx("span", { children: "\u7ED3\u6784\u5316\u8F93\u51FA\uFF08JSON Schema \u6587\u4EF6\uFF09" }), _jsx("input", { "aria-label": "\u7ED3\u6784\u5316\u8F93\u51FA Schema \u6587\u4EF6", value: codexOptions.outputSchema, placeholder: "C:\\\\work\\\\schema.json\uFF08\u53EF\u7559\u7A7A\uFF09", onChange: (event) => applyCodexOptions({ outputSchema: event.target.value }) }), _jsx("small", { className: "muted", children: "\u586B\u5199\u540E\u4E0B\u53D1 --output-schema\uFF1B\u4E8B\u4EF6\u6D41\u4ECD\u8D70 --json\uFF08JSONL\uFF09\u3002" })] }), _jsxs("label", { className: "agent-field", children: [_jsx("span", { children: "\u6240\u5C5E\u56E2\u961F\uFF08\u53EF\u9009\uFF09" }), _jsxs("select", { "aria-label": "Codex \u6240\u5C5E\u56E2\u961F", value: values.teamId ?? '', onChange: (event) => set('teamId', event.target.value), children: [_jsx("option", { value: "", children: "\u4E0D\u7ED1\u5B9A\uFF08\u4EC5\u672C\u673A\u6267\u884C\uFF09" }), teams.map((team) => _jsx("option", { value: team.id, children: team.name }, team.id))] }), _jsx("small", { className: "muted", children: "\u7ED1\u5B9A\u56E2\u961F\u540E\u53EF\u7528\u4E8E\u56E2\u961F\u8BB0\u5FC6\uFF08Honcho\uFF09\u4E0E\u300C\u5207\u6362\u4E3A\u8C03\u5EA6 Agent\u300D\u7684\u5468\u671F\u540C\u6B65\uFF1B\u8C03\u5EA6\u8981\u6C42 Agent \u5C5E\u4E8E\u8BE5\u56E2\u961F\u3002" })] }), _jsxs("p", { className: "muted", "data-testid": "codex-args-preview", children: ["\u5B9E\u9645\u542F\u52A8\u53C2\u6570\uFF1A", _jsx("code", { children: values.args })] }), _jsxs("details", { children: [_jsx("summary", { children: "\u6682\u4E0D\u652F\u6301\uFF08\u4E0D\u505A\u5047\u5B9E\u73B0\uFF09" }), _jsx("ul", { children: CODEX_UNSUPPORTED.map((item) => _jsx("li", { className: "muted", children: item }, item)) })] })] }))] }), _jsxs("label", { className: "agent-field", children: [_jsx("span", { children: "\u81EA\u52A8\u5904\u7406\u6A21\u5F0F" }), _jsxs("select", { "aria-label": "\u81EA\u52A8\u5904\u7406\u6A21\u5F0F", value: values.autoProcessMode, onChange: (event) => setValues((previous) => ({ ...previous, autoProcessMode: event.target.value })), children: [_jsx("option", { value: "off", children: "\u5173\u95ED\uFF08\u4E0D\u81EA\u52A8\u9886\u53D6\uFF09" }), _jsx("option", { value: "assigned", children: "\u4EC5\u6307\u6D3E\u7ED9\u8BE5\u667A\u80FD\u4F53\u7684\u4EFB\u52A1" }), _jsx("option", { value: "labeled", children: "\u6309\u6807\u7B7E\u9886\u53D6" }), _jsx("option", { value: "all", children: "\u5168\u90E8\u53EF\u5904\u7406\u4EFB\u52A1" })] })] }), values.autoProcessMode === 'labeled' && (_jsxs("fieldset", { className: "agent-field", children: [_jsx("legend", { children: "\u81EA\u52A8\u9886\u53D6\u6807\u7B7E" }), eligibleLabels.length === 0 && _jsx("small", { children: "\u5148\u5728\u6807\u7B7E\u8BBE\u7F6E\u4E2D\u521B\u5EFA\u6807\u7B7E\u3002" }), eligibleLabels.map((label) => (_jsxs("label", { children: [_jsx("input", { type: "checkbox", checked: selectedLabels.includes(label.id) || selectedLabels.includes(label.name), onChange: (event) => set('autoProcessLabels', (event.target.checked
                                            ? [...selectedLabels, label.id]
                                            : selectedLabels.filter((value) => value !== label.id && value !== label.name)).join(',')) }), label.name] }, label.id))), errors['autoProcessLabels'] && _jsx("small", { role: "alert", children: errors['autoProcessLabels'] })] })), field('可选模型（逗号分隔）', 'models', { placeholder: 'gpt-5-codex, claude-sonnet-4' }), field('并发上限', 'maxConcurrentRuns', { type: 'number' })] }), mode === 'edit' && agentId && values.platformId === 'coze' && (_jsxs("fieldset", { className: "agent-field", "data-testid": "coze-profile", children: [_jsx("legend", { children: "\u6263\u5B50\u5E73\u53F0\u6863\u6848" }), cozeProfile ? (_jsxs(_Fragment, { children: [_jsx("ul", { children: cozeProfile.capabilities.map((item) => (_jsxs("li", { "data-testid": `coze-capability-${item.key}`, "data-state": item.state, children: [_jsx("strong", { children: item.label }), ' · ', { ready: '已验证', configured: '已配置（未验证）', blocked: '被阻塞', unsupported: '未开启/不支持' }[item.state] ?? item.state, ' · ', item.detail, item.next ? _jsxs("small", { className: "muted", children: ["\uFF08\u4E0B\u4E00\u6B65\uFF1A", item.next, "\uFF09"] }) : null] }, item.key))) }), cozeProfile.blocked.length > 0 && (_jsxs("div", { role: "status", children: [_jsx("strong", { children: "\u963B\u585E\u9879" }), _jsx("ul", { children: cozeProfile.blocked.map((item) => _jsx("li", { children: item }, item)) })] })), _jsxs("small", { className: "muted", children: ["MCP \u901A\u9053\uFF1A", cozeProfile.mcp.options.map((option) => `${option.label}${option.available ? '' : '（不可用）'}`).join('；')] }), _jsxs("small", { className: "muted", children: ["\u6682\u4E0D\u652F\u6301\uFF1A", cozeProfile.unsupported.join('；')] })] })) : _jsx("p", { className: "muted", children: "\u6B63\u5728\u8BFB\u53D6\u6263\u5B50\u6863\u6848\u2026" }), cozeEvidence.length > 0 && (_jsx("ul", { "data-testid": "coze-evidence", children: cozeEvidence.map((line) => _jsx("li", { children: line }, line)) }))] })), mode === 'edit' && agentId && (_jsxs("fieldset", { className: "agent-field", "data-testid": "agent-capabilities", children: [_jsx("legend", { children: "\u8FDE\u63A5\u4E0E\u80FD\u529B\u72B6\u6001" }), capabilities ? (_jsxs(_Fragment, { children: [_jsxs("p", { className: "muted", children: [capabilities.legacy ? '旧实例（按 adapterType 兼容）' : capabilities.connection, capabilities.restriction ? ` · ${capabilities.restriction}` : ''] }), _jsx("ul", { children: capabilities.items.map((item) => (_jsxs("li", { "data-testid": `capability-${item.key}`, "data-state": item.state, children: [_jsx("strong", { children: ({ mcp: 'MCP', honcho: 'Honcho', dispatcher: '调度者', executor: '执行者' })[item.key] }), ' · ', ({ ready: '已验证', configured: '已配置（未验证）', partial: '部分可用', unavailable: '不可用', unknown: '未知' })[item.state] ?? item.state, ' · ', item.detail] }, item.key))) })] })) : _jsx("p", { className: "muted", children: "\u6B63\u5728\u8BFB\u53D6\u80FD\u529B\u72B6\u6001\u2026" }), _jsxs("div", { className: "agent-capability-actions", children: [_jsx("button", { type: "button", onClick: () => void capabilityAction('test'), children: "\u6D4B\u8BD5\u8FDE\u63A5" }), _jsx("button", { type: "button", onClick: () => void capabilityAction('reconnect'), children: "\u91CD\u8FDE" }), _jsx("button", { type: "button", onClick: () => void capabilityAction('disconnect'), children: "\u65AD\u5F00" })] }), actionResult && _jsx("p", { className: "muted", role: "status", children: actionResult })] })), mode === 'edit' && agentId && codexProfile && (_jsxs("fieldset", { className: "agent-field", "data-testid": "codex-mcp-config", children: [_jsx("legend", { children: "Codex MCP \u4E0E\u8C03\u5EA6\u524D\u7F6E\u6761\u4EF6" }), _jsxs("p", { className: "muted", children: ["\u7248\u672C\uFF1A", codexProfile.installedVersion ?? '未探测', " \u00B7 \u6C99\u7BB1 ", codexProfile.launch.sandbox, " \u00B7 \u5BA1\u6279 ", codexProfile.launch.approval, " \u00B7 \u7ED3\u6784\u5316\u8F93\u51FA", codexProfile.structuredOutput.jsonl ? ' JSONL' : '', codexProfile.structuredOutput.outputSchema ? ' + JSON Schema' : ''] }), codexProfile.launch.rejected.length > 0 && (_jsxs("p", { className: "muted", role: "status", children: ["\u5DF2\u5FFD\u7565\u5386\u53F2\u53C2\u6570\uFF1A", codexProfile.launch.rejected.join('、'), "\uFF08\u5F53\u524D CLI \u4E0D\u63A5\u53D7\uFF09"] })), _jsxs("p", { className: "muted", "data-testid": "codex-dispatcher-state", children: ["\u8C03\u5EA6 Agent\uFF1A", codexProfile.team.canBeDispatcher ? '前置条件满足' : '暂不可用', " \u00B7 ", codexProfile.team.dispatcherReason] }), _jsx("p", { className: "muted", children: codexProfile.mcp.note }), codexProfile.mcp.options.map((option) => (_jsxs("div", { "data-testid": `codex-mcp-${option.mode}`, children: [_jsxs("p", { children: [_jsx("strong", { children: option.label }), " \u00B7 ", option.available ? '可用' : '不可用', option.reason ? ` · ${option.reason}` : ''] }), _jsxs("p", { className: "muted", children: ["\u5199\u5165 ", option.configPath, "\uFF0C\u51ED\u636E\u8BFB ", option.credentialEnv] }), _jsx("pre", { children: option.toml }), _jsxs("p", { className: "muted", children: ["\u6216\u6267\u884C\uFF1A", _jsx("code", { children: option.command })] })] }, option.mode)))] })), mode === 'edit' && agentId && (_jsxs("fieldset", { className: "agent-field", "data-testid": "agent-memory-connection", children: [_jsx("legend", { children: "\u56E2\u961F\u8BB0\u5FC6 \u00B7 Honcho" }), memory ? (_jsxs(_Fragment, { children: [_jsxs("p", { className: "muted", children: [memory.state === 'connected' ? '已连接' : '已停用（停止读写）', ' · 工作区 ', _jsx("code", { children: memory.workspace }), memory.configured ? '' : ' · Honcho 未配置'] }), _jsxs("p", { className: "muted", children: ["\u72EC\u7ACB\u6765\u6E90\u8EAB\u4EFD ", _jsx("code", { children: memory.sourceIdentity })] }), memory.lastCheck && (_jsxs("p", { className: "muted", "data-testid": "agent-memory-last-check", children: ["\u6700\u8FD1\u68C0\u6D4B\uFF1A", { ok: '通过', timeout: '超时', permission: '权限不足', error: '连接失败' }[memory.lastCheck.status], ' · ', memory.lastCheck.at, memory.lastCheck.detail ? ` · ${memory.lastCheck.detail}` : ''] }))] })) : (_jsx("p", { className: "muted", children: "\u5C1A\u672A\u7ED1\u5B9A\u56E2\u961F\u8BB0\u5FC6\u3002\u672A\u7ED1\u5B9A\u56E2\u961F\u6216\u65E7\u5B9E\u4F8B\u53EF\u5728\u6B64\u624B\u52A8\u7ED1\u5B9A\u3002" })), _jsxs("div", { className: "agent-capability-actions", children: [!memory && (_jsx("button", { type: "button", disabled: memoryBusy, onClick: () => void memoryAction('bind'), children: "\u7ED1\u5B9A" })), _jsx("button", { type: "button", disabled: memoryBusy || !memory, onClick: () => void memoryAction('check'), children: "\u68C0\u6D4B" }), _jsx("button", { type: "button", disabled: memoryBusy || !memory || memory.state === 'disconnected', onClick: () => void memoryAction('disconnect'), children: "\u505C\u7528" }), _jsx("button", { type: "button", disabled: memoryBusy || !memory || memory.state === 'connected', onClick: () => void memoryAction('reconnect'), children: "\u91CD\u8FDE" })] })] })), submitError && (_jsx("p", { className: "agent-form-error", role: "alert", children: submitError })), _jsxs("footer", { className: "agent-form-actions", children: [_jsx("button", { type: "button", onClick: onCancel, children: "\u53D6\u6D88" }), _jsx("button", { type: "button", disabled: busy, "data-testid": "agent-form-submit", onClick: () => void submit(), children: busy ? '保存中…' : '保存' })] })] }));
}
//# sourceMappingURL=AgentForm.js.map