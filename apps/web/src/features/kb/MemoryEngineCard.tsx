import { useCallback, useEffect, useMemo, useState } from 'react';
import type { ApiClient } from '../../lib/api.ts';
import { agentTeamHeaders } from '../agents/team-auth.ts';
import type { TeamOption } from '../teams/team-context.ts';

type EngineMode = 'builtin' | 'honcho';

interface SecretView {
  configured: boolean;
  masked: string | null;
  source: 'config' | 'env' | null;
}

interface EngineConfigView {
  backend: EngineMode;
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
  honcho: { baseUrl: string; workspacePrefix: string; apiKey: SecretView };
  updatedAt: string | null;
}

interface MemoryStatus {
  configured: boolean;
  workspace: string;
  engine?: 'honcho' | 'sqlite-fts5';
  message?: string;
}

interface MigrationStats {
  ok: true;
  switchedToBuiltin: boolean;
  sessionsScanned: number;
  sessionsMigrated: number;
  messagesScanned: number;
  messagesMigrated: number;
  duplicatesSkipped: number;
  unmappedSessions: number;
  durationMs: number;
}

interface LocalMemoryState {
  status: string;
  percent: number;
  message: string;
  error: string | null;
}

interface DesktopEngineBridge {
  enableLocalHoncho?: () => Promise<LocalMemoryState>;
  disableLocalHoncho?: () => Promise<LocalMemoryState>;
  shutdownWslMemory?: () => Promise<{ ok: boolean; message: string }>;
}

function desktopBridge(): DesktopEngineBridge | undefined {
  return typeof window === 'undefined'
    ? undefined
    : (window as unknown as { daexDesktop?: DesktopEngineBridge }).daexDesktop;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : '请求失败';
}

function StatsLine({ stats }: { stats: MigrationStats }): JSX.Element {
  return (
    <div data-testid="memory-migration-stats" role="status">
      <p>
        已迁移 <strong>{stats.sessionsMigrated}</strong> 个会话、<strong>{stats.messagesMigrated}</strong> 条消息，
        跳过 <strong>{stats.duplicatesSkipped}</strong> 条重复
        {stats.unmappedSessions > 0 ? `，${stats.unmappedSessions} 个会话归入兜底作用域` : ''}，
        耗时 {stats.durationMs} ms。
      </p>
      <p className="lw-muted">
        扫描 {stats.sessionsScanned} 个会话 / {stats.messagesScanned} 条消息
        {stats.switchedToBuiltin ? ' · 已切回内置 SQLite 记忆引擎' : ''}
      </p>
    </div>
  );
}

export function MemoryEngineCard({
  api,
  teams,
  teamId: preferredTeamId,
  onMigrated,
}: {
  api: ApiClient;
  teams: readonly TeamOption[];
  /** 当前视图选中的团队；个人视图由组件取第一个可用团队。 */
  teamId?: string;
  onMigrated?: () => void;
}): JSX.Element {
  const bridge = useMemo(desktopBridge, []);
  const teamId = preferredTeamId || teams[0]?.id || '';
  const [open, setOpen] = useState(false);
  const [config, setConfig] = useState<EngineConfigView | null>(null);
  const [health, setHealth] = useState<MemoryStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [mode, setMode] = useState<EngineMode>('builtin');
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
  const [honchoBaseUrl, setHonchoBaseUrl] = useState('');
  const [honchoPrefix, setHonchoPrefix] = useState('daxe');
  const [honchoApiKey, setHonchoApiKey] = useState('');
  const [clearHonchoKey, setClearHonchoKey] = useState(false);
  const [migrating, setMigrating] = useState(false);
  const [migration, setMigration] = useState<MigrationStats | null>(null);
  const [migrationError, setMigrationError] = useState('');
  const [localBusy, setLocalBusy] = useState(false);
  const [localMessage, setLocalMessage] = useState('');

  const applyConfig = useCallback((next: EngineConfigView) => {
    setConfig(next);
    setMode(next.backend);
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
    setHonchoBaseUrl(next.honcho.baseUrl);
    setHonchoPrefix(next.honcho.workspacePrefix);
    setHonchoApiKey('');
    setClearHonchoKey(false);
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
        backend: mode,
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
        honcho: {
          baseUrl: honchoBaseUrl.trim(),
          workspacePrefix: honchoPrefix.trim(),
          ...keyPayload(honchoApiKey, clearHonchoKey),
        },
      }, { headers: agentTeamHeaders(teamId) });
      applyConfig(next);
      const nextHealth = await api.get<MemoryStatus>('/api/agent-memory/status', {
        query: { teamId }, headers: agentTeamHeaders(teamId),
      }).catch(() => null);
      setHealth(nextHealth);
      setNotice(next.backend === 'builtin'
        ? '已保存并生效：内置轻量混合记忆引擎 · 在线'
        : nextHealth?.configured
          ? '已保存并生效：外置 Honcho 服务'
          : '已保存；外置 Honcho 尚缺 URL / API Key');
      if (next.backend === 'builtin' && bridge?.disableLocalHoncho) {
        const stopped = await bridge.disableLocalHoncho().catch(() => null);
        if (stopped?.message) setLocalMessage(stopped.message);
      }
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setSaving(false);
    }
  };

  const migrate = async () => {
    if (migrating || !teamId) return;
    setMigrating(true);
    setMigration(null);
    setMigrationError('');
    setNotice('');
    try {
      const stats = await api.post<MigrationStats>('/api/agent-memory/migrate-from-honcho', { teamId }, {
        headers: agentTeamHeaders(teamId),
      });
      setMigration(stats);
      setNotice('迁移完成，已切回内置 SQLite 记忆引擎');
      await load().catch(() => undefined);
      onMigrated?.();
    } catch (cause) {
      setMigrationError(errorText(cause));
    } finally {
      setMigrating(false);
    }
  };

  const enableLocal = async () => {
    if (localBusy || !bridge?.enableLocalHoncho) return;
    setLocalBusy(true);
    setLocalMessage('');
    try {
      const state = await bridge.enableLocalHoncho();
      setLocalMessage(state.error ? `${state.message}：${state.error}` : state.message);
      if (state.status === 'ready') {
        setMode('honcho');
        if (!honchoBaseUrl.trim()) setHonchoBaseUrl('http://127.0.0.1:38742');
        setNotice('本机 Honcho 已就绪，点击「保存并生效」切换到它');
      }
    } catch (cause) {
      setLocalMessage(errorText(cause));
    } finally {
      setLocalBusy(false);
    }
  };

  const releaseWsl = async () => {
    if (localBusy || !bridge?.shutdownWslMemory) return;
    if (!window.confirm('将执行 wsl --shutdown，停止所有 WSL 发行版并释放 Vmmem 内存。确定继续？')) return;
    setLocalBusy(true);
    try {
      const result = await bridge.shutdownWslMemory();
      setLocalMessage(result.message);
    } catch (cause) {
      setLocalMessage(errorText(cause));
    } finally {
      setLocalBusy(false);
    }
  };

  const statusText = health
    ? health.engine === 'sqlite-fts5'
      ? health.message ?? '内置轻量记忆引擎 · 在线'
      : health.engine === 'honcho'
        ? `外置 Honcho 服务 · ${health.configured ? '已配置' : '未配置'}`
        : health.configured ? '已配置' : '未配置'
    : config
      ? config.backend === 'builtin' ? '内置轻量混合引擎（推荐・免 WSL）' : '外置 Honcho 服务'
      : '';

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
          <fieldset className="memory-engine-card__mode">
            <legend>记忆后端</legend>
            <label>
              <input type="radio" name="memory-engine-mode" value="builtin" checked={mode === 'builtin'}
                disabled={saving} onChange={() => setMode('builtin')} />
              内置轻量混合引擎（推荐・免 WSL）
            </label>
            <label>
              <input type="radio" name="memory-engine-mode" value="honcho" checked={mode === 'honcho'}
                disabled={saving} onChange={() => setMode('honcho')} />
              外置 Honcho 服务
            </label>
            <p className="lw-muted" data-testid="memory-engine-health">
              {health?.engine === 'sqlite-fts5'
                ? `${health.message ?? '内置轻量记忆引擎 · 在线'} · SQLite FTS5 + 可选向量/Deriver`
                : health?.engine === 'honcho'
                  ? `外置 Honcho · ${health.configured ? '已配置' : '未配置'}`
                  : '保存配置后立即生效'}
            </p>
          </fieldset>

          {mode === 'builtin' ? <>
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
          </> : <fieldset>
            <legend>外置 / 云端 Honcho</legend>
            <label>Base URL
              <input type="url" value={honchoBaseUrl} disabled={saving} placeholder="https://api.honcho.dev"
                onChange={(event) => setHonchoBaseUrl(event.target.value)} />
            </label>
            <label>工作区前缀
              <input value={honchoPrefix} disabled={saving} placeholder="daxe"
                onChange={(event) => setHonchoPrefix(event.target.value)} />
            </label>
            <label>API Key
              <input type="password" value={honchoApiKey} disabled={saving} autoComplete="off"
                placeholder={config.honcho.apiKey.configured
                  ? `已配置（${config.honcho.apiKey.masked ?? '已隐藏'}），留空保持不变`
                  : '外置 HTTPS 服务必填'} onChange={(event) => setHonchoApiKey(event.target.value)} />
            </label>
            {config.honcho.apiKey.configured && <label>
              <input type="checkbox" checked={clearHonchoKey} disabled={saving}
                onChange={(event) => setClearHonchoKey(event.target.checked)} />
              清除已保存的 Honcho 密钥
            </label>}
            {bridge?.enableLocalHoncho && <div className="memory-engine-card__local">
              <button type="button" className="lw-secondary" disabled={saving || localBusy}
                onClick={() => void enableLocal()}>
                {localBusy ? '正在处理…' : '启动旧本机 Honcho（WSL）'}
              </button>
              <p className="lw-muted">
                仅在你显式点击时才启动 WSL 本机 Honcho；默认的 Daxe 不再需要它。
              </p>
            </div>}
          </fieldset>}

          <div className="memory-engine-card__actions">
            <button type="button" className="lw-primary" disabled={saving || migrating}
              onClick={() => void save()}>{saving ? '保存中…' : '保存并生效'}</button>
            <span className="lw-muted">密钥保存到保险库，界面只显示掩码。</span>
          </div>
        </>}

        <fieldset className="memory-engine-card__migration">
          <legend>从旧 Honcho 一键迁移</legend>
          <p className="lw-muted">
            遍历当前团队/项目/个人的旧 Honcho 会话与消息，按批幂等导入内置 SQLite 引擎；
            完成后自动切回内置引擎。
          </p>
          <button type="button" className="lw-secondary" disabled={migrating || saving || loading}
            data-testid="memory-migrate-btn" onClick={() => void migrate()}>
            {migrating ? '正在迁移…' : '从旧 Honcho 一键迁移'}
          </button>
          {migrating && <div aria-live="polite" role="status">
            <p>正在读取旧 Honcho 的会话与消息并写入内置记忆库，请稍候…</p>
            <progress style={{ width: '100%', maxWidth: 420, height: 6 }} />
          </div>}
          {migrationError && <p role="alert" className="lw-error">{migrationError}</p>}
          {migration && <StatsLine stats={migration} />}
          {migration && bridge?.shutdownWslMemory && <div className="memory-engine-card__local">
            <button type="button" className="lw-secondary" disabled={localBusy}
              data-testid="memory-release-wsl-btn" onClick={() => void releaseWsl()}>
              {localBusy ? '正在释放…' : '释放 WSL 内存（wsl --shutdown）'}
            </button>
            <p className="lw-muted">可选：停止所有 WSL 发行版，释放旧本机 Honcho 占用的 Vmmem 内存。</p>
          </div>}
        </fieldset>
        {notice && <p role="status" data-testid="memory-engine-notice">{notice}</p>}
        {localMessage && <p role="status" className="lw-muted">{localMessage}</p>}
      </>}
    </details>
  );
}
