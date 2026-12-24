import { createHash, randomUUID } from 'node:crypto';
import { remoteSteerToken } from './remote-steering.ts';
import { readRemoteLoad } from './remote-load.ts';
import { currentRemoteQuestion, ensureQuestionTable, type RemoteQuestion } from './remote-questions.ts';
import type { NativeChatMessage, NativeChatSettings, NativeChatSnapshot, NativeChatSummary, NativeChatTurn } from '@daex/adapters';
import type { DbHandle } from '../../db/client.ts';
import { runInBatches } from '../../lib/background-queue.ts';
import type { AgentRecord } from './native-sessions.ts';
import { readAgentRemotePlatform, type RemoteBridgePlatform, type RemoteLoginPlatform } from './remote-bridges.ts';

export function ensureRemoteChatTables(db: DbHandle): void {
  ensureQuestionTable(db);
  db.sqlite.exec(`CREATE TABLE IF NOT EXISTS remote_chat_links (
    agent_id TEXT NOT NULL, session_id TEXT NOT NULL, native_id TEXT NOT NULL,
    PRIMARY KEY(agent_id, session_id), UNIQUE(agent_id, native_id)
  )`);
  db.sqlite.exec(`CREATE TABLE IF NOT EXISTS remote_chat_presence (
    agent_id TEXT PRIMARY KEY, first_poll TEXT NOT NULL, last_poll TEXT NOT NULL
  )`);
  db.sqlite.exec(`CREATE TABLE IF NOT EXISTS remote_chat_sessions (
    agent_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    title TEXT NOT NULL,
    cwd TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL,
    PRIMARY KEY (agent_id, session_id)
  )`);
  db.sqlite.exec(`CREATE TABLE IF NOT EXISTS remote_chat_messages (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    role TEXT NOT NULL,
    content TEXT NOT NULL,
    created_at TEXT NOT NULL
  )`);
  db.sqlite.exec('CREATE INDEX IF NOT EXISTS idx_remote_chat_msgs_session ON remote_chat_messages (agent_id, session_id, created_at)');
  db.sqlite.exec(`CREATE TABLE IF NOT EXISTS remote_chat_outbox (
    id TEXT PRIMARY KEY,
    agent_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    prompt TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending',
    reply TEXT,
    error TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  )`);
  const outboxCols = db.sqlite.prepare("PRAGMA table_info('remote_chat_outbox')").all() as Array<{ name: string }>;
  if (!outboxCols.some(col => col.name === 'cancel_requested')) {
    db.sqlite.exec('ALTER TABLE remote_chat_outbox ADD COLUMN cancel_requested INTEGER NOT NULL DEFAULT 0');
  }
  db.sqlite.exec('CREATE INDEX IF NOT EXISTS idx_remote_active ON remote_chat_outbox(agent_id, status, session_id)');
  if (!outboxCols.some((col) => col.name === 'progress_json')) {
    db.sqlite.exec('ALTER TABLE remote_chat_outbox ADD COLUMN progress_json TEXT');
  }
  if (!outboxCols.some((col) => col.name === 'progress_seq')) {
    db.sqlite.exec('ALTER TABLE remote_chat_outbox ADD COLUMN progress_seq INTEGER NOT NULL DEFAULT 0');
  }
  db.sqlite.exec(`CREATE TABLE IF NOT EXISTS remote_chat_outbox_images (
    outbox_id TEXT PRIMARY KEY,
    images TEXT NOT NULL
  )`);
  db.sqlite.exec(`CREATE TABLE IF NOT EXISTS remote_chat_outbox_options (
    outbox_id TEXT PRIMARY KEY,
    model TEXT,
    effort TEXT,
    remote_git TEXT
  )`);
  const optionCols = db.sqlite.prepare("PRAGMA table_info('remote_chat_outbox_options')").all() as Array<{ name: string }>;
  if (!optionCols.some((col) => col.name === 'remote_git')) {
    db.sqlite.exec('ALTER TABLE remote_chat_outbox_options ADD COLUMN remote_git TEXT');
  }
  if (!optionCols.some((col) => col.name === 'permission')) {
    db.sqlite.exec('ALTER TABLE remote_chat_outbox_options ADD COLUMN permission TEXT');
  }
  if (!optionCols.some((col) => col.name === 'auto')) {
    db.sqlite.exec('ALTER TABLE remote_chat_outbox_options ADD COLUMN auto INTEGER');
  }
  if (!optionCols.some((col) => col.name === 'non_interactive')) {
    db.sqlite.exec('ALTER TABLE remote_chat_outbox_options ADD COLUMN non_interactive INTEGER');
  }
  db.sqlite.exec(`CREATE TABLE IF NOT EXISTS remote_chat_models (
    agent_id TEXT PRIMARY KEY,
    models_json TEXT NOT NULL,
    current_model TEXT,
    updated_at TEXT NOT NULL
  )`);
  // TAN-11232：远端 WorkBuddy 心跳协议 v4 的登录态与登录指令状态。
  // 只保留白名单登录地址与脱敏后的错误文本，不存储任何授权凭据。
  const modelColumns = db.sqlite.prepare("PRAGMA table_info('remote_chat_models')").all() as Array<{ name: string }>;
  for (const [name, type] of [
    ['auth_state', 'TEXT'],
    ['auth_url', 'TEXT'],
    ['user_code', 'TEXT'],
    ['guidance', 'TEXT'],
    ['auth_error', 'TEXT'],
    ['auth_updated_at', 'TEXT'],
  ] as const) {
    if (!modelColumns.some((col) => col.name === name)) {
      db.sqlite.exec(`ALTER TABLE remote_chat_models ADD COLUMN ${name} ${type}`);
    }
  }
  db.sqlite.exec(`CREATE TABLE IF NOT EXISTS remote_workbuddy_login (
    agent_id TEXT PRIMARY KEY,
    request_id TEXT NOT NULL,
    status TEXT NOT NULL,
    auth_url TEXT,
    error TEXT,
    requested_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    platform TEXT,
    user_code TEXT,
    guidance TEXT
  )`);
  const loginColumns = db.sqlite.prepare("PRAGMA table_info('remote_workbuddy_login')").all() as Array<{ name: string }>;
  for (const [name, type] of [
    ['platform', 'TEXT'],
    ['user_code', 'TEXT'],
    ['guidance', 'TEXT'],
  ] as const) {
    if (!loginColumns.some((col) => col.name === name)) {
      db.sqlite.exec(`ALTER TABLE remote_workbuddy_login ADD COLUMN ${name} ${type}`);
    }
  }
  db.sqlite.exec('CREATE INDEX IF NOT EXISTS idx_remote_chat_outbox_agent ON remote_chat_outbox (agent_id, status, created_at)');
}

export interface RemoteEffortOption {
  id: string;
  label: string;
  description?: string;
}

export interface RemoteModelOption {
  id: string;
  label?: string;
  description?: string;
  group?: string;
  efforts?: RemoteEffortOption[];
  defaultEffort?: string;
}

const DSH_PROVIDER_GROUPS: Readonly<Record<string, string>> = {
  'deepseek-account': 'DeepSeek 账号',
  'deepseek-official': 'DeepSeek 官方 API',
  'volcengine-ark': '火山方舟',
};

const DSH_KNOWN_MODEL_LABELS: Readonly<Record<string, string>> = {
  'deepseek-flash': 'DeepSeek-V4.1-Flash',
  'deepseek-v4-1-flash': 'DeepSeek-V4.1-Flash',
  'deepseek-v4-1-flash-261017': 'DeepSeek-V4.1-Flash',
  'deepseek-v4-pro': 'DeepSeek-V4-Pro',
  'deepseek-v4-flash': 'deepseek-v4-flash',
  'deepseek-chat': 'DeepSeek-Chat',
  'deepseek-reasoner': 'DeepSeek-Reasoner',
};

const WORKBUDDY_KNOWN_MODEL_LABELS: Readonly<Record<string, string>> = {
  hy4flash: 'Hy4 flash 付费版',
  'hy4flash-free': 'Hy4 flash 免费版',
};

const REASONING_EFFORT_LABELS: Readonly<Record<string, string>> = {
  none: '关闭',
  minimal: '极低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '很高（Extra High）',
  max: 'Max',
  ultra: 'Ultra',
};

export function parseDshModelTuple(modelId: string): { provider: string; model: string } | null {
  const trimmed = modelId.trim();
  if (!trimmed.startsWith('[')) return null;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (
      Array.isArray(parsed) &&
      parsed.length >= 2 &&
      typeof parsed[0] === 'string' &&
      typeof parsed[1] === 'string' &&
      parsed[0].trim() &&
      parsed[1].trim()
    ) {
      return { provider: parsed[0].trim(), model: parsed[1].trim() };
    }
  } catch {
    // 非 JSON 元组格式忽略
  }
  return null;
}

export function formatRemoteEffortLabel(id: string, rawLabel?: string): string {
  const cleanId = id.trim();
  const cleanLabel = rawLabel?.trim() || '';
  const lowerId = cleanId.toLowerCase();
  const localized = REASONING_EFFORT_LABELS[lowerId];
  if (localized && (!cleanLabel || cleanLabel.toLowerCase() === lowerId)) {
    return localized;
  }
  return cleanLabel || cleanId;
}

/**
 * 统一规范远程模型的展示名称与分组，确保云电脑及各类远程 Agent 的模型显示与本机完全一致：
 * - DSH JSON 元组 `["provider","model"]` → 映射为本机一致的中文提供方分组与模型名称；
 * - WorkBuddy 已知模型（hy4flash / hy4flash-free）→ 映射为本机一致的中文说明；
 * - 其余已提供人类可读 label 的模型保持原值。
 */
export function formatRemoteModelDisplay(
  id: string,
  rawLabel?: string,
  rawGroup?: string,
): { label: string; group?: string } {
  const cleanId = id.trim();
  const cleanLabel = rawLabel?.trim() || '';
  const cleanGroup = rawGroup?.trim() || '';
  const tuple = parseDshModelTuple(cleanId);
  if (tuple) {
    const mappedGroup = DSH_PROVIDER_GROUPS[tuple.provider] ?? (cleanGroup || tuple.provider);
    const hasCustomLabel = Boolean(cleanLabel && cleanLabel !== cleanId && cleanLabel !== tuple.model);
    const label = hasCustomLabel
      ? cleanLabel
      : (DSH_KNOWN_MODEL_LABELS[tuple.model] ?? tuple.model);
    return { label, group: mappedGroup };
  }
  const wbLabel = WORKBUDDY_KNOWN_MODEL_LABELS[cleanId];
  if (wbLabel && (!cleanLabel || cleanLabel === cleanId)) {
    return { label: wbLabel, ...(cleanGroup ? { group: cleanGroup } : {}) };
  }
  const dshKnown = DSH_KNOWN_MODEL_LABELS[cleanId];
  if (dshKnown && (!cleanLabel || cleanLabel === cleanId)) {
    return { label: dshKnown, ...(cleanGroup ? { group: cleanGroup } : {}) };
  }
  const mappedGroup = cleanGroup ? (DSH_PROVIDER_GROUPS[cleanGroup] ?? cleanGroup) : undefined;
  return {
    label: cleanLabel || cleanId,
    ...(mappedGroup ? { group: mappedGroup } : {}),
  };
}

/** TAN-11237：归一化平台上报的 effort 选项（字符串或 {id,label,description}）。 */
export function normalizeRemoteEfforts(input: ReadonlyArray<unknown> | undefined): RemoteEffortOption[] {
  if (!Array.isArray(input)) return [];
  const seen = new Map<string, RemoteEffortOption>();
  for (const raw of input) {
    let id = '';
    let label = '';
    let description: string | undefined;
    if (typeof raw === 'string') {
      id = raw.trim();
      label = formatRemoteEffortLabel(id);
    } else if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const item = raw as { id?: unknown; label?: unknown; description?: unknown };
      if (typeof item.id !== 'string') continue;
      id = item.id.trim();
      label = formatRemoteEffortLabel(id, typeof item.label === 'string' ? item.label : undefined);
      if (typeof item.description === 'string' && item.description.trim()) description = item.description.trim();
    }
    if (!id || seen.has(id)) continue;
    seen.set(id, { id, label: label || id, ...(description ? { description } : {}) });
    if (seen.size >= 12) break;
  }
  return [...seen.values()];
}

export function normalizeRemoteModels(
  input: ReadonlyArray<string | RemoteModelOption>,
  fallbackEfforts?: ReadonlyArray<unknown>,
  options: { platform?: RemoteBridgePlatform | null } = {},
): NativeChatSettings['models'] {
  const fallback = normalizeRemoteEfforts(fallbackEfforts);
  const seen = new Map<string, NativeChatSettings['models'][number]>();
  for (const item of input) {
    if (typeof item === 'string') {
      const id = item.trim();
      if (!id || seen.has(id)) continue;
      const display = formatRemoteModelDisplay(id);
      seen.set(id, {
        id,
        label: display.label,
        ...(display.group ? { group: display.group } : {}),
        efforts: fallback.map((effort) => ({ ...effort })),
      });
      continue;
    }
    const id = item?.id?.trim();
    if (!id) continue;
    const efforts = Array.isArray(item.efforts) && item.efforts.length
      ? item.efforts
          .filter((e) => e && typeof e.id === 'string' && e.id.trim())
          .map((e) => ({
            id: e.id.trim(),
            label: formatRemoteEffortLabel(e.id, e.label),
            ...(e.description?.trim() ? { description: e.description.trim() } : {}),
          }))
      : fallback.map((effort) => ({ ...effort }));
    const display = formatRemoteModelDisplay(id, item.label, item.group);
    seen.set(id, {
      id,
      label: display.label,
      ...(item.description?.trim() ? { description: item.description.trim() } : {}),
      ...(display.group ? { group: display.group } : {}),
      efforts,
      ...(item.defaultEffort?.trim() ? { defaultEffort: item.defaultEffort.trim() } : {}),
    });
  }
  const result = [...seen.values()];
  // 本机 Codex 模型目录不包一层固定的 "OpenAI" 分组，远程 Codex 保持同样平铺展示。
  if (
    options.platform === 'codex' &&
    result.length > 0 &&
    result.every((entry) => !entry.group || entry.group === 'OpenAI')
  ) {
    for (const entry of result) delete entry.group;
  }
  return result;
}

export function saveRemoteChatModels(
  db: DbHandle,
  agentId: string,
  models: ReadonlyArray<string | RemoteModelOption>,
  currentModel?: string | null,
  efforts?: ReadonlyArray<unknown>,
): NativeChatSettings['models'] {
  ensureRemoteChatTables(db);
  let normalized = normalizeRemoteModels(models, efforts);
  // 有些桥接只上报全局 efforts（例如 Antigravity 心跳的 efforts 数组），
  // 此时把全局选项应用到已缓存的模型目录上，不能因为 models 为空丢掉它。
  if (!normalized.length && efforts?.length) {
    try {
      const existing = db.sqlite.prepare('SELECT models_json AS modelsJson FROM remote_chat_models WHERE agent_id = ?')
        .get(agentId) as { modelsJson?: string } | undefined;
      const parsed = JSON.parse(existing?.modelsJson ?? '[]') as unknown;
      if (Array.isArray(parsed)) {
        normalized = normalizeRemoteModels(parsed as Array<string | RemoteModelOption>, efforts);
      }
    } catch { /* ignore malformed cache */ }
  }
  const now = new Date().toISOString();
  const cleanCurrent = currentModel?.trim() || null;
  if (normalized.length > 0 || cleanCurrent) {
    db.sqlite.prepare(`
      INSERT INTO remote_chat_models (agent_id, models_json, current_model, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(agent_id) DO UPDATE SET
        models_json = CASE WHEN excluded.models_json <> '[]' THEN excluded.models_json ELSE remote_chat_models.models_json END,
        current_model = COALESCE(excluded.current_model, remote_chat_models.current_model),
        updated_at = excluded.updated_at
    `).run(agentId, JSON.stringify(normalized), cleanCurrent, now);
  }
  if (normalized.length > 0) {
    const existing = db.sqlite.prepare('SELECT available_models, model_ref FROM agents WHERE id = ?')
      .get(agentId) as { available_models: string | null; model_ref: string | null } | undefined;
    if (existing) {
      let currentList: string[] = [];
      try {
        const parsed = JSON.parse(existing.available_models || '[]') as unknown;
        if (Array.isArray(parsed)) currentList = parsed.filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
      } catch { /* ignore malformed JSON */ }
      const merged = [...new Set([...normalized.map((m) => m.id), ...currentList])].slice(0, 120);
      const nextModelRef = existing.model_ref?.trim() || cleanCurrent || normalized[0]?.id || null;
      db.sqlite.prepare('UPDATE agents SET available_models = ?, model_ref = COALESCE(NULLIF(model_ref, \'\'), ?), updated_at = ? WHERE id = ?')
        .run(JSON.stringify(merged), nextModelRef, now, agentId);
    }
  }
  return normalized;
}

export const REMOTE_AUTH_STATES = [
  'missing',
  'installing',
  'signed-out',
  'signed-in',
  'unknown',
] as const;
export type RemoteAuthState = (typeof REMOTE_AUTH_STATES)[number];
/** 兼容既有 WorkBuddy 导出名。 */
export const REMOTE_WORKBUDDY_AUTH_STATES = REMOTE_AUTH_STATES;
export type RemoteWorkBuddyAuthState = RemoteAuthState;

export function normalizeRemoteAuthState(value: unknown): RemoteAuthState | null {
  return typeof value === 'string' &&
    (REMOTE_AUTH_STATES as readonly string[]).includes(value)
    ? (value as RemoteAuthState)
    : null;
}

export function normalizeRemoteWorkBuddyAuthState(value: unknown): RemoteWorkBuddyAuthState | null {
  return normalizeRemoteAuthState(value);
}

function parseRemoteAuthUrl(raw: unknown): URL | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (!value || value.length > 2048) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  if (url.username || url.password) return null;
  if (url.port && url.port !== '443') return null;
  return url;
}

/**
 * TAN-11232/11237：登录地址双层白名单校验的服务端副本。
 * 只允许 WorkBuddy 国内站官方登录页，拒绝近似域名、错误路径与带凭据的 URL。
 */
export function validateRemoteWorkBuddyAuthUrl(raw: unknown): string | null {
  const url = parseRemoteAuthUrl(raw);
  if (!url) return null;
  if (url.origin !== 'https://copilot.tencent.com' || url.pathname !== '/login') return null;
  return url.href;
}

/** Codex Device Auth：仅放行 auth.openai.com / chatgpt.com 的 HTTPS 地址。 */
export function validateRemoteCodexAuthUrl(raw: unknown): string | null {
  const url = parseRemoteAuthUrl(raw);
  if (!url) return null;
  if (!['auth.openai.com', 'chatgpt.com'].includes(url.hostname.toLowerCase())) return null;
  return url.href;
}

/** Antigravity OAuth：仅放行 accounts.google.com；桥接端已校验一次，服务端再校验。 */
export function validateRemoteAntigravityAuthUrl(raw: unknown): string | null {
  const url = parseRemoteAuthUrl(raw);
  if (!url) return null;
  if (url.hostname.toLowerCase() !== 'accounts.google.com') return null;
  return url.href;
}

export function validateRemoteAuthUrl(platform: RemoteLoginPlatform, raw: unknown): string | null {
  if (platform === 'workbuddy') return validateRemoteWorkBuddyAuthUrl(raw);
  if (platform === 'codex') return validateRemoteCodexAuthUrl(raw);
  if (platform === 'antigravity') return validateRemoteAntigravityAuthUrl(raw);
  // Trae 远程登录只在远端终端执行 traecli login，桥接不产生也不需要浏览器登录地址。
  if (platform === 'trae') return null;
  return null;
}

/** Codex 设备码：与桥接端相同的 4-8 位分组格式（ABCD-1234）。 */
export function validateRemoteCodexUserCode(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim().toUpperCase();
  if (value.length > 32) return null;
  return /^[A-Z0-9]{4,8}(?:-[A-Z0-9]{4,8}){1,2}$/.test(value) ? value : null;
}

export interface RemoteGuidanceCheck {
  guidance: string | null;
  authUrl: string | null;
  rejected: boolean;
}

/**
 * Antigravity 的 agy login 引导文本可携带 OAuth 地址。
 * 若文本中出现任何非 accounts.google.com 的 URL，整段引导拒绝落库/回传。
 */
export function checkRemoteAntigravityGuidance(raw: unknown): RemoteGuidanceCheck {
  if (raw === null || raw === undefined) return { guidance: null, authUrl: null, rejected: false };
  if (typeof raw !== 'string') return { guidance: null, authUrl: null, rejected: true };
  const text = raw.trim().slice(0, 6000);
  if (!text) return { guidance: null, authUrl: null, rejected: false };
  let authUrl: string | null = null;
  const matches = text.match(/https?:\/\/[^\s<>"'`]+/gi) ?? [];
  for (const match of matches) {
    const candidate = match.replace(/[),.;!?\]}]+$/g, '');
    if (!candidate) continue;
    const valid = validateRemoteAntigravityAuthUrl(candidate);
    if (!valid) return { guidance: null, authUrl: null, rejected: true };
    if (!authUrl) authUrl = valid;
  }
  return { guidance: text, authUrl, rejected: false };
}

/**
 * 把错误摘要、CLI 输出等自由文本中的凭据字段统一脱敏。
 * 同时覆盖中继凭据（key/mcpKey/channel）与 Codex auth.json 的令牌字段
 * （access_token / refresh_token / id_token / OPENAI_API_KEY），避免它们
 * 经由远端错误摘要进入日志、页面或接口响应。
 */
export function redactCredentialText(value: string): string {
  return value
    .replace(/daxe_agent_[\w-]{24,}/g, '[已隐藏授权凭据]')
    .replace(/Bearer\s+[\w.~+/=-]{16,}/gi, 'Bearer [已隐藏授权凭据]')
    .replace(
      /"(?:key|mcpKey|channel|token|access_token|refresh_token|id_token|idToken|OPENAI_API_KEY|openai_api_key|api[_-]?key|apiKey|password|secret)"\s*:\s*"[^"]*"/gi,
      '"[已隐藏授权凭据]"',
    )
    .replace(/\b(?:sk|ghp|gho|github_pat|xox[baprs])[-_][\w-]{16,}/g, '[已隐藏授权凭据]')
    .replace(
      /\b(?:key|mcpKey|token|access_token|refresh_token|id_token|idToken|OPENAI_API_KEY|openai_api_key|api[_-]?key|apiKey|password|secret)\b\s*[=:]\s*["']?[^\s"',}]+/gi,
      '[已隐藏授权凭据]',
    )
    .replace(/(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/g, '[已隐藏授权凭据]');
}

/** 远端错误文本只做白名单截断与密钥样式脱敏，避免把中继/授权凭据写进日志或页面。 */
export function sanitizeRemoteError(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = redactCredentialText(value).trim().slice(0, 400);
  return cleaned || null;
}

export function sanitizeRemoteWorkBuddyError(value: unknown): string | null {
  return sanitizeRemoteError(value);
}

export interface RemoteBridgeReport {
  authState?: unknown;
  authUrl?: unknown;
  authError?: unknown;
  userCode?: unknown;
  guidance?: unknown;
  /** Codex auth/status 的 state：pending / signed-in / failed。 */
  authPhase?: unknown;
  authExpiresAt?: unknown;
  models?: ReadonlyArray<string | RemoteModelOption>;
  currentModel?: string | null;
  efforts?: ReadonlyArray<unknown>;
}
export type RemoteWorkBuddyReport = RemoteBridgeReport;

export interface RemoteBridgeState {
  authState: RemoteAuthState;
  authUrl: string | null;
  userCode: string | null;
  authError: string | null;
  guidance: string | null;
  models: NativeChatSettings['models'];
  currentModel: string | null;
  modelCount: number;
  updatedAt: string | null;
}
export type RemoteWorkBuddyState = RemoteBridgeState;

export type RemoteLoginStatus = 'pending' | 'waiting' | 'signed-in' | 'failed' | 'expired';
export interface RemoteLoginRecord {
  requestId: string;
  platform: RemoteLoginPlatform;
  status: RemoteLoginStatus;
  authUrl: string | null;
  userCode: string | null;
  guidance: string | null;
  error: string | null;
  requestedAt: string;
  expiresAt: string;
  updatedAt: string;
}
export type RemoteWorkBuddyLoginRecord = RemoteLoginRecord;

const ANTIGRAVITY_DEFAULT_GUIDANCE_SIGNED_IN = 'Antigravity 已复用远端桌面端 agy 登录态，无需重复登录。';
const ANTIGRAVITY_DEFAULT_GUIDANCE_SIGNED_OUT =
  '请在远端本机终端执行 agy login 并按提示完成 Google 授权；桥接会复用该登录态。';
const TRAE_DEFAULT_GUIDANCE_SIGNED_IN = 'Trae CLI 已登录，可直接使用。';
const TRAE_DEFAULT_GUIDANCE_SIGNED_OUT =
  '请在远端主机终端执行 traecli login 完成登录（TRAE IDE 的登录与 traecli 不共享）；完成后 Daxe 会自动更新登录态。';
const TRAE_DEFAULT_GUIDANCE_MISSING =
  '远端未检测到 Trae CLI（traecli）。请先安装 TRAE CLI 2.0，再在远端主机终端执行 traecli login。';

function emptyRemoteBridgeState(): RemoteBridgeState {
  return {
    authState: 'unknown',
    authUrl: null,
    userCode: null,
    authError: null,
    guidance: null,
    models: [],
    currentModel: null,
    modelCount: 0,
    updatedAt: null,
  };
}

function readRemoteBridgeStateRaw(
  db: DbHandle,
  agentId: string,
  platform: RemoteLoginPlatform,
): RemoteBridgeState {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const row = db.sqlite.prepare(
        `SELECT models_json AS modelsJson, current_model AS currentModel,
                auth_state AS authState, auth_url AS authUrl, user_code AS userCode,
                guidance, auth_error AS authError, auth_updated_at AS authUpdatedAt
           FROM remote_chat_models WHERE agent_id = ?`,
      ).get(agentId) as {
        modelsJson?: string;
        currentModel?: string | null;
        authState?: string | null;
        authUrl?: string | null;
        userCode?: string | null;
        guidance?: string | null;
        authError?: string | null;
        authUpdatedAt?: string | null;
      } | undefined;
      if (!row) return emptyRemoteBridgeState();
      let models: NativeChatSettings['models'] = [];
      if (row.modelsJson) {
        try {
          const parsed = JSON.parse(row.modelsJson) as unknown;
          if (Array.isArray(parsed)) models = normalizeRemoteModels(parsed as Array<string | RemoteModelOption>);
        } catch { /* ignore malformed model cache */ }
      }
      const guidance = platform === 'antigravity' ? checkRemoteAntigravityGuidance(row.guidance) : null;
      return {
        authState: normalizeRemoteAuthState(row.authState) ?? 'unknown',
        authUrl: validateRemoteAuthUrl(platform, row.authUrl),
        userCode: platform === 'codex' ? validateRemoteCodexUserCode(row.userCode) : null,
        authError: sanitizeRemoteError(row.authError),
        guidance: guidance?.rejected ? null : (guidance?.guidance ?? null),
        models,
        currentModel: row.currentModel?.trim() || null,
        modelCount: models.length,
        updatedAt: row.authUpdatedAt ?? null,
      };
    } catch {
      // 旧库尚未执行 ensureRemoteChatTables 时先补列，再读一次并安全降级。
      if (attempt === 0) {
        try { ensureRemoteChatTables(db); } catch { return emptyRemoteBridgeState(); }
      } else {
        return emptyRemoteBridgeState();
      }
    }
  }
  return emptyRemoteBridgeState();
}

export function readRemoteBridgeState(
  db: DbHandle,
  agentId: string,
  platform: RemoteLoginPlatform,
): RemoteBridgeState {
  return readRemoteBridgeStateRaw(db, agentId, platform);
}

export function readRemoteWorkBuddyState(db: DbHandle, agentId: string): RemoteWorkBuddyState {
  return readRemoteBridgeStateRaw(db, agentId, 'workbuddy');
}

export function hasRemoteBridgeReport(report: RemoteBridgeReport): boolean {
  return Boolean(
    report.models?.length || report.currentModel || report.efforts?.length ||
    hasRemoteAuthReport(report),
  );
}

function hasRemoteAuthReport(report: RemoteBridgeReport): boolean {
  return report.authState !== undefined || report.authUrl !== undefined ||
    report.authError !== undefined || report.userCode !== undefined ||
    report.guidance !== undefined || report.authPhase !== undefined;
}

/**
 * TAN-11237：统一保存 3 类远端登录控制面心跳/轮询上报的登录态、登录地址、
 * 设备码、agy 引导与模型目录。登录地址必须通过当前平台的服务端二次白名单校验。
 */
export function saveRemoteBridgeReport(
  db: DbHandle,
  agentId: string,
  platform: RemoteLoginPlatform,
  report: RemoteBridgeReport,
): RemoteBridgeState {
  ensureRemoteChatTables(db);
  const state = normalizeRemoteAuthState(report.authState);
  if (report.models?.length || report.currentModel || report.efforts?.length) {
    saveRemoteChatModels(db, agentId, report.models ?? [], report.currentModel, report.efforts);
  }
  if (!hasRemoteAuthReport(report)) {
    return readRemoteBridgeStateRaw(db, agentId, platform);
  }
  const now = new Date().toISOString();
  const previous = readRemoteBridgeStateRaw(db, agentId, platform);
  const phase = typeof report.authPhase === 'string' ? report.authPhase.trim().toLowerCase() : '';
  let nextState: RemoteAuthState = state ?? previous.authState;
  if (phase === 'signed-in') nextState = 'signed-in';
  let nextUrl = previous.authUrl;
  let nextUserCode = previous.userCode;
  let nextGuidance = previous.guidance;
  let nextError = previous.authError;
  let rejected = false;
  let rejectionMessage = '登录地址未通过白名单校验，已拒绝';

  if (report.authUrl !== undefined) {
    if (report.authUrl === null || report.authUrl === '') {
      nextUrl = null;
      nextUserCode = null;
    } else {
      const valid = validateRemoteAuthUrl(platform, report.authUrl);
      if (valid) {
        nextUrl = valid;
      } else {
        rejected = true;
        nextUrl = null;
        nextUserCode = null;
      }
    }
  }
  if (report.userCode !== undefined) {
    if (platform !== 'codex' || report.userCode === null || report.userCode === '') {
      nextUserCode = null;
    } else {
      const valid = validateRemoteCodexUserCode(report.userCode);
      if (valid) nextUserCode = valid;
      else { rejected = true; nextUserCode = null; }
    }
  }
  if (report.guidance !== undefined) {
    if (platform === 'antigravity') {
      const checked = checkRemoteAntigravityGuidance(report.guidance);
      if (checked.rejected) {
        rejected = true;
        rejectionMessage = '登录引导中的地址未通过白名单校验，已拒绝';
        nextGuidance = null;
        nextUrl = null;
      } else {
        nextGuidance = checked.guidance;
        if (checked.authUrl) nextUrl = checked.authUrl;
      }
    } else {
      nextGuidance = null;
    }
  }
  if (report.authError !== undefined) {
    nextError = sanitizeRemoteError(report.authError);
  }
  if (rejected) {
    nextError = rejectionMessage;
    nextUrl = null;
    nextUserCode = null;
    nextGuidance = null;
  }
  if (
    (nextState === 'signed-out' || nextState === 'missing') &&
    report.authUrl === undefined && report.guidance === undefined && !rejected
  ) {
    // 远端清空登录态后不再保留上一次的扫码/设备码地址，避免页面展示已过期的 URL。
    nextUrl = null;
    nextUserCode = null;
  }
  if (nextState === 'signed-in') {
    nextUrl = null;
    nextUserCode = null;
    if (report.authError === undefined) nextError = null;
  }

  db.sqlite.prepare(
    `INSERT INTO remote_chat_models
       (agent_id, models_json, current_model, auth_state, auth_url, user_code, guidance,
        auth_error, auth_updated_at, updated_at)
     VALUES (?, '[]', NULL, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(agent_id) DO UPDATE SET
       auth_state = excluded.auth_state,
       auth_url = excluded.auth_url,
       user_code = excluded.user_code,
       guidance = excluded.guidance,
       auth_error = excluded.auth_error,
       auth_updated_at = excluded.auth_updated_at,
       updated_at = excluded.updated_at`,
  ).run(agentId, nextState, nextUrl, nextUserCode, nextGuidance, nextError, now, now);

  const login = readRemoteLoginRecord(db, agentId);
  if (login && login.platform === platform) {
    if (nextState === 'signed-in') {
      db.sqlite.prepare(
        `UPDATE remote_workbuddy_login
            SET status = 'signed-in', auth_url = NULL, user_code = NULL, error = NULL, updated_at = ?
          WHERE agent_id = ?`,
      ).run(now, agentId);
    } else if (rejected || phase === 'failed') {
      db.sqlite.prepare(
        `UPDATE remote_workbuddy_login
            SET status = 'failed', auth_url = NULL, user_code = NULL, error = ?, updated_at = ?
          WHERE agent_id = ?`,
      ).run(nextError ?? (phase === 'failed' ? '远端登录失败，请重试' : rejectionMessage), now, agentId);
    } else if (login.status === 'pending' || login.status === 'waiting') {
      const detailsReady =
        platform === 'workbuddy' ? Boolean(nextUrl)
          : platform === 'codex' ? Boolean(nextUrl && nextUserCode)
            : Boolean(nextGuidance || nextUrl);
      if (detailsReady) {
        db.sqlite.prepare(
          `UPDATE remote_workbuddy_login
              SET status = 'waiting', auth_url = ?, user_code = ?, guidance = ?, error = ?, updated_at = ?
            WHERE agent_id = ?`,
        ).run(nextUrl, nextUserCode, nextGuidance, nextError, now, agentId);
      } else if (report.authError !== undefined || phase === 'pending' ||
          (report.authUrl === undefined && report.userCode === undefined && report.guidance === undefined)) {
        db.sqlite.prepare(
          `UPDATE remote_workbuddy_login
              SET auth_url = ?, user_code = ?, guidance = ?, error = ?, updated_at = ?
            WHERE agent_id = ?`,
        ).run(nextUrl, nextUserCode, nextGuidance, nextError, now, agentId);
      }
    }
  }
  return readRemoteBridgeStateRaw(db, agentId, platform);
}

export function saveRemoteWorkBuddyReport(
  db: DbHandle,
  agentId: string,
  report: RemoteWorkBuddyReport,
): RemoteWorkBuddyState {
  return saveRemoteBridgeReport(db, agentId, 'workbuddy', report);
}

function readRemoteLoginRecord(db: DbHandle, agentId: string): RemoteLoginRecord | null {
  try {
    const row = db.sqlite.prepare(
      `SELECT request_id AS requestId, platform, status, auth_url AS authUrl,
              user_code AS userCode, guidance, error,
              requested_at AS requestedAt, expires_at AS expiresAt, updated_at AS updatedAt
         FROM remote_workbuddy_login WHERE agent_id = ?`,
    ).get(agentId) as {
      requestId: string;
      platform?: string | null;
      status: string;
      authUrl?: string | null;
      userCode?: string | null;
      guidance?: string | null;
      error?: string | null;
      requestedAt: string;
      expiresAt: string;
      updatedAt: string;
    } | undefined;
    if (!row) return null;
    const platform: RemoteLoginPlatform =
      row.platform === 'codex' || row.platform === 'antigravity' || row.platform === 'workbuddy' ||
        row.platform === 'trae'
        ? row.platform
        : 'workbuddy';
    const guidanceCheck = platform === 'antigravity'
      ? checkRemoteAntigravityGuidance(row.guidance)
      : { guidance: null, authUrl: null, rejected: false };
    return {
      requestId: row.requestId,
      platform,
      status: row.status as RemoteLoginStatus,
      authUrl: guidanceCheck.rejected ? null : (validateRemoteAuthUrl(platform, row.authUrl) ?? guidanceCheck.authUrl),
      userCode: platform === 'codex' ? validateRemoteCodexUserCode(row.userCode) : null,
      guidance: guidanceCheck.rejected ? null : guidanceCheck.guidance,
      error: sanitizeRemoteError(row.error),
      requestedAt: row.requestedAt,
      expiresAt: row.expiresAt,
      updatedAt: row.updatedAt,
    };
  } catch {
    return null;
  }
}

function loginDetailsReady(platform: RemoteLoginPlatform, login: Pick<RemoteLoginRecord, 'authUrl' | 'userCode' | 'guidance'>): boolean {
  if (platform === 'workbuddy') return Boolean(login.authUrl);
  if (platform === 'codex') return Boolean(login.authUrl && login.userCode);
  return Boolean(login.guidance || login.authUrl);
}

/** 幂等发起一次远程登录：已有未过期的登录指令时复用，不重复创建请求。 */
export function requestRemoteLogin(
  db: DbHandle,
  agentId: string,
  platform: RemoteLoginPlatform,
  options: { ttlMs?: number; now?: Date } = {},
): RemoteLoginRecord {
  ensureRemoteChatTables(db);
  const now = options.now ?? new Date();
  const nowMs = now.getTime();
  const previous = readRemoteLoginRecord(db, agentId);
  if (
    previous &&
    previous.platform === platform &&
    Date.parse(previous.expiresAt) > nowMs &&
    (previous.status === 'pending' || (previous.status === 'waiting' && loginDetailsReady(platform, previous)))
  ) {
    return previous;
  }
  const ttlMs = Math.max(1_000, Math.min(10 * 60_000, Math.floor(options.ttlMs ?? 180_000)));
  const requestId = createHash('sha256')
    .update(`${agentId}:${platform}:${nowMs}:${randomUUID()}`)
    .digest('base64url')
    .slice(0, 32);
  const requestedAt = now.toISOString();
  const expiresAt = new Date(nowMs + ttlMs).toISOString();
  db.sqlite.prepare(
    `INSERT INTO remote_workbuddy_login
       (agent_id, request_id, status, auth_url, user_code, guidance, error,
        requested_at, expires_at, updated_at, platform)
     VALUES (?, ?, 'pending', NULL, NULL, NULL, NULL, ?, ?, ?, ?)
     ON CONFLICT(agent_id) DO UPDATE SET
       request_id = excluded.request_id,
       status = 'pending',
       auth_url = NULL,
       user_code = NULL,
       guidance = NULL,
       error = NULL,
       platform = excluded.platform,
       requested_at = excluded.requested_at,
       expires_at = excluded.expires_at,
       updated_at = excluded.updated_at`,
  ).run(agentId, requestId, requestedAt, expiresAt, requestedAt, platform);
  // 新一轮登录不沿用上一轮的旧地址/旧设备码/旧引导。
  try {
    db.sqlite.prepare(
      `UPDATE remote_chat_models
          SET auth_url = NULL, user_code = NULL, guidance = NULL, auth_error = NULL
        WHERE agent_id = ?`,
    ).run(agentId);
  } catch { /* 表由 ensureRemoteChatTables 创建；旧库此处可安全忽略 */ }
  return {
    requestId,
    platform,
    status: 'pending',
    authUrl: null,
    userCode: null,
    guidance: null,
    error: null,
    requestedAt,
    expiresAt,
    updatedAt: requestedAt,
  };
}

export function requestRemoteWorkBuddyLogin(
  db: DbHandle,
  agentId: string,
  options: { ttlMs?: number; now?: Date } = {},
): RemoteWorkBuddyLoginRecord {
  return requestRemoteLogin(db, agentId, 'workbuddy', options);
}

export interface RemoteLoginView {
  platform: RemoteLoginPlatform;
  status: 'idle' | 'pending' | 'signed-in' | 'failed' | 'expired';
  authUrl: string | null;
  authState: RemoteAuthState;
  authError: string | null;
  userCode: string | null;
  guidance: string | null;
  reusedDesktopLogin: boolean;
  loginCommand: string | null;
  expiresAt: string | null;
  modelCount: number;
  models: string[];
  currentModel: string | null;
  updatedAt: string | null;
}
export type RemoteWorkBuddyLoginView = RemoteLoginView;

export function remoteLoginView(
  db: DbHandle,
  agentId: string,
  platform: RemoteLoginPlatform,
  nowMs = Date.now(),
): RemoteLoginView {
  ensureRemoteChatTables(db);
  const state = readRemoteBridgeStateRaw(db, agentId, platform);
  const rawLogin = readRemoteLoginRecord(db, agentId);
  const login = rawLogin && rawLogin.platform === platform ? rawLogin : null;
  let status: RemoteLoginView['status'] = 'idle';
  let error = state.authError;
  if (state.authState === 'signed-in') {
    status = 'signed-in';
  } else if (login) {
    if (login.status === 'failed') {
      status = 'failed';
      error = login.error ?? error;
    } else if (login.status === 'expired' ||
        ((login.status === 'pending' || login.status === 'waiting') && Date.parse(login.expiresAt) <= nowMs)) {
      status = 'expired';
      if (login.status !== 'expired') {
        db.sqlite.prepare(
          "UPDATE remote_workbuddy_login SET status = 'expired', updated_at = ? WHERE agent_id = ?",
        ).run(new Date(nowMs).toISOString(), agentId);
      }
    } else if (login.status === 'pending' || login.status === 'waiting') {
      status = 'pending';
      error = login.error ?? error;
    }
  }
  const activeLogin = login &&
    (login.status === 'pending' || login.status === 'waiting') &&
    Date.parse(login.expiresAt) > nowMs
    ? login
    : null;
  const signedIn = state.authState === 'signed-in';
  const guidance = platform === 'antigravity'
    ? (state.guidance ?? activeLogin?.guidance ??
        (signedIn ? ANTIGRAVITY_DEFAULT_GUIDANCE_SIGNED_IN : ANTIGRAVITY_DEFAULT_GUIDANCE_SIGNED_OUT))
    : platform === 'trae'
      ? (state.guidance ?? activeLogin?.guidance ??
          (signedIn
            ? TRAE_DEFAULT_GUIDANCE_SIGNED_IN
            : state.authState === 'missing'
              ? TRAE_DEFAULT_GUIDANCE_MISSING
              : TRAE_DEFAULT_GUIDANCE_SIGNED_OUT))
      : null;
  return {
    platform,
    status,
    authUrl: signedIn ? null : (state.authUrl ?? activeLogin?.authUrl ?? null),
    authState: state.authState,
    authError: error,
    userCode: signedIn ? null : (state.userCode ?? activeLogin?.userCode ?? null),
    guidance,
    reusedDesktopLogin: platform === 'antigravity' && signedIn,
    loginCommand: platform === 'antigravity' ? 'agy login' : platform === 'trae' ? 'traecli login' : null,
    expiresAt: login?.expiresAt ?? null,
    modelCount: state.modelCount,
    models: state.models.map((model) => model.id),
    currentModel: state.currentModel,
    updatedAt: state.updatedAt ?? login?.updatedAt ?? null,
  };
}

export function remoteWorkBuddyLoginView(
  db: DbHandle,
  agentId: string,
  nowMs = Date.now(),
): RemoteWorkBuddyLoginView {
  return remoteLoginView(db, agentId, 'workbuddy', nowMs);
}

/**
 * 下一次心跳/轮询（auth/poll）响应中携带的 `auth/start` 指令。
 * 严格复用 Relay v4：指令只在该 agent 的加密响应体内返回，不额外加入任何凭据，
 * 由对应平台的远端桥接在本地执行登录。
 */
export function remoteLoginDirective(
  db: DbHandle,
  agentId: string,
  platform: RemoteLoginPlatform,
  nowMs = Date.now(),
): { requestId: string } | null {
  // TAN-11244：Trae 登录由远端终端的 traecli login 完成，不需要桥接下发 auth/start 指令。
  if (platform === 'trae') return null;
  // 高频心跳/轮询路径只做轻量查询；登录指令表由 request/心跳上报按需创建。
  if (!db.sqlite.prepare(
    "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'remote_workbuddy_login'",
  ).get()) return null;
  const state = readRemoteBridgeStateRaw(db, agentId, platform);
  const login = readRemoteLoginRecord(db, agentId);
  if (!login || login.platform !== platform) return null;
  if (state.authState === 'signed-in') {
    if (login.status !== 'signed-in') {
      db.sqlite.prepare(
        "UPDATE remote_workbuddy_login SET status = 'signed-in', auth_url = NULL, user_code = NULL, error = NULL, updated_at = ? WHERE agent_id = ?",
      ).run(new Date(nowMs).toISOString(), agentId);
    }
    return null;
  }
  if (login.status !== 'pending') return null;
  if (Date.parse(login.expiresAt) <= nowMs) {
    db.sqlite.prepare(
      "UPDATE remote_workbuddy_login SET status = 'expired', updated_at = ? WHERE agent_id = ?",
    ).run(new Date(nowMs).toISOString(), agentId);
    return null;
  }
  return { requestId: login.requestId };
}

export function remoteWorkBuddyLoginDirective(
  db: DbHandle,
  agentId: string,
  nowMs = Date.now(),
): { requestId: string } | null {
  return remoteLoginDirective(db, agentId, 'workbuddy', nowMs);
}

function remoteLoginDetailsReady(db: DbHandle, agentId: string, platform: RemoteLoginPlatform): boolean {
  const state = readRemoteBridgeStateRaw(db, agentId, platform);
  if (platform === 'antigravity') return Boolean(state.guidance || state.authUrl);
  const login = readRemoteLoginRecord(db, agentId);
  if (!login || login.platform !== platform) return false;
  return loginDetailsReady(platform, login);
}

export async function waitForRemoteLogin(
  db: DbHandle,
  agentId: string,
  platform: RemoteLoginPlatform,
  options: { timeoutMs?: number; pollMs?: number } = {},
): Promise<RemoteLoginView> {
  const deadline = Date.now() + Math.max(0, Math.min(60_000, Math.floor(options.timeoutMs ?? 12_000)));
  const pollMs = Math.max(25, Math.min(1_000, Math.floor(options.pollMs ?? 100)));
  let view = remoteLoginView(db, agentId, platform);
  if (platform === 'trae') return view;
  while (true) {
    if (view.status === 'signed-in' || view.status === 'failed' || view.status === 'expired') return view;
    if (view.status === 'pending' && remoteLoginDetailsReady(db, agentId, platform)) return view;
    if (Date.now() >= deadline) return view;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, pollMs);
      timer.unref?.();
    });
    view = remoteLoginView(db, agentId, platform);
  }
}

export async function waitForRemoteWorkBuddyLogin(
  db: DbHandle,
  agentId: string,
  options: { timeoutMs?: number; pollMs?: number } = {},
): Promise<RemoteWorkBuddyLoginView> {
  return waitForRemoteLogin(db, agentId, 'workbuddy', options);
}

// Only repeated authenticated bridge polls establish readiness, never a manual heartbeat.
export function chatBridgeReady(db: DbHandle, agentId: string): boolean {
  if (!db.sqlite.prepare("SELECT 1 FROM sqlite_master WHERE name='remote_chat_presence'").get()) return false;
  return !!db.sqlite.prepare('SELECT 1 FROM remote_chat_presence WHERE agent_id=? AND first_poll<>last_poll AND last_poll>?')
    .get(agentId, new Date(Date.now() - 45_000).toISOString());
}

export function bindRemoteSession(db: DbHandle, agentId: string, id: string, nativeId: string): boolean {
  ensureRemoteChatTables(db);
  const row = db.sqlite.prepare("SELECT session_id FROM remote_chat_outbox WHERE agent_id=? AND id=? AND status='running'")
    .get(agentId, id) as { session_id: string } | undefined;
  if (!row || !row.session_id.startsWith('session-remote-')) return false;
  db.sqlite.prepare('INSERT OR IGNORE INTO remote_chat_links(agent_id,session_id,native_id) VALUES(?,?,?)')
    .run(agentId, row.session_id, nativeId);
  return !!db.sqlite.prepare('SELECT 1 FROM remote_chat_links WHERE agent_id=? AND session_id=? AND native_id=?')
    .get(agentId, row.session_id, nativeId);
}

function messageKey(agentId: string, sessionId: string, id: string) {
  return 'sync-' + createHash('sha256').update(JSON.stringify([agentId, sessionId, id])).digest('hex');
}

export interface RemoteSyncSessionInput {
  sessionId: string;
  title: string;
  cwd?: string;
  updatedAt?: string;
  messages?: Array<{
    id: string;
    role: 'user' | 'assistant';
    content: string;
    createdAt?: string;
  }>;
}

export interface RemoteChatSyncOptions {
  /** 每批落库的写操作数（默认 40，限制在 1～50）；批次间让出事件循环。 */
  batchSize?: number;
  /** 批次间让步函数，默认 setImmediate；测试可注入计数替身。 */
  yieldFn?: () => Promise<void>;
}

export async function syncRemoteChatSessions(
  db: DbHandle,
  agentId: string,
  sessions: RemoteSyncSessionInput[],
  options: RemoteChatSyncOptions = {},
): Promise<{ sessions: number; messages: number }> {
  ensureRemoteChatTables(db);
  const now = new Date().toISOString();
  const upsertSession = db.sqlite.prepare(`
    INSERT INTO remote_chat_sessions (agent_id, session_id, title, cwd, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(agent_id, session_id) DO UPDATE SET
      title = CASE WHEN length(excluded.title) > 0 THEN excluded.title ELSE remote_chat_sessions.title END,
      cwd = CASE WHEN length(excluded.cwd) > 0 THEN excluded.cwd ELSE remote_chat_sessions.cwd END,
      updated_at = CASE WHEN excluded.updated_at > remote_chat_sessions.updated_at THEN excluded.updated_at ELSE remote_chat_sessions.updated_at END
  `);
  const insertMsg = db.sqlite.prepare(`
    INSERT OR IGNORE INTO remote_chat_messages (id, agent_id, session_id, role, content, created_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  let msgCount = 0;
  // TAN-11223：不再把所有会话/消息放进一个长事务；按 20～50 条写操作小批次提交，
  // 批次之间 setImmediate 让出事件循环，前台读接口可以在批次间隙被响应。
  const batchSize = Math.max(1, Math.min(50, Math.floor(options.batchSize ?? 40)));
  const pending: Array<() => void> = [];
  for (const s of sessions) {
    const link = db.sqlite.prepare('SELECT session_id FROM remote_chat_links WHERE agent_id=? AND native_id=?')
      .get(agentId, s.sessionId) as { session_id: string } | undefined;
    const sessionId = link?.session_id ?? s.sessionId;
    const title = s.title.slice(0, 120) || '远程会话';
    const cwd = (s.cwd ?? '').slice(0, 500);
    const updatedAt = s.updatedAt || now;
    pending.push(() => {
      upsertSession.run(agentId, sessionId, title, cwd, updatedAt);
    });
    for (const m of s.messages ?? []) {
      const id = messageKey(agentId, sessionId, m.id);
      const content = m.content.slice(0, 32_000);
      const createdAt = m.createdAt || now;
      pending.push(() => {
        msgCount += insertMsg.run(id, agentId, sessionId, m.role, content, createdAt).changes;
      });
    }
  }
  await runInBatches(pending, batchSize, (batch) => {
    db.sqlite.transaction(() => {
      for (const write of batch) write();
    })();
  }, options.yieldFn);
  return { sessions: sessions.length, messages: msgCount };
}

export interface RemoteGitContext {
  remoteUrl: string;
  base: string;
  branch: string;
}

export interface PolledRemoteChatMessage {
  nativeId?: string;
  id: string;
  sessionId: string;
  prompt: string;
  createdAt: string;
  imageIds: string[];
  nonInteractive?: true;
  model?: string;
  effort?: string;
  permission?: string;
  auto?: boolean;
  remoteGit?: RemoteGitContext;
}

export interface RemoteProgressEvent {
  kind: 'stage' | 'tool' | 'text' | 'status';
  label: string;
  detail?: string;
  at?: string;
}

export interface RemoteOutboxProgress {
  seq?: number;
  stage?: string;
  text?: string;
  events?: RemoteProgressEvent[];
  summary?: string;
  updatedAt?: string;
}

export function parseRemoteOutboxProgress(raw: string | null | undefined): RemoteOutboxProgress | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as RemoteOutboxProgress;
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function formatRemoteStreamContent(progress: RemoteOutboxProgress): string {
  const sections: string[] = [];
  const header = progress.summary?.trim() || progress.stage?.trim();
  const events = (progress.events ?? []).slice(-8);
  if (header || events.length) {
    const lines: string[] = [];
    if (header) lines.push(`> **远程执行中**：${header}`);
    for (const ev of events) {
      const detail = ev.detail?.trim() ? ` · ${ev.detail.trim()}` : '';
      lines.push(`> - ${ev.label}${detail}`);
    }
    sections.push(lines.join('\n'));
  }
  const text = progress.text?.trim();
  if (text) sections.push(text);
  return sections.join('\n\n');
}

function mergeRemoteProgress(
  existing: RemoteOutboxProgress | null,
  incoming: RemoteOutboxProgress,
  now: string,
): { merged: RemoteOutboxProgress; changed: boolean } {
  const prevEvents = Array.isArray(existing?.events) ? existing.events : [];
  // DSH renews leases by resending its latest snapshot. Do not append the
  // same tools again or count an unchanged sequence as useful progress.
  if (existing && incoming.seq !== undefined && incoming.seq === existing.seq &&
      incoming.text === existing.text && incoming.stage === existing.stage && incoming.summary === existing.summary) {
    return { merged: existing, changed: false };
  }
  const nextEvents = [...prevEvents];
  for (const ev of incoming.events ?? []) {
    const label = ev?.label?.trim();
    if (!label) continue;
    const detail = ev.detail?.trim() || undefined;
    const last = nextEvents.at(-1);
    if (last && last.label === label && (last.detail ?? undefined) === detail) continue;
    nextEvents.push({
      kind: ev.kind || 'tool',
      label: label.slice(0, 200),
      ...(detail ? { detail: detail.slice(0, 400) } : {}),
      at: ev.at || now,
    });
  }
  const cappedEvents = nextEvents.slice(-16);
  const nextText = typeof incoming.text === 'string'
    ? incoming.text.slice(-16_000)
    : existing?.text;
  const nextStage = incoming.stage?.trim().slice(0, 64) || existing?.stage;
  const nextSummary = incoming.summary?.trim().slice(0, 240)
    || cappedEvents.at(-1)?.label
    || existing?.summary;
  const changed =
    (incoming.seq !== undefined && incoming.seq !== existing?.seq) ||
    nextText !== existing?.text ||
    nextStage !== existing?.stage ||
    nextSummary !== existing?.summary ||
    cappedEvents.length !== prevEvents.length ||
    (cappedEvents.length > 0 && cappedEvents.at(-1)?.label !== prevEvents.at(-1)?.label);
  const merged: RemoteOutboxProgress = {
    ...(typeof incoming.seq === 'number' ? { seq: incoming.seq } : existing?.seq !== undefined ? { seq: existing.seq } : {}),
    ...(nextStage ? { stage: nextStage } : {}),
    ...(nextSummary ? { summary: nextSummary } : {}),
    ...(nextText !== undefined ? { text: nextText } : {}),
    ...(cappedEvents.length ? { events: cappedEvents } : {}),
    updatedAt: changed ? now : existing?.updatedAt ?? now,
  };
  return { merged, changed };
}

export function renewRemoteChatOutbox(
  db: DbHandle,
  agentId: string,
  id: string,
  progress?: RemoteOutboxProgress | null,
): { ok: boolean } {
  ensureRemoteChatTables(db);
  const now = new Date().toISOString();
  if (!progress || (!progress.text && !progress.events?.length && !progress.summary && !progress.stage)) {
    const res = db.sqlite.prepare(
      `UPDATE remote_chat_outbox SET updated_at = ? WHERE id = ? AND agent_id = ? AND status = 'running'`,
    ).run(now, id, agentId);
    return { ok: res.changes > 0 };
  }
  const row = db.sqlite.prepare(
    `SELECT progress_json AS progressJson, progress_seq AS progressSeq FROM remote_chat_outbox
     WHERE id = ? AND agent_id = ? AND status = 'running'`,
  ).get(id, agentId) as { progressJson: string | null; progressSeq: number } | undefined;
  if (!row) return { ok: false };
  const { merged, changed } = mergeRemoteProgress(parseRemoteOutboxProgress(row.progressJson), progress, now);
  const nextSeq = changed ? (row.progressSeq || 0) + 1 : (row.progressSeq || 0);
  const res = db.sqlite.prepare(
    `UPDATE remote_chat_outbox SET updated_at = ?, progress_json = ?, progress_seq = ?
     WHERE id = ? AND agent_id = ? AND status = 'running'`,
  ).run(now, JSON.stringify(merged), nextSeq, id, agentId);
  return { ok: res.changes > 0 };
}

// A stop is addressed to the turn the user saw, never to the next message in the same session.
export function stopRemoteChat(db: DbHandle, agentId: string, sessionId: string, id: string) {
  ensureRemoteChatTables(db);
  return db.sqlite.transaction(() => {
    const row = db.sqlite.prepare('SELECT status FROM remote_chat_outbox WHERE agent_id=? AND session_id=? AND id=?')
      .get(agentId, sessionId, id) as { status: string } | undefined;
    if (!row || !['pending', 'running'].includes(row.status)) return false;
    const pending = row.status === 'pending';
    db.sqlite.prepare("UPDATE remote_chat_outbox SET cancel_requested=1, status='running' WHERE id=?").run(id);
    if (pending) completeRemoteChatOutbox(db, agentId, { id, sessionId, error: '已取消排队' });
    return true;
  })();
}

export function remoteStopDirectives(db: DbHandle, agentId: string) {
  const rows = db.sqlite.prepare("SELECT id,updated_at AS at FROM remote_chat_outbox WHERE agent_id=? AND status='running' AND cancel_requested=1")
    .all(agentId) as { id: string; at: string }[];
  for (const row of rows) {
    if (Date.parse(row.at) < Date.now() - 300_000) {
      completeRemoteChatOutbox(db, agentId, { id: row.id, error: '远程桥接失联，未确认停止，请在远端检查' });
    }
  }
  return rows.length ? { cancelMessageIds: rows.map(row => row.id) } : {};
}

// Only interactive sends use this watchdog. Patrol has its own recovery and
// lease protocol. An unacknowledged turn must never be silently replayed.
const interactiveTimeout = 5 * 60_000;
const lostRemoteReply = '远端已领取，但连续 5 分钟没有回执。已结束本机等待，远端可能仍在运行，请核对原会话后再发送。';

function remoteQueueReason(db: DbHandle, agentId: string) {
  const load = readRemoteLoad(db, agentId);
  if (load && !load.stale && load.slots === 0) {
    if (load.pressure === 'memory') return '远端内存紧张，暂时无法领取消息';
    if (load.pressure === 'cpu' || load.pressure === 'recovering')
      return `远端${load.pressure === 'cpu' ? '负载过高' : '正在恢复'}${load.cpu === null ? '' : `（CPU ${load.cpu}%）` }，可领取名额为 0`;
    return '远端暂无可用并发名额';
  }
  if (!chatBridgeReady(db, agentId) && (!load || load.stale)) return '未收到远端桥接的持续心跳，请检查云电脑上的桥接和网络';
  return '远端尚未领取消息';
}

function expireInteractiveTurns(db: DbHandle, agentId: string) {
  const cutoff = new Date(Date.now() - interactiveTimeout).toISOString();
  const expired = db.sqlite.prepare(`
    SELECT o.id,o.session_id AS sessionId,o.status,o.cancel_requested AS stopping
    FROM remote_chat_outbox o LEFT JOIN remote_chat_outbox_options opts ON opts.outbox_id=o.id
    WHERE o.agent_id=? AND o.status IN ('pending','running') AND o.updated_at<=?
      AND coalesce(opts.non_interactive,0)=0 AND opts.remote_git IS NULL
      AND (o.status='running' OR NOT EXISTS (
        SELECT 1 FROM remote_chat_outbox prior WHERE prior.agent_id=o.agent_id AND prior.session_id=o.session_id
          AND prior.rowid<o.rowid AND (prior.status='running' OR prior.updated_at>?)
      ))`).all(agentId, cutoff, cutoff) as Array<{ id: string; sessionId: string; status: string; stopping: number }>;
  for (const item of expired) {
    db.sqlite.transaction(() => {
      const pending = item.status === 'pending';
      const result = db.sqlite.prepare(`UPDATE remote_chat_outbox SET status='running'
        WHERE id=? AND agent_id=? AND status=? AND updated_at<=?`).run(item.id, agentId, item.status, cutoff);
      if (!result.changes) return;
      const error = pending ? `${remoteQueueReason(db, agentId)}。等待 5 分钟仍未领取，已取消排队。消息已保留，可在恢复后重新发送。`
        : item.stopping ? '远端未确认停止，已结束本机等待，请在云电脑核实执行状态。' : lostRemoteReply;
      completeRemoteChatOutbox(db, agentId, { id: item.id, sessionId: item.sessionId, error }, !pending);
    })();
  }
}

export function pollRemoteChatOutboxBatch(
  db: DbHandle,
  agentId: string,
  bridgeV2 = false,
  busy = false,
  acceptsImages = false,
  options: { maxMessages?: number; activeSessionIds?: string[]; stagger?: boolean } = {},
): PolledRemoteChatMessage[] {
  ensureRemoteChatTables(db);
  expireInteractiveTurns(db, agentId);
  const now = new Date().toISOString();
  if (bridgeV2) {
    db.sqlite.prepare(`INSERT INTO remote_chat_presence(agent_id,first_poll,last_poll) VALUES(?,?,?)
      ON CONFLICT(agent_id) DO UPDATE SET first_poll=CASE WHEN last_poll < ? THEN excluded.first_poll ELSE first_poll END,
      last_poll=excluded.last_poll`).run(agentId, now, now, new Date(Date.now() - 45_000).toISOString());
  }
  const limit = Math.max(0, Math.min(100, Math.floor(options.maxMessages ?? 1)));
  if (busy || limit <= 0) return [];
  const activeSessions = new Set(options.activeSessionIds ?? []);
  // Only non-interactive stale leases are eligible for recovery here.
  const staleCutoff = new Date(Date.now() - 5 * 60_000).toISOString();
  const leased = db.sqlite.prepare(`SELECT session_id AS sessionId FROM remote_chat_outbox
    WHERE agent_id=? AND status='running' AND updated_at>=?`).all(agentId, staleCutoff) as Array<{ sessionId: string }>;
  for (const row of leased) activeSessions.add(row.sessionId);
  // During recovery the previous host may still be starting a session.
  // Back off until it has had time to report its first heartbeat.
  if (options.stagger && leased.length) {
    db.sqlite.exec('CREATE TABLE IF NOT EXISTS remote_bridge_ramp(agent_id TEXT PRIMARY KEY, last_start INTEGER)');
    const ramp = db.sqlite.prepare('SELECT last_start AS at FROM remote_bridge_ramp WHERE agent_id=?')
      .get(agentId) as { at: number } | undefined;
    if (ramp && Date.now() - ramp.at < 20000 * Math.max(1, leased.length)) return [];
  }
  const rows = db.sqlite.prepare(`
    SELECT id, session_id AS sessionId, prompt, created_at AS createdAt,
      (SELECT native_id FROM remote_chat_links l WHERE l.agent_id=remote_chat_outbox.agent_id
       AND l.session_id=remote_chat_outbox.session_id) AS nativeId,
      (SELECT images FROM remote_chat_outbox_images WHERE outbox_id=remote_chat_outbox.id) AS images,
      (SELECT model FROM remote_chat_outbox_options WHERE outbox_id=remote_chat_outbox.id) AS model,
      (SELECT effort FROM remote_chat_outbox_options WHERE outbox_id=remote_chat_outbox.id) AS effort,
      (SELECT permission FROM remote_chat_outbox_options WHERE outbox_id=remote_chat_outbox.id) AS permission,
      (SELECT auto FROM remote_chat_outbox_options WHERE outbox_id=remote_chat_outbox.id) AS auto,
      (SELECT non_interactive FROM remote_chat_outbox_options WHERE outbox_id=remote_chat_outbox.id) AS nonInteractive,
      (SELECT remote_git FROM remote_chat_outbox_options WHERE outbox_id=remote_chat_outbox.id) AS remoteGit
    FROM remote_chat_outbox
    WHERE agent_id = ? AND cancel_requested=0 AND (status = 'pending' OR (status = 'running' AND updated_at < ?))
    ORDER BY created_at ASC
    LIMIT ?
  `).all(agentId, staleCutoff, Math.max(limit * 4, 24)) as Array<{
    nativeId?: string;
    id: string;
    sessionId: string;
    prompt: string;
    createdAt: string;
    images: string | null;
    model: string | null;
    effort: string | null;
    permission: string | null;
    auto: number | null;
    nonInteractive: number | null;
    remoteGit: string | null;
  }>;
  if (!rows.length) return [];
  const claimed: PolledRemoteChatMessage[] = [];
  const markRunning = db.sqlite.prepare(
    `UPDATE remote_chat_outbox SET status = 'running', updated_at = ? WHERE id = ? AND cancel_requested=0
      AND (status='pending' OR (status='running' AND updated_at < ?))`,
  );
  db.sqlite.transaction(() => {
    for (const row of rows) {
      if (claimed.length >= limit) break;
      if (activeSessions.has(row.sessionId)) continue;
      if (row.images && !acceptsImages) continue;
      if (!markRunning.run(now, row.id, staleCutoff).changes) continue;
      activeSessions.add(row.sessionId);
      if (options.stagger) {
        db.sqlite.exec('CREATE TABLE IF NOT EXISTS remote_bridge_ramp(agent_id TEXT PRIMARY KEY, last_start INTEGER)');
        db.sqlite.prepare('INSERT OR REPLACE INTO remote_bridge_ramp VALUES (?,?)').run(agentId, Date.now());
      }
      const { images, model, effort, permission, auto, remoteGit, nonInteractive, ...message } = row;
      let parsedGit: RemoteGitContext | undefined;
      if (remoteGit) {
        try {
          const parsed = JSON.parse(remoteGit) as Partial<RemoteGitContext>;
          if (parsed?.remoteUrl && parsed?.base && parsed?.branch) {
            parsedGit = { remoteUrl: parsed.remoteUrl, base: parsed.base, branch: parsed.branch };
          }
        } catch { /* ignore malformed metadata */ }
      }
      claimed.push({
        ...message,
        ...(nonInteractive ? { nonInteractive: true } : {}),
        imageIds: images ? JSON.parse(images) as string[] : [],
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        ...(permission ? { permission } : {}),
        ...(auto ? { auto: true } : {}),
        ...(parsedGit ? { remoteGit: parsedGit } : {}),
      });
    }
  })();
  return claimed;
}

export function pollRemoteChatOutbox(
  db: DbHandle,
  agentId: string,
  bridgeV2 = false,
  busy = false,
  acceptsImages = false,
): PolledRemoteChatMessage | null {
  return pollRemoteChatOutboxBatch(db, agentId, bridgeV2, busy, acceptsImages, { maxMessages: 1 })[0] ?? null;
}

export async function waitForRemoteChatOutbox(
  db: DbHandle,
  agentId: string,
  outboxId: string,
  options: {
    stopSessionOnAbort?: string;
    signal?: AbortSignal;
    timeoutMs?: number;
    pollMs?: number;
    onAccepted?: () => void;
    onDelta?: (chunk: string) => void;
    onProgress?: (event: { kind: 'tool' | 'text' | 'status'; detail?: string }) => void;
  } = {},
): Promise<{ reply: string; streamedText: string }> {
  const pollMs = Math.max(50, options.pollMs ?? 500);
  const deadline = options.timeoutMs && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? Date.now() + options.timeoutMs
    : Number.POSITIVE_INFINITY;
  let accepted = false;
  let lastUpdatedAt = '';
  let lastProgressSeq = 0;
  let lastStreamedText = '';
  const stmt = db.sqlite.prepare(
    `SELECT status, reply, error, updated_at AS updatedAt,
            progress_json AS progressJson, progress_seq AS progressSeq
     FROM remote_chat_outbox WHERE id = ? AND agent_id = ?`,
  );
  while (true) {
    if (options.signal?.aborted) {
      if (options.stopSessionOnAbort) stopRemoteChat(db, agentId, options.stopSessionOnAbort, outboxId);
      db.sqlite.prepare(
        `UPDATE remote_chat_outbox SET status = 'failed', error = '已取消', updated_at = ?
         WHERE id = ? AND agent_id = ? AND status = 'pending'`,
      ).run(new Date().toISOString(), outboxId, agentId);
      throw options.signal.reason instanceof Error ? options.signal.reason : new Error('已取消远程会话等待');
    }
    const row = stmt.get(outboxId, agentId) as
      { status: string; reply: string | null; error: string | null; updatedAt: string; progressJson: string | null; progressSeq: number } | undefined;
    if (!row) throw new Error('远程会话队列记录不存在');
    if (row.status === 'running') {
      if (!accepted) {
        accepted = true;
        lastUpdatedAt = row.updatedAt;
        options.onAccepted?.();
        options.onProgress?.({ kind: 'status', detail: 'remote-accepted' });
      }
      if ((row.progressSeq || 0) > lastProgressSeq) {
        lastProgressSeq = row.progressSeq || 0;
        lastUpdatedAt = row.updatedAt;
        const progress = parseRemoteOutboxProgress(row.progressJson);
        if (progress?.text && progress.text.length > lastStreamedText.length && progress.text.startsWith(lastStreamedText)) {
          const delta = progress.text.slice(lastStreamedText.length);
          lastStreamedText = progress.text;
          if (delta) options.onDelta?.(delta);
        }
        const lastEv = progress?.events?.at(-1);
        const detail = progress?.summary || lastEv?.label || progress?.stage || 'remote-running';
        options.onProgress?.({ kind: lastEv?.kind === 'text' ? 'text' : 'tool', detail });
      } else if (row.updatedAt !== lastUpdatedAt) {
        lastUpdatedAt = row.updatedAt;
        options.onProgress?.({ kind: 'status', detail: 'remote-running' });
      }
    } else if (row.status === 'done') {
      if (!accepted) options.onAccepted?.();
      return { reply: (row.reply ?? '').trim(), streamedText: lastStreamedText };
    } else if (row.status === 'failed') {
      throw new Error(row.error?.trim() || '远程智能体执行失败');
    }
    if (Date.now() >= deadline) {
      if (options.stopSessionOnAbort) stopRemoteChat(db, agentId, options.stopSessionOnAbort, outboxId);
      throw new Error('等待远程智能体回复超时');
    }
    await new Promise<void>((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', finish);
        resolve();
      };
      const timer = setTimeout(finish, pollMs);
      timer.unref?.();
      if (options.signal) {
        if (options.signal.aborted) { finish(); return; }
        options.signal.addEventListener('abort', finish, { once: true });
      }
    });
  }
}

export function completeRemoteChatOutbox(
  db: DbHandle,
  agentId: string,
  input: { id: string; sessionId?: string; replyId?: string; reply?: string; error?: string },
  unconfirmed = false,
): { ok: boolean; sessionId?: string; title?: string; progress?: RemoteOutboxProgress | null } {
  ensureRemoteChatTables(db);
  const now = new Date().toISOString();
  const error = input.error === undefined ? undefined : (sanitizeRemoteError(input.error) ?? '远程执行失败');
  const existing = db.sqlite.prepare(
    'SELECT id, status, cancel_requested AS stopping, session_id AS sessionId, progress_json AS progressJson FROM remote_chat_outbox WHERE id = ? AND agent_id = ?',
  ).get(input.id, agentId) as { id: string; sessionId: string; status: string; stopping: number; progressJson: string | null } | undefined;
  if (!existing || (input.sessionId && input.sessionId !== existing.sessionId)) return { ok: false };
  if (existing.status !== 'running' && existing.status !== 'unconfirmed') return { ok: ['done', 'failed'].includes(existing.status) };
  const sessionId = existing.sessionId;
  const sessionRow = db.sqlite.prepare(
    'SELECT title FROM remote_chat_sessions WHERE agent_id = ? AND session_id = ?',
  ).get(agentId, sessionId) as { title: string } | undefined;
  const status = unconfirmed ? 'unconfirmed' : error ? 'failed' : 'done';
  db.sqlite.transaction(() => {
    db.sqlite.prepare(
      'UPDATE remote_chat_outbox SET status = ?, reply = ?, error = ?, updated_at = ? WHERE id = ?',
    ).run(status, input.reply ?? null, error ?? null, now, existing.id);
    db.sqlite.prepare('DELETE FROM remote_chat_outbox_images WHERE outbox_id=?').run(existing.id);
    db.sqlite.prepare('DELETE FROM remote_chat_outbox_options WHERE outbox_id=?').run(existing.id);
    db.sqlite.prepare('DELETE FROM remote_chat_questions WHERE outbox_id=?').run(existing.id);
    const text = error && (existing.stopping || unconfirmed)
      ? [parseRemoteOutboxProgress(existing.progressJson)?.text, '（' + error + '）'].filter(Boolean).join('\n\n')
      : error ? `（远程执行失败：${error}）` : (input.reply ?? '').trim();
    if (text) {
      // DSH history sync uses the same per-session event sequence as the live reply.
      // Codex may reuse item IDs across turns, so keep its outbox-scoped key.
      const dshEvent = !error && input.replyId && /^event-\d+$/.test(input.replyId) &&
        (readAgentRemotePlatform(db, agentId) ?? 'dsh') === 'dsh';
      const replyKey = unconfirmed ? `rmsg-${existing.id}-notice` :
        dshEvent ? messageKey(agentId, sessionId, input.replyId!) : `rmsg-${existing.id}-reply`;
      db.sqlite.prepare(
        `INSERT OR IGNORE INTO remote_chat_messages (id, agent_id, session_id, role, content, created_at)
         VALUES (?, ?, ?, 'assistant', ?, ?)`,
      ).run(replyKey, agentId, sessionId, text.slice(0, 32_000), now);
      db.sqlite.prepare(
        'UPDATE remote_chat_sessions SET updated_at = ? WHERE agent_id = ? AND session_id = ?',
      ).run(now, agentId, sessionId);
    }
  })();
  return {
    ok: true,
    sessionId,
    title: sessionRow?.title || '远程会话',
    progress: parseRemoteOutboxProgress(existing.progressJson),
  };
}

export class RemoteWorkerChat {
  readonly mode = 'managed' as const;
  readonly canCreate = true;
  get detail() {
    return chatBridgeReady(this.db, this.agent.id) ? '远程会话桥接在线，已收到持续轮询。'
      : '未检测到远程会话的持续轮询。请检查桥接插件授权并重启远端 DSH，排队消息会保留。';
  }
  readonly settingsScope = 'agent' as const;
  private readonly db: DbHandle;
  private readonly agent: AgentRecord;

  constructor(db: DbHandle, agent: AgentRecord) {
    this.db = db;
    this.agent = agent;
    ensureRemoteChatTables(db);
  }

  private defaultSettings(): NativeChatSettings {
    const platform = readAgentRemotePlatform(this.db, this.agent.id);
    const reported = this.db.sqlite.prepare(
      'SELECT models_json AS modelsJson, current_model AS currentModel FROM remote_chat_models WHERE agent_id = ?',
    ).get(this.agent.id) as { modelsJson: string; currentModel: string | null } | undefined;
    let models: NativeChatSettings['models'] = [];
    if (reported?.modelsJson) {
      try {
        const parsed = JSON.parse(reported.modelsJson) as unknown;
        if (Array.isArray(parsed)) {
          models = normalizeRemoteModels(parsed as Array<string | RemoteModelOption>, undefined, { platform });
        }
      } catch { /* ignore */ }
    }
    const agentRow = this.db.sqlite.prepare(
      'SELECT available_models AS availableModels, model_ref AS modelRef FROM agents WHERE id = ?',
    ).get(this.agent.id) as { availableModels: string | null; modelRef: string | null } | undefined;
    // DSH 的桥接目录可能只覆盖部分提供方。仅补回本智能体仍登记的配置模型，
    // 不将历史模型全量带回，也不从同名模型推断档位。旧版 DSH 未记录平台标记。
    const configured = agentRow?.modelRef?.trim();
    const missingDshModel = (platform === 'dsh' || platform === null) && configured &&
      parseDshModelTuple(configured) && !models.some(model => model.id === configured);
    if ((!models.length || missingDshModel) && agentRow?.availableModels) {
      try {
        const parsed = JSON.parse(agentRow.availableModels) as unknown;
        if (Array.isArray(parsed) && !models.length) {
          models = normalizeRemoteModels(parsed as Array<string | RemoteModelOption>, undefined, { platform });
        } else if (Array.isArray(parsed) && configured && missingDshModel && parsed.includes(configured)) {
          models.push(...normalizeRemoteModels([configured], undefined, { platform }));
        }
      } catch { /* ignore */ }
    }
    const currentModel = reported?.currentModel?.trim() || agentRow?.modelRef?.trim() || this.agent.modelRef?.trim() || models[0]?.id;
    if (currentModel && !models.some((entry) => entry.id === currentModel)) {
      models = [...normalizeRemoteModels([currentModel], undefined, { platform }), ...models];
    }
    return {
      models,
      ...(currentModel ? { currentModel } : {}),
    };
  }

  async settings(): Promise<NativeChatSettings> {
    return this.defaultSettings();
  }

  async prepareNewSession(): Promise<{ session: NativeChatSummary; settings: NativeChatSettings }> {
    const id = `session-remote-${randomUUID().slice(0, 12)}`;
    const now = new Date().toISOString();
    this.db.sqlite.prepare(
      `INSERT INTO remote_chat_sessions (agent_id, session_id, title, cwd, updated_at)
       VALUES (?, ?, '新远程会话', '', ?)`,
    ).run(this.agent.id, id, now);
    return {
      session: {
        id,
        title: '新远程会话',
        cwd: '',
        updatedAt: now,
      },
      settings: this.defaultSettings(),
    };
  }

  async list(all = false): Promise<NativeChatSummary[]> {
    expireInteractiveTurns(this.db, this.agent.id);
    const rows = this.db.sqlite.prepare(
      `SELECT session_id AS id, title, cwd, updated_at AS updatedAt,
       EXISTS(SELECT 1 FROM remote_chat_outbox o WHERE o.agent_id=s.agent_id AND o.session_id=s.session_id AND o.status='running') AS busy
       FROM remote_chat_sessions s
       WHERE agent_id = ?
       ORDER BY updated_at DESC
       LIMIT ${all ? -1 : 100}`,
    ).all(this.agent.id) as Array<{ id: string; title: string; cwd: string; updatedAt: string; busy: number }>;
    return rows.map((row) => ({
      id: row.id,
      busy: Boolean(row.busy),
      title: row.title || '远程会话',
      cwd: row.cwd || '',
      updatedAt: row.updatedAt,
    }));
  }

  async read(id: string, cursor?: string): Promise<NativeChatSnapshot & { remoteTurnId?: string; remoteSteerToken?: string; stopping?: boolean; remoteNotice?: string; remotePending?: boolean; remoteQuestion?: RemoteQuestion }> {
    if (!cursor) expireInteractiveTurns(this.db, this.agent.id);
    const row = this.db.sqlite.prepare(
      `SELECT session_id AS id, title, cwd, updated_at AS updatedAt
       FROM remote_chat_sessions
       WHERE agent_id = ? AND session_id = ?`,
    ).get(this.agent.id, id) as { id: string; title: string; cwd: string; updatedAt: string } | undefined;
    const now = new Date().toISOString();
    // Resolve the anchor in this agent/session only. Equal timestamps are common
    // when a bridge delivers a batch, so created_at alone cannot be a cursor.
    const anchor = cursor?.startsWith('r:') ? this.db.sqlite.prepare(
      'SELECT created_at AS at, rowid AS seq FROM remote_chat_messages WHERE agent_id=? AND session_id=? AND id=?',
    ).get(this.agent.id, id, cursor.slice(2)) as { at: string; seq: number } | undefined : undefined;
    if (cursor && !anchor) throw new Error('无效的远程会话历史游标，请刷新后重试');
    const msgs = this.db.sqlite.prepare(
      `SELECT id, role, content, created_at AS createdAt
       FROM remote_chat_messages
       WHERE agent_id = ? AND session_id = ?
       ${anchor ? 'AND (created_at, rowid) < (?, ?)' : ''}
       ORDER BY created_at DESC, rowid DESC
       LIMIT 201`,
    ).all(this.agent.id, id, ...(anchor ? [anchor.at, anchor.seq] : [])) as Array<{
      id: string; role: string; content: string; createdAt: string;
    }>;
    const hasOlder = msgs.length > 200;
    if (hasOlder) msgs.pop();
    const historyCursor = hasOlder ? 'r:' + msgs.at(-1)!.id : undefined;
    const pending = this.db.sqlite.prepare(
      `SELECT COUNT(*) AS n, SUM(status='pending') AS queued FROM remote_chat_outbox
       WHERE agent_id = ? AND session_id = ? AND status IN ('pending', 'running')`,
    ).get(this.agent.id, id) as { n: number; queued: number };
    const activeStream = this.db.sqlite.prepare(
      `SELECT id, status, cancel_requested AS stopping, progress_json AS progressJson, updated_at AS updatedAt FROM remote_chat_outbox
       WHERE agent_id = ? AND session_id = ? AND status IN ('running','pending')
       ORDER BY status='running' DESC, created_at ASC LIMIT 1`,
    ).get(this.agent.id, id) as { id: string; status: string; stopping: number; progressJson: string | null; updatedAt: string } | undefined;
    const messages: NativeChatMessage[] = msgs.reverse().map((m) => ({
      id: m.id,
      role: m.role === 'user' ? 'user' : 'assistant',
      content: m.content,
      status: 'done',
      createdAt: m.createdAt,
    }));
    const liveProgress = parseRemoteOutboxProgress(activeStream?.progressJson);
    const remoteQuestion = !cursor && activeStream?.status === 'running' ? currentRemoteQuestion(this.db, this.agent.id, id) : undefined;
    let remoteNotice: string | undefined;
    if (activeStream) {
      const silence = Date.now() - Date.parse(activeStream.updatedAt);
      if (activeStream.status === 'pending') {
        const reason = remoteQueueReason(this.db, this.agent.id);
        if (silence >= 15_000 || reason !== '远端尚未领取消息') {
          const elapsed = silence >= 15_000 ? `已等待 ${Math.floor(silence / 15_000) * 15} 秒，` : '';
          remoteNotice = `${reason}。${elapsed}可取消排队。`;
        }
      } else if (silence > 90_000) {
        remoteNotice = activeStream.stopping ? '尚未收到停止回执，请在云电脑核实。'
          : '远端已领取消息，但超过 90 秒没有心跳。正在等待重连，请勿重复发送。';
      }
    }
    if (!cursor && activeStream && liveProgress) {
      const liveContent = formatRemoteStreamContent(liveProgress);
      if (liveContent) {
        messages.push({
          id: `rmsg-${activeStream.id}-stream`,
          role: 'assistant',
          content: liveContent,
          status: 'streaming',
          createdAt: liveProgress.updatedAt || activeStream.updatedAt || now,
        });
      }
    }
    return {
      session: {
        id,
        title: row?.title || '远程会话',
        cwd: row?.cwd || '',
        updatedAt: row?.updatedAt || now,
      },
      messages,
      ...(historyCursor ? { historyCursor } : {}),
      busy: pending.n > 0,
      hasQueuedMessages: pending.queued > 0,
      ...(remoteNotice ? { remoteNotice } : {}),
      ...(remoteQuestion ? { remoteQuestion } : {}),
      ...(activeStream?.status === 'pending' ? { remotePending: true } : {}),
      ...(activeStream ? { remoteTurnId: activeStream.id, remoteSteerToken: remoteSteerToken(this.db, this.agent.id, activeStream.id), stopping: Boolean(activeStream.stopping) } : {}),
    };
  }

  async send(input: NativeChatTurn): Promise<void> {
    const now = new Date().toISOString();
    const sessionId = input.sessionId || `session-remote-${randomUUID().slice(0, 12)}`;
    const title = input.prompt.trim().replace(/\s+/g, ' ').slice(0, 48) || '远程会话';
    const outboxId = `rout-${randomUUID()}`;
    this.db.sqlite.transaction(() => {
      this.db.sqlite.prepare(
        `INSERT INTO remote_chat_sessions (agent_id, session_id, title, cwd, updated_at)
         VALUES (?, ?, ?, '', ?)
         ON CONFLICT(agent_id, session_id) DO UPDATE SET
           title = CASE WHEN remote_chat_sessions.title = '新远程会话' THEN excluded.title ELSE remote_chat_sessions.title END,
           updated_at = excluded.updated_at`,
      ).run(this.agent.id, sessionId, title, now);
      this.db.sqlite.prepare(
        `INSERT INTO remote_chat_messages (id, agent_id, session_id, role, content, created_at)
         VALUES (?, ?, ?, 'user', ?, ?)`,
      ).run(`rmsg-${outboxId}-user`, this.agent.id, sessionId, input.prompt.trim(), now);
      this.db.sqlite.prepare(
        `INSERT INTO remote_chat_outbox (id, agent_id, session_id, prompt, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'pending', ?, ?)`,
      ).run(outboxId, this.agent.id, sessionId, input.prompt.trim(), now, now);
      if (input.images?.length) {
        this.db.sqlite.prepare('INSERT INTO remote_chat_outbox_images (outbox_id, images) VALUES (?, ?)')
          .run(outboxId, JSON.stringify(input.images.map(image => image.id)));
      }
      if (input.model?.trim() || input.effort?.trim() || input.remoteGit || input.permission || input.auto || input.waitForReply) {
        this.db.sqlite.prepare('INSERT INTO remote_chat_outbox_options (outbox_id, model, effort, remote_git, permission, auto, non_interactive) VALUES (?, ?, ?, ?, ?, ?, ?)')
          .run(outboxId, input.model?.trim() || null, input.effort?.trim() || null,
            input.remoteGit ? JSON.stringify(input.remoteGit) : null,
            input.permission?.trim() || null, input.auto ? 1 : null, input.waitForReply ? 1 : null);
      }
    })();
    input.onSession({ id: sessionId, title, cwd: '', updatedAt: now });
    if (!input.waitForReply) {
      input.onQueued?.();
      return;
    }
    // 轮巡/同步调用方显式要求等待回执时，阻塞等待远端桥接执行完成并回传正文。
    const { reply, streamedText } = await waitForRemoteChatOutbox(this.db, this.agent.id, outboxId, {
      stopSessionOnAbort: input.stopRemoteOnAbort ? sessionId : undefined,
      signal: input.signal,
      timeoutMs: input.timeoutMs,
      onAccepted: input.onAccepted,
      onDelta: input.onDelta,
      onProgress: input.onProgress,
    });
    if (reply) {
      if (input.onFinalText) input.onFinalText(reply);
      else if (reply.startsWith(streamedText)) {
        const tail = reply.slice(streamedText.length);
        if (tail) input.onDelta(tail);
      } else {
        input.onDelta(reply);
      }
    }
  }
}
