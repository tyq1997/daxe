import { createApiClient } from "../../lib/api.js";
import { createElement, useCallback, useEffect, useMemo, useState } from 'react';
async function getJson(path) {
    try {
        const res = await fetch(path);
        if (!res.ok)
            return null;
        return (await res.json());
    }
    catch {
        return null;
    }
}
/** 拉取自动化面板数据（队列/最近/审计）。 */
export async function loadSnapshot() {
    const [queue, recent, audit, status] = await Promise.all([
        getJson('/api/dispatch/queue'),
        getJson('/api/dispatch/recent?limit=20'),
        getJson('/api/dispatch/audit?limit=30'),
        getJson('/api/dispatch/status'),
    ]);
    const auditItems = audit?.items ?? [];
    return {
        queue: queue?.items ?? [],
        recent: recent?.items ?? [],
        audit: auditItems,
        ...(status ? { loopEnabled: status.loopEnabled } : {}),
        paused: {
            global: status?.paused ?? auditItems.find((item) => item.detail === 'global:*')?.action === 'pause',
            agents: [],
            projects: [],
        },
    };
}
/** 暂停/恢复：scope=global|agent|project。 */
export async function setPaused(scope, paused, refId = '') {
    try {
        await createApiClient().post('/api/dispatch/control', { scope, ...(refId ? { refId } : {}), paused });
        return true;
    }
    catch {
        return false;
    }
}
/** 手动触发一轮调度（运维/调试用）。 */
export async function triggerTick() {
    try {
        await createApiClient().post('/api/dispatch/tick');
        return true;
    }
    catch {
        return false;
    }
}
/** 自动处理模式设置。 */
export async function setAgentMode(agentId, mode, labelIds) {
    try {
        await createApiClient().request(`/api/agents/${encodeURIComponent(agentId)}/auto-mode`, {
            method: 'PUT', body: { mode, ...(labelIds ? { labelIds } : {}) },
        });
        return true;
    }
    catch {
        return false;
    }
}
/** 自动化面板：全局暂停开关、队列、最近派单、审计。 */
export function AutomationPanel({ snapshot, onPause, onTick } = {}) {
    const [data, setData] = useState(snapshot ?? null);
    const [busy, setBusy] = useState(false);
    const refresh = useCallback(async () => {
        setData(await loadSnapshot());
    }, []);
    useEffect(() => {
        if (snapshot) {
            setData(snapshot);
            return;
        }
        void refresh();
        const timer = setInterval(() => void refresh(), 10_000);
        return () => clearInterval(timer);
    }, [refresh, snapshot]);
    const pause = async (next) => {
        setBusy(true);
        try {
            await setPaused('global', next);
            onPause?.(next);
            await refresh();
        }
        finally {
            setBusy(false);
        }
    };
    const snapshotData = data ?? { queue: [], recent: [], audit: [], paused: { global: false, agents: [], projects: [] } };
    return createElement('section', { className: 'automation-panel' }, createElement('h1', { className: 'automation-panel__title' }, '自动派单'), createElement('div', { className: 'automation-panel__controls' }, createElement('button', {
        type: 'button',
        'data-action': snapshotData.paused.global ? 'resume' : 'pause',
        disabled: busy,
        onClick: () => void pause(!snapshotData.paused.global),
    }, snapshotData.paused.global ? '恢复自动派单' : '暂停自动派单'), createElement('button', {
        type: 'button',
        'data-action': 'tick',
        disabled: busy,
        onClick: () => {
            onTick?.();
            void triggerTick().then(refresh);
        },
    }, '立即扫描一次')), createElement('p', { className: 'automation-panel__state' }, snapshotData.paused.global ? '已暂停（运行中的任务继续）' : data?.loopEnabled ? '定时扫描已开启' : '本机定时扫描未开启，可手动扫描，外部 Agent 可主动领取'), createElement('h2', null, `队列（${snapshotData.queue.length}）`), snapshotData.queue.length === 0
        ? createElement('p', { className: 'automation-panel__empty' }, '队列为空')
        : createElement('ul', { className: 'automation-queue' }, ...snapshotData.queue.map((job) => createElement('li', { key: job.issueId, className: 'automation-queue__item', 'data-state': job.state }, `${job.issueId} → ${job.agentId} · ${job.state} · attempts=${job.attempts}`))), createElement('h2', null, '最近派单'), snapshotData.recent.length === 0
        ? createElement('p', { className: 'automation-panel__empty' }, '还没有派单记录')
        : createElement('ul', { className: 'automation-recent' }, ...snapshotData.recent.slice(0, 10).map((job) => createElement('li', { key: job.issueId, className: 'automation-recent__item', 'data-state': job.state }, `${job.issueId} · ${job.state}${job.lastError ? ` · ${job.lastError.slice(0, 60)}` : ''}`))), createElement('h2', null, '审计'), createElement('ul', { className: 'automation-audit' }, ...snapshotData.audit.slice(0, 10).map((item) => createElement('li', { key: item.id }, `${item.action} ${item.issueId ?? ''} ${item.detail ?? ''}`))), createElement(SchedulePanel));
}
/** TAN-11027：按团队/项目配置调度 Agent、频率、暂停、立即运行与同步历史。 */
export function SchedulePanel() {
    const client = useMemo(() => createApiClient(), []);
    const [form, setForm] = useState({ scope: 'team', refId: '', agentId: '', frequencySeconds: '300', goal: '' });
    const [configs, setConfigs] = useState([]);
    const [runs, setRuns] = useState([]);
    const [message, setMessage] = useState('');
    const refresh = useCallback(async () => {
        try {
            const [configData, runData] = await Promise.all([
                client.get('/api/schedule/configs'),
                client.get('/api/schedule/runs?limit=20'),
            ]);
            setConfigs(configData.items ?? []);
            setRuns(runData.items ?? []);
        }
        catch (error) {
            setMessage(error instanceof Error ? error.message : '读取调度配置失败');
        }
    }, [client]);
    useEffect(() => { void refresh(); }, [refresh]);
    const update = (key, value) => setForm((prev) => ({ ...prev, [key]: value }));
    const save = async () => {
        try {
            await client.request('/api/schedule/configs', {
                method: 'PUT', body: {
                    scope: form.scope,
                    refId: form.refId.trim(),
                    agentId: form.agentId.trim(),
                    frequencySeconds: Number(form.frequencySeconds),
                    ...(form.goal.trim() ? { goal: form.goal.trim() } : {}),
                },
            });
            setMessage('调度配置已保存');
            await refresh();
        }
        catch (error) {
            setMessage(error instanceof Error ? error.message : '保存失败');
        }
    };
    const act = async (path, payload) => {
        try {
            const result = await client.post(path, payload);
            setMessage(result.state ? `同步完成：${result.state} · ${result.changed ?? 0} 项变化` : '操作成功');
            await refresh();
        }
        catch (error) {
            setMessage(error instanceof Error ? error.message : '操作失败');
        }
    };
    return createElement('section', { className: 'schedule-panel', 'data-testid': 'schedule-panel' }, createElement('h2', null, '调度与周期同步'), createElement('p', { className: 'muted' }, '选择调度 Agent、团队或项目、目标与频率；暂停只停止新轮次，立即运行可手动触发。'), createElement('div', { className: 'schedule-panel__form' }, createElement('select', {
        'aria-label': '调度范围', value: form.scope,
        onChange: (event) => update('scope', event.target.value),
    }, createElement('option', { value: 'team' }, '团队'), createElement('option', { value: 'project' }, '项目')), createElement('input', { 'aria-label': '团队或项目 ID', value: form.refId, placeholder: '团队/项目 ID', onChange: (e) => update('refId', e.target.value) }), createElement('input', { 'aria-label': '调度 Agent ID', value: form.agentId, placeholder: '调度 Agent ID', onChange: (e) => update('agentId', e.target.value) }), createElement('input', { 'aria-label': '频率（秒）', type: 'number', value: form.frequencySeconds, onChange: (e) => update('frequencySeconds', e.target.value) }), createElement('input', { 'aria-label': '同步目标', value: form.goal, placeholder: '同步目标（可选）', onChange: (e) => update('goal', e.target.value) }), createElement('button', { type: 'button', onClick: () => void save() }, '保存配置')), createElement('ul', { className: 'schedule-configs' }, ...configs.map((config) => createElement('li', { key: config.id }, `${config.scope}:${config.refId} → ${config.agentId} · ${config.frequencySeconds}s · ${config.paused ? '已暂停' : config.nextRunAt ?? '待运行'}`, createElement('button', {
        type: 'button',
        onClick: () => void act('/api/schedule/pause', { scope: config.scope, refId: config.refId, paused: !config.paused }),
    }, config.paused ? '恢复' : '暂停'), createElement('button', {
        type: 'button',
        onClick: () => void act('/api/schedule/run-now', { scope: config.scope, refId: config.refId }),
    }, '立即运行')))), createElement('h3', null, '最近同步'), createElement('ul', { className: 'schedule-runs' }, ...runs.map((run) => createElement('li', { key: run.id }, `${run.scope}:${run.refId} · ${run.state} · ${run.changed} 项 · ${run.detail ?? ''}`))), message ? createElement('p', { role: 'status' }, message) : null);
}
//# sourceMappingURL=AutomationPanel.js.map