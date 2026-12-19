import { useEffect, useId, useRef, useState } from 'react';
import { findAgentPlatform } from '@daex/core/agent-platforms';
import type { ApiClient } from '../../lib/api.ts';
import type { InstalledAgent } from '../agents/types.ts';
import {
  AgentMemoryImportFields,
  importAgentMemory,
  useAgentMemoryImport,
  type ImportTeam,
} from '../agents/AgentMemoryImport.tsx';
import { agentTeamHeaders } from '../agents/team-auth.ts';
import { WorkBuddyCliLogin } from '../agents/WorkBuddyCliLogin.tsx';

interface Preset {
  key: string;
  name: string;
  localCli: boolean;
  command: string | null;
}

interface Found extends InstalledAgent {
  presetKey: string;
}

const scanning = { busy: true, total: 0, done: 0, items: [] as Found[], error: '' };

function installation(item: InstalledAgent): string {
  if (item.status === 'error') return '找到程序，版本检测失败';
  if (item.status === 'unauthenticated') return '已安装，待登录';
  return item.version ? `已安装 · ${item.version}` : '已安装';
}

export interface AgentStepNavigation {
  formId: string;
  advance(): void;
  setBusy(busy: boolean): void;
}

export function AgentStep({
  client,
  teamId,
  teams = [],
  navigation,
}: {
  client: ApiClient;
  teamId?: string | null;
  teams?: readonly ImportTeam[];
  navigation?: AgentStepNavigation;
}) {
  const [attempt, setAttempt] = useState(0);
  const [scan, setScan] = useState(scanning);
  const [selected, setSelected] = useState('');
  const [saving, setSaving] = useState(false);
  const [added, setAdded] = useState<Record<string, string>>({});
  const [checkedKeys, setCheckedKeys] = useState<string[]>([]);
  const [confirming, setConfirming] = useState(false);
  const [error, setError] = useState('');
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const sending = useRef(false);
  const memory = useAgentMemoryImport();
  const [message, setMessage] = useState('');
  const current = scan.items.find((item) => item.presetKey === selected);
  const agentId = added[selected];

  useEffect(() => {
    const el = dialog.current;
    if (!el) return;
    if (confirming && !el.open) {
      if (el.showModal) el.showModal();
      else el.setAttribute('open', '');
    } else if (!confirming && el.open) {
      if (el.close) el.close();
      else el.removeAttribute('open');
    }
  }, [confirming]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setScan(scanning);
    setSelected('');
    setCheckedKeys([]);
    setMessage('');
    async function inspect() {
      const [{ items }, registered] = await Promise.all([
        client.get<{ items: Preset[] }>('/api/agents/presets', { signal }),
        client.get<{
          items: {
            id: string;
            presetKey: string | null;
            teamId?: string | null;
            deviceId?: string | null;
          }[];
        }>('/api/agents', {
          signal,
          query: { mine: 'true', enabled: 'true', teamId: teamId || undefined },
        }),
      ]);
      if (signal.aborted) return;
      setAdded(
        Object.fromEntries(
          registered.items
            .filter((a) => a.presetKey && !a.deviceId && (a.teamId ?? null) === (teamId || null))
            .map((a) => [a.presetKey!, a.id]),
        ),
      );
      const candidates = items.filter((p) => (p.localCli && p.command) || p.key === 'workbuddy');
      setScan({ ...scanning, total: candidates.length });
      const results = await Promise.allSettled(
        candidates.map(async (preset): Promise<Found | null> => {
          try {
            const response = await client.post<{ items: InstalledAgent[] }>(
              '/api/agents/detect-installed',
              { presetKey: preset.key },
              { signal, timeoutMs: 25_000 },
            );
            const item = response.items[0];
            if (!item) throw new Error('本机检测没有返回结果，请重试');
            if (item.status === 'error' && !item.command && !item.detail)
              throw new Error(`${preset.name} 检测失败，请重试`);
            return item.status === 'missing' ? null : { ...item, presetKey: preset.key };
          } finally {
            if (!signal.aborted) setScan((previous) => ({ ...previous, done: previous.done + 1 }));
          }
        }),
      );
      if (signal.aborted) return;
      const found = results.flatMap((r) => (r.status === 'fulfilled' && r.value ? [r.value] : []));
      const failed = results.find((r) => r.status === 'rejected');
      setScan({
        busy: false,
        total: candidates.length,
        done: candidates.length,
        items: found,
        error: failed
          ? failed.reason instanceof Error
            ? failed.reason.message
            : '部分安装检测失败，请重试'
          : '',
      });
    }
    void inspect().catch((error: unknown) => {
      if (!signal.aborted)
        setScan({
          ...scanning,
          busy: false,
          error: error instanceof Error ? error.message : '检测失败，请重试',
        });
    });
    return () => controller.abort();
  }, [client, teamId, attempt]);

  async function connect(advance = false) {
    if (!current || scan.busy || sending.current) return;
    const imported = memory.validate();
    if (imported === false) {
      setConfirming(false);
      return;
    }
    sending.current = true;
    setSaving(true);
    navigation?.setBusy(true);
    setError('');
    setMessage('');
    let id = agentId;
    try {
      const platform = findAgentPlatform(current.id);
      if (!id) {
        const agent = await client.post<{ id: string }>(
          '/api/agents',
          {
            name: current.name,
            presetKey: current.presetKey,
            ...(platform ? { platformId: platform.id } : {}),
            ...(current.command ? { command: current.command } : {}),
            ...(teamId ? { teamId } : {}),
          },
          { headers: agentTeamHeaders(teamId) },
        );
        id = agent.id;
        setAdded((previous) => ({ ...previous, [selected]: agent.id }));
      }
      if (imported) await importAgentMemory(client, id, imported);
      memory.reset();
      setMessage(
        platform?.connection === 'bridge'
          ? `已添加 ${current.name}，请在连接详情完成 MCP 授权。`
          : `已接入 ${current.name}${imported?.mode === 'local' ? '，可在记忆库查看导入进度。' : ''}`,
      );
      if (advance && dialog.current?.isConnected) {
        setConfirming(false);
        navigation?.advance();
      }
    } catch (cause) {
      const why = cause instanceof Error ? cause.message : '请重试';
      setError(id && imported ? `智能体已添加，记忆导入未完成。重试只会导入记忆。${why}` : why);
    } finally {
      sending.current = false;
      setSaving(false);
      navigation?.setBusy(false);
    }
  }

  async function connectSelectedBatch() {
    const targets = scan.items.filter(
      (item) => checkedKeys.includes(item.presetKey) && !added[item.presetKey] && item.status !== 'error',
    );
    if (!targets.length || scan.busy || sending.current) return;
    sending.current = true;
    setSaving(true);
    navigation?.setBusy(true);
    setError('');
    setMessage('');
    const createdNames: string[] = [];
    try {
      for (const item of targets) {
        const platform = findAgentPlatform(item.id);
        const agent = await client.post<{ id: string }>(
          '/api/agents',
          {
            name: item.name,
            presetKey: item.presetKey,
            ...(platform ? { platformId: platform.id } : {}),
            ...(item.command ? { command: item.command } : {}),
            ...(teamId ? { teamId } : {}),
          },
          { headers: agentTeamHeaders(teamId) },
        );
        setAdded((previous) => ({ ...previous, [item.presetKey]: agent.id }));
        createdNames.push(item.name);
      }
      setCheckedKeys((prev) => prev.filter((k) => !targets.some((t) => t.presetKey === k)));
      setMessage(`已批量接入：${createdNames.join('、')}`);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '批量接入失败，请重试');
    } finally {
      sending.current = false;
      setSaving(false);
      navigation?.setBusy(false);
    }
  }

  return (
    <form
      id={navigation?.formId}
      className="wizard-step wizard-step--agent"
      data-testid="step-agent"
      onSubmit={(event) => {
        event.preventDefault();
        if (sending.current || confirming) return;
        if (!current || (agentId && !memory.enabled)) {
          navigation?.advance();
          return;
        }
        if (memory.validate() !== false) {
          setError('');
          setConfirming(true);
        }
      }}
    >
      {scan.busy ? (
        <div className="wizard-scan-progress" role="status">
          <label htmlFor="agent-scan-progress">
            正在检测本机安装{scan.total > 0 && `（${scan.done}/${scan.total}）`}
          </label>
          <progress
            id="agent-scan-progress"
            max={scan.total || 1}
            value={scan.total ? scan.done : undefined}
          />
        </div>
      ) : (
        <>
          {scan.error && (
            <p className="wizard-error" role="alert">
              {scan.error}
            </p>
          )}
          {scan.items.length > 0 ? (
            <>
              <label className="wizard-field" htmlFor="agent-preset-select">
                <span className="wizard-field__label">
                  选择智能体<span className="wizard-field__required">可选</span>
                </span>
                <span className="wizard-select-wrap">
                  <select
                    id="agent-preset-select"
                    className="wizard-select"
                    data-testid="agent-select"
                    value={selected}
                    disabled={saving}
                    onChange={(event) => {
                      setSelected(event.target.value);
                      memory.reset();
                      setMessage('');
                      setError('');
                    }}
                  >
                    <option value="">请选择智能体</option>
                    {scan.items.map((item) => (
                      <option
                        key={item.presetKey}
                        value={item.presetKey}
                        disabled={item.status === 'error'}
                      >
                        {item.name} · {installation(item)}
                      </option>
                    ))}
                  </select>
                  <span className="wizard-select__arrow" aria-hidden="true">
                    ▾
                  </span>
                </span>
              </label>
              <div className="wizard-field" data-testid="agent-batch-list">
                <span className="wizard-field__label">
                  批量选择接入<span className="wizard-field__required">可多选</span>
                </span>
                <div className="wizard-batch-grid">
                  {scan.items.map((item) => {
                    const isAdded = Boolean(added[item.presetKey]);
                    const isChecked = checkedKeys.includes(item.presetKey);
                    const disabled = saving || item.status === 'error' || isAdded;
                    return (
                      <label
                        key={`batch-${item.presetKey}`}
                        className={`wizard-batch-item${isChecked || isAdded ? ' is-checked' : ''}${disabled ? ' is-disabled' : ''}`}
                      >
                        <input
                          type="checkbox"
                          className="wizard-batch-checkbox"
                          checked={isAdded || isChecked}
                          disabled={disabled}
                          onChange={(event) => {
                            const nextChecked = event.target.checked;
                            setCheckedKeys((prev) =>
                              nextChecked ? [...new Set([...prev, item.presetKey])] : prev.filter((k) => k !== item.presetKey),
                            );
                          }}
                        />
                        <span className="wizard-batch-meta">
                          <strong>{item.name}</strong>
                          <small>{installation(item)}{isAdded ? ' · 已接入' : ''}</small>
                        </span>
                      </label>
                    );
                  })}
                </div>
              </div>
            </>
          ) : (
            !scan.error && <p role="status">未检测到支持的本机智能体。</p>
          )}
          {(current?.presetKey === 'workbuddy' || checkedKeys.includes('workbuddy')) && (
            <WorkBuddyCliLogin />
          )}
          {current?.detail && <p className="wizard-field__hint">{current.detail}</p>}
          {current && <AgentMemoryImportFields editor={memory} teams={teams} disabled={saving} />}
          <div className="wizard-actions">
            <button
              type="button"
              className="wizard-button"
              disabled={saving}
              data-testid="agent-detect"
              onClick={() => {
                memory.reset();
                setError('');
                setScan(scanning);
                setAttempt((n) => n + 1);
              }}
            >
              重新检测
            </button>
            {checkedKeys.some((k) => !added[k]) && (
              <button
                type="button"
                className="wizard-button is-primary"
                data-testid="agent-batch-connect"
                disabled={saving}
                onClick={() => void connectSelectedBatch()}
              >
                {saving ? '处理中…' : `批量接入所选（${checkedKeys.filter((k) => !added[k]).length}）`}
              </button>
            )}
            {scan.items.length > 0 && (
              <button
                type="button"
                className="wizard-button is-primary"
                data-testid="agent-connect"
                disabled={!current || saving || (!!agentId && !memory.enabled)}
                onClick={() => void connect()}
              >
                {saving ? '处理中…' : agentId ? (memory.enabled ? '导入记忆' : '已接入') : '接入'}
              </button>
            )}
            <a href="#/agents?add=1">更多接入方式</a>
          </div>
        </>
      )}
      {message && (
        <p className="wizard-hint" role="status" data-testid="agent-status">
          {message}
        </p>
      )}
      {error && !confirming && (
        <p className="wizard-error" role="alert">
          {error}
        </p>
      )}
      <dialog
        ref={dialog}
        className="approval-dialog"
        aria-labelledby={titleId}
        onCancel={(event) => {
          event.preventDefault();
          if (!sending.current) setConfirming(false);
        }}
      >
        <div className="approval-dialog__panel">
          <h3 className="approval-dialog__title" id={titleId}>
            {agentId ? `为 ${current?.name} 导入记忆？` : `是否接入 ${current?.name}？`}
          </h3>
          {error && (
            <p className="wizard-error" role="alert">
              {error}
            </p>
          )}
          <div className="approval-dialog__actions">
            <button type="button" disabled={saving} onClick={() => setConfirming(false)}>
              返回选择
            </button>
            <button
              type="button"
              disabled={saving}
              onClick={() => {
                setConfirming(false);
                navigation?.advance();
              }}
            >
              {agentId ? '暂不导入' : '暂不接入'}
            </button>
            <button
              type="button"
              className="wizard-button is-primary"
              disabled={saving}
              onClick={() => void connect(true)}
            >
              {saving ? '处理中…' : agentId ? '确认导入并继续' : '确认接入并继续'}
            </button>
          </div>
        </div>
      </dialog>
    </form>
  );
}
