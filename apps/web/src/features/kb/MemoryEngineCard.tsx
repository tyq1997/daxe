import { useCallback, useEffect, useState } from 'react';
import type { ApiClient } from '../../lib/api.ts';
import { agentTeamHeaders } from '../agents/team-auth.ts';
import type { TeamOption } from '../teams/team-context.ts';


interface SecretView {
  configured: boolean;
  masked: string | null;
  source: 'config' | 'env' | null;
}

interface EngineConfigView {
  backend: 'builtin';
  stored: boolean;
  embedding: { baseUrl: string; model: string; apiKey: SecretView };
  deriver: {
    enabled: boolean;
    batchThreshold: number;
    cooldownMs: number;
    baseUrl: string;
    model: string;
    apiKey: SecretView;
  };
  updatedAt: string | null;
}

interface MemoryStatus {
  configured: boolean;
  workspace: string;
  engine?: 'sqlite-fts5';
  message?: string;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : '请求失败';
}

export function MemoryEngineCard({
  api,
  teams,
  teamId: preferredTeamId,
}: {
  api: ApiClient;
  teams: readonly TeamOption[];
  /** 当前视图选中的团队；个人视图由组件取第一个可用团队。 */
  teamId?: string;
}): JSX.Element {
  const teamId = preferredTeamId || teams[0]?.id || '';
  const [open, setOpen] = useState(false);
  const [config, setConfig] = useState<EngineConfigView | null>(null);
  const [health, setHealth] = useState<MemoryStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [embeddingBaseUrl, setEmbeddingBaseUrl] = useState('');
  const [embeddingModel, setEmbeddingModel] = useState('');
  const [embeddingApiKey, setEmbeddingApiKey] = useState('');
  const [clearEmbeddingKey, setClearEmbeddingKey] = useState(false);
  const [deriverEnabled, setDeriverEnabled] = useState(true);
  const [deriverBaseUrl, setDeriverBaseUrl] = useState('');
  const [deriverModel, setDeriverModel] = useState('');
  const [deriverApiKey, setDeriverApiKey] = useState('');
  const [clearDeriverKey, setClearDeriverKey] = useState(false);
  const [deriverThreshold, setDeriverThreshold] = useState('15');
  const [deriverCooldownSec, setDeriverCooldownSec] = useState('600');

  const applyConfig = useCallback((next: EngineConfigView) => {
    setConfig(next);
    setEmbeddingBaseUrl(next.embedding.baseUrl);
    setEmbeddingModel(next.embedding.model);
    setEmbeddingApiKey('');
    setClearEmbeddingKey(false);
    setDeriverEnabled(next.deriver.enabled);
    setDeriverBaseUrl(next.deriver.baseUrl);
    setDeriverModel(next.deriver.model);
    setDeriverApiKey('');
    setClearDeriverKey(false);
    setDeriverThreshold(String(next.deriver.batchThreshold));
    setDeriverCooldownSec(String(Math.max(0, Math.round(next.deriver.cooldownMs / 1000))));
  }, []);

  const load = useCallback(async (signal?: AbortSignal) => {
    if (!teamId) return;
    const headers = agentTeamHeaders(teamId);
    const [nextConfig, nextHealth] = await Promise.all([
      api.get<EngineConfigView>('/api/agent-memory/engine-config', { query: { teamId }, headers, signal }),
      api.get<MemoryStatus>('/api/agent-memory/status', { query: { teamId }, headers, signal })
        .catch(() => null),
    ]);
    if (signal?.aborted) return;
    applyConfig(nextConfig);
    setHealth(nextHealth);
  }, [api, applyConfig, teamId]);

  useEffect(() => {
    if (!open || !teamId) return;
    const controller = new AbortController();
    setLoading(true);
    setError('');
    void load(controller.signal)
      .catch((cause) => { if (!controller.signal.aborted) setError(errorText(cause)); })
      .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [load, open, teamId]);

  const keyPayload = (value: string, clear: boolean) =>
    clear ? { apiKey: null } : value.trim() ? { apiKey: value.trim() } : {};

  const save = async () => {
    if (saving || !teamId) return;
    const threshold = Number(deriverThreshold);
    const cooldownSec = Number(deriverCooldownSec);
    if (!Number.isInteger(threshold) || threshold < 1 || threshold > 1000) {
      setError('Deriver 触发阈值须为 1–1000 的整数');
      return;
    }
    if (!Number.isFinite(cooldownSec) || cooldownSec < 0 || cooldownSec > 86_400) {
      setError('Deriver 冷却时间须为 0–86400 秒');
      return;
    }
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const next = await api.put<EngineConfigView>('/api/agent-memory/engine-config', {
        teamId,
        backend: 'builtin',
        embedding: {
          baseUrl: embeddingBaseUrl.trim(),
          model: embeddingModel.trim(),
          ...keyPayload(embeddingApiKey, clearEmbeddingKey),
        },
        deriver: {
          enabled: deriverEnabled,
          batchThreshold: threshold,
          cooldownMs: Math.round(cooldownSec * 1000),
          baseUrl: deriverBaseUrl.trim(),
          model: deriverModel.trim(),
          ...keyPayload(deriverApiKey, clearDeriverKey),
        },
      }, { headers: agentTeamHeaders(teamId) });
      applyConfig(next);
      const nextHealth = await api.get<MemoryStatus>('/api/agent-memory/status', {
        query: { teamId }, headers: agentTeamHeaders(teamId),
      }).catch(() => null);
      setHealth(nextHealth);
      setNotice('记忆引擎配置已保存并生效');
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setSaving(false);
    }
  };


  const statusText = health?.message ?? (config ? '内置 SQLite 记忆引擎' : '');
  return (
    <details
      className="lw-card memory-engine-card"
      data-testid="memory-engine-card"
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>
        <strong>记忆引擎配置</strong>
        <span className="lw-muted"> · {statusText || '加载中…'}</span>
      </summary>
      {!teamId && <p className="lw-muted">创建或加入团队后，即可配置记忆引擎。</p>}
      {teamId && <>
        {loading && <p role="status">正在读取记忆引擎配置…</p>}
        {error && <p role="alert" className="lw-error">{error}</p>}
        {config && <>
            <p className="lw-muted" data-testid="memory-engine-health">
              {health?.engine === 'sqlite-fts5'
                ? `${health.message ?? '内置轻量记忆引擎 · 在线'} · SQLite FTS5 + 可选向量/Deriver`
                  : '保存配置后立即生效'}
            </p>

            <fieldset>
              <legend>Embedding（可选，留空则仅 FTS5 词法检索）</legend>
              <label>Base URL
                <input type="url" value={embeddingBaseUrl} disabled={saving} placeholder="https://api.openai.com/v1"
                  onChange={(event) => setEmbeddingBaseUrl(event.target.value)} />
              </label>
              <label>模型
                <input value={embeddingModel} disabled={saving} placeholder="text-embedding-3-small"
                  onChange={(event) => setEmbeddingModel(event.target.value)} />
              </label>
              <label>API Key
                <input type="password" value={embeddingApiKey} disabled={saving} autoComplete="off"
                  placeholder={config.embedding.apiKey.configured
                    ? `已配置（${config.embedding.apiKey.masked ?? '已隐藏'}），留空保持不变`
                    : '可选'} onChange={(event) => setEmbeddingApiKey(event.target.value)} />
              </label>
              {config.embedding.apiKey.configured && <label>
                <input type="checkbox" checked={clearEmbeddingKey} disabled={saving}
                  onChange={(event) => setClearEmbeddingKey(event.target.checked)} />
                清除已保存的 Embedding 密钥
              </label>}
            </fieldset>
            <fieldset>
              <legend>轻量 Deriver（可选，低频事件驱动，无轮询）</legend>
              <label>
                <input type="checkbox" checked={deriverEnabled} disabled={saving}
                  onChange={(event) => setDeriverEnabled(event.target.checked)} />
                启用 Deriver 自动提炼结论
              </label>
              <label>触发阈值（新增记忆条数）
                <input type="number" min={1} max={1000} value={deriverThreshold} disabled={saving}
                  onChange={(event) => setDeriverThreshold(event.target.value)} />
              </label>
              <label>冷却时间（秒）
                <input type="number" min={0} max={86400} value={deriverCooldownSec} disabled={saving}
                  onChange={(event) => setDeriverCooldownSec(event.target.value)} />
              </label>
              <label>Base URL（留空可复用 Embedding）
                <input type="url" value={deriverBaseUrl} disabled={saving} placeholder="https://api.openai.com/v1"
                  onChange={(event) => setDeriverBaseUrl(event.target.value)} />
              </label>
              <label>模型
                <input value={deriverModel} disabled={saving} placeholder="gpt-4o-mini"
                  onChange={(event) => setDeriverModel(event.target.value)} />
              </label>
              <label>API Key
                <input type="password" value={deriverApiKey} disabled={saving} autoComplete="off"
                  placeholder={config.deriver.apiKey.configured
                    ? `已配置（${config.deriver.apiKey.masked ?? '已隐藏'}），留空保持不变`
                    : '可选，留空可复用 Embedding'} onChange={(event) => setDeriverApiKey(event.target.value)} />
              </label>
              {config.deriver.apiKey.configured && <label>
                <input type="checkbox" checked={clearDeriverKey} disabled={saving}
                  onChange={(event) => setClearDeriverKey(event.target.checked)} />
                清除已保存的 Deriver 密钥
              </label>}
            </fieldset>

          <div className="memory-engine-card__actions">
            <button type="button" className="lw-primary" disabled={saving}
              onClick={() => void save()}>{saving ? '保存中…' : '保存并生效'}</button>
            <span className="lw-muted">密钥保存到保险库，界面只显示掩码。</span>
          </div>
        </>}

        {notice && <p role="status" data-testid="memory-engine-notice">{notice}</p>}
      </>}
    </details>
  );
}
