import { createElement, useEffect, useState } from 'react';
import { createApiClient } from "../../lib/api.js";
/**
 * 向导前 3 步的真实表单（TAN-10041）：
 * - workspace：保存本机默认工作目录（服务端 ~/.daex/workspace.json，run 未指定 repoPath 时使用）；
 * - agent：从预设接入一个 agent（POST /api/agents）；
 * - issue：创建第一个 issue（POST /api/onboarding/issue）。
 *
 * 所有请求走 createApiClient()（自动带 x-daex-token），不裸 fetch；
 * client / adapters 可注入，便于 DOM 测试。
 */
export const WORKSPACE_STORAGE_KEY = 'daex.workspace';
export function WorkspaceStep({ initial = '', client, onSave }) {
    const [path, setPath] = useState(initial);
    const [saved, setSaved] = useState(null);
    const [error, setError] = useState('');
    const desktopAvailable = typeof window !== 'undefined' && typeof window.daexDesktop?.chooseDirectory === 'function';
    const choose = async () => {
        if (!window.daexDesktop?.chooseDirectory)
            return;
        try {
            const picked = await window.daexDesktop.chooseDirectory();
            if (picked) {
                setPath(picked);
                setError('');
            }
            // 取消（null）不报错
        }
        catch (cause) {
            setError(cause instanceof Error ? cause.message : '无法打开文件夹选择器');
        }
    };
    const save = async () => {
        const value = path.trim();
        if (!value) {
            setError('请填写工作目录');
            return;
        }
        setError('');
        try {
            const api = client ?? createApiClient();
            const result = await api.post('/api/onboarding/workspace', { path: value });
            try {
                localStorage.setItem(WORKSPACE_STORAGE_KEY, result.path);
            }
            catch {
                /* 隐私模式忽略 */
            }
            setSaved(result.path);
            onSave?.(result.path);
        }
        catch (cause) {
            setError(cause instanceof Error ? cause.message : '保存工作目录失败');
        }
    };
    useEffect(() => {
        if (!path.trim())
            return;
        const timer = setTimeout(() => void save(), 500);
        return () => clearTimeout(timer);
    }, [path]);
    return createElement('div', { className: 'wizard-step wizard-step--workspace', 'data-testid': 'step-workspace' }, createElement('label', { className: 'wizard-field' }, '工作目录路径（服务端执行目录）'), createElement('div', { className: 'wizard-path-row' }, createElement('input', {
        'aria-label': '工作目录路径',
        'data-testid': 'workspace-input',
        value: path,
        placeholder: '/Users/me/projects 或 C:\\work\\repo',
        onChange: (event) => setPath(event.target.value),
        onBlur: () => void save(),
    }), desktopAvailable
        ? createElement('button', {
            type: 'button',
            className: 'wizard-button',
            'data-testid': 'workspace-choose',
            onClick: () => void choose(),
        }, '选择文件夹…')
        : null), desktopAvailable
        ? null
        : createElement('p', { className: 'wizard-hint', 'data-testid': 'workspace-browser-hint' }, '浏览器模式无法读取系统文件夹，请手动输入绝对路径。'), saved
        ? createElement('p', { className: 'wizard-hint', 'data-testid': 'workspace-saved' }, `已保存：${saved}`)
        : null, error
        ? createElement('p', { className: 'wizard-error', role: 'alert', 'data-testid': 'workspace-error' }, error)
        : null);
}
function defaultListPresets(client) {
    return client.get('/api/agents/presets').then((data) => data.items ?? []);
}
function defaultCreateAgent(client, preset) {
    return client.post('/api/agents', {
        name: preset.name,
        adapterType: preset.key,
        command: preset.command,
        args: preset.args,
    });
}
function detectBadge(entry) {
    if (!entry || entry.state === 'unknown')
        return '未检测';
    if (entry.state === 'checking')
        return '检测中…';
    if (entry.state === 'installed')
        return entry.version ? `已检测 v${entry.version}` : '已检测';
    return '未安装';
}
export function AgentStep({ api = {} }) {
    const client = api.client ?? createApiClient();
    const [presets, setPresets] = useState([]);
    const [selected, setSelected] = useState('');
    const [status, setStatus] = useState('');
    const [busy, setBusy] = useState(false);
    const [detecting, setDetecting] = useState(false);
    const [detect, setDetect] = useState({});
    const runDetect = async (preset) => {
        setDetect((previous) => ({ ...previous, [preset.key]: { state: 'checking' } }));
        try {
            const result = api.detect
                ? await api.detect(preset)
                : await client.post('/api/agents/detect', {
                    command: preset.command,
                    args: preset.detectArgs ?? ['--version'],
                    timeoutMs: 2_500,
                });
            setDetect((previous) => ({
                ...previous,
                [preset.key]: {
                    state: result.installed ? 'installed' : 'missing',
                    version: result.version ?? null,
                    detail: result.detail ?? null,
                },
            }));
        }
        catch (error) {
            setDetect((previous) => ({
                ...previous,
                [preset.key]: {
                    state: 'missing',
                    detail: error instanceof Error ? error.message : '检测失败',
                },
            }));
        }
    };
    useEffect(() => {
        let cancelled = false;
        void (api.listPresets ? api.listPresets() : defaultListPresets(client))
            .then((items) => {
            if (cancelled)
                return;
            setPresets(items);
            // 保留 DSH 默认值（预设列表第一位），没有 DSH 时回退第一项。
            setSelected(items.find((item) => item.key === 'dsh')?.key ?? items[0]?.key ?? '');
        })
            .catch((error) => {
            if (!cancelled)
                setStatus(error instanceof Error ? error.message : '加载预设失败');
        });
        return () => {
            cancelled = true;
        };
    }, [api]);
    // 选中项自动探测（仅生产/注入 client 时），让用户一眼看到“已检测/未安装”。
    useEffect(() => {
        if (!selected)
            return;
        if (!api.detect && !api.client)
            return;
        const preset = presets.find((item) => item.key === selected);
        if (!preset || preset.localCli === false)
            return;
        if (detect[selected] && detect[selected].state !== 'unknown')
            return;
        void runDetect(preset);
    }, [selected, presets]);
    const detectAll = async () => {
        setDetecting(true);
        try {
            await Promise.all(presets.filter((preset) => preset.localCli !== false).map((preset) => runDetect(preset)));
        }
        finally {
            setDetecting(false);
        }
    };
    const connect = async () => {
        const preset = presets.find((item) => item.key === selected);
        if (!preset)
            return;
        setBusy(true);
        setStatus('');
        try {
            const created = await (api.createAgent ? api.createAgent(preset) : defaultCreateAgent(client, preset));
            setStatus(`已接入 ${preset.name}（${created.id.slice(0, 8)}）`);
        }
        catch (error) {
            setStatus(error instanceof Error ? error.message : '接入失败');
        }
        finally {
            setBusy(false);
        }
    };
    const current = presets.find((item) => item.key === selected);
    const currentDetect = selected ? detect[selected] : undefined;
    return createElement('div', { className: 'wizard-step wizard-step--agent', 'data-testid': 'step-agent' }, createElement('div', { className: 'wizard-field' }, createElement('label', { className: 'wizard-field__label', htmlFor: 'agent-preset-select' }, '选择 CLI 预设', createElement('span', { className: 'wizard-field__required' }, '必选')), createElement('div', { className: 'wizard-select-wrap' }, createElement('select', {
        id: 'agent-preset-select',
        className: 'wizard-select',
        'aria-label': '选择 CLI 预设',
        'aria-describedby': 'agent-preset-hint',
        'data-testid': 'agent-select',
        value: selected,
        disabled: presets.length === 0,
        onChange: (event) => {
            setSelected(event.target.value);
            setStatus('');
        },
    }, presets.length === 0
        ? createElement('option', { value: '' }, '加载预设中…')
        : presets.map((preset) => createElement('option', { key: preset.key, value: preset.key }, `${preset.name}（${preset.command}） · ${detectBadge(detect[preset.key])}`))), createElement('span', { className: 'wizard-select__arrow', 'aria-hidden': 'true' }, '▾')), createElement('p', { className: 'wizard-field__hint', id: 'agent-preset-hint' }, '点击展开下拉框，可用 ↑/↓ 选择、Enter 确认；默认 DSH。')), current
        ? createElement('div', { className: 'wizard-preset', 'data-testid': 'agent-preset-detail' }, createElement('div', { className: 'wizard-preset__head' }, createElement('strong', null, current.name), createElement('span', {
            className: `wizard-badge is-${currentDetect?.state ?? 'unknown'}`,
            'data-testid': 'agent-preset-status',
            'data-state': currentDetect?.state ?? 'unknown',
        }, detectBadge(currentDetect))), createElement('p', { className: 'wizard-preset__desc' }, current.description ?? `${current.command} ${current.args.join(' ')}`), currentDetect?.detail
            ? createElement('p', { className: 'wizard-preset__detail' }, currentDetect.detail)
            : null)
        : null, createElement('div', { className: 'wizard-actions' }, createElement('button', {
        type: 'button',
        className: 'wizard-button',
        disabled: detecting || presets.length === 0,
        'data-testid': 'agent-detect',
        onClick: () => void detectAll(),
    }, detecting ? '检测中…' : '检测本机安装'), createElement('button', {
        type: 'button',
        className: 'wizard-button is-primary',
        disabled: busy || !current,
        'data-testid': 'agent-connect',
        onClick: () => void connect(),
    }, busy ? '接入中…' : '接入')), status ? createElement('p', { className: 'wizard-hint', 'data-testid': 'agent-status' }, status) : null);
}
export function IssueStep({ api = {} }) {
    const client = api.client ?? createApiClient();
    const [title, setTitle] = useState('');
    const [description, setDescription] = useState('');
    const [status, setStatus] = useState('');
    const [busy, setBusy] = useState(false);
    const create = async () => {
        if (!title.trim()) {
            setStatus('标题必填');
            return;
        }
        setBusy(true);
        setStatus('');
        try {
            const input = { title: title.trim(), ...(description.trim() ? { description: description.trim() } : {}) };
            const issue = await (api.createIssue
                ? api.createIssue(input)
                : client.post('/api/onboarding/issue', input));
            setStatus(`已创建 ${issue.identifier}`);
        }
        catch (error) {
            setStatus(error instanceof Error ? error.message : '创建失败');
        }
        finally {
            setBusy(false);
        }
    };
    return createElement('div', { className: 'wizard-step wizard-step--issue', 'data-testid': 'step-issue' }, createElement('input', {
        'aria-label': '事项标题',
        'data-testid': 'issue-title',
        placeholder: '用一句话描述要完成的事',
        value: title,
        onChange: (event) => setTitle(event.target.value),
    }), createElement('textarea', {
        'aria-label': '事项描述（可选）',
        'data-testid': 'issue-description',
        rows: 3,
        value: description,
        onChange: (event) => setDescription(event.target.value),
    }), createElement('button', { type: 'button', disabled: busy, 'data-testid': 'issue-create', onClick: () => void create() }, busy ? '创建中…' : '创建事项'), status ? createElement('p', { className: 'wizard-hint', 'data-testid': 'issue-status' }, status) : null);
}
//# sourceMappingURL=WizardStepForms.js.map