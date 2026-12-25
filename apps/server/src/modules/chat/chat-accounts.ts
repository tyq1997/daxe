import { existsSync, mkdirSync, symlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import type { NativeChatSummary } from '@daex/adapters';
import type { DbHandle } from '../../db/client.ts';
import { appError } from '../../http/errors.ts';
import { AccountProfileService } from '../agents/account-relay.ts';
import { profilePlatform, profileKey, clearProfileUsageCache, hasProfileLogin, probeProfileUsage, type ProfileUsageSnapshot } from '../agents/account-usage.ts';
import { getActiveAntigravityEmail, readAntigravityVaultMeta } from '../agents/antigravity-vault.ts';
import { resolveProfileDirectory } from '../agents/profile-directory.ts';
import { isAuthorizedChatCwd } from './worktree-routes.ts';
import { parseJson } from '../agents/view.ts';
import type { SecretVault } from '../secrets/vault.ts';
import type { AgentRecord } from './native-sessions.ts';
import { readAgentRemotePlatform } from './remote-bridges.ts';
import { chatBridgeReady, readRemoteBridgeState } from './remote-chat.ts';
import { remoteAccount, requestRemoteQuota } from './remote-account.ts';

type Dependencies = { db(): DbHandle; env: NodeJS.ProcessEnv; vault?: () => SecretVault };
type Choice = { id: string; label: string; state: string; usage: ProfileUsageSnapshot };
const addAccount = '请先在账号池中添加并登录此智能体的账号';
const remoteLogin = '请先在远程电脑上登录此智能体，再刷新账号状态';

export function chatAccountScope(db: DbHandle, agent: AgentRecord) {
  const remote = agent.adapterType === 'external' || Boolean(agent.deviceId) || agent.scope === 'remote';
  const raw = remote ? readAgentRemotePlatform(db, agent.id) ?? agent.platformId ?? agent.adapterType
    : agent.adapterType === 'acp' ? agent.platformId || basename(agent.command ?? '').replace(/\.(exe|cmd|bat)$/i, '')
    : agent.adapterType;
  const platform = raw === 'anti-gravity' ? 'antigravity' : raw.toLowerCase();
  if (platform === 'codex' || platform === 'antigravity') return { scope: remote ? 'remote' : 'local', platform } as const;
  if (!remote && (platform === 'claude' || platform === 'grok')) return { scope: 'local', platform } as const;
  return undefined;
}

function profilesRoot(deps: Dependencies) {
  const db = deps.db();
  return resolve(deps.env['DAEX_ACCOUNT_PROFILES_DIR']?.trim() ||
    join(dirname(deps.env['DAEX_DB_PATH']?.trim() || db.path), 'account-profiles'));
}

function pool(deps: Dependencies, agent: AgentRecord) {
  const root = profilesRoot(deps);
  const profiles = new AccountProfileService(deps.db(), { profilesRoot: root }).list({ agentId: agent.id, enabled: true });
  return { root, profiles };
}

export async function chatAccounts(deps: Dependencies, agent: AgentRecord, refresh = false, selected?: string,
  preview?: { preferred: string; partial: boolean }): Promise<Choice[]> {
  const db = deps.db();
  const gate = chatAccountScope(db, agent);
  if (!gate) return [];
  const { platform } = gate;
  if (gate.scope === 'remote' && (platform === 'codex' || platform === 'antigravity')) {
    const state = readRemoteBridgeState(db, agent.id, platform);
    if (!chatBridgeReady(db, agent.id) || state.authState !== 'signed-in' ||
        !state.updatedAt || !(Date.now() - Date.parse(state.updatedAt) < 120_000)) return [];
    if (refresh) requestRemoteQuota(db, agent.id);
    const usage = remoteAccount(db, agent.id, platform);
    const note = usage?.planType === 'API Key' ? 'API Key 按量计费'
      : usage?.primary || usage?.secondary ? undefined
      : '远程电脑尚未回传额度，请刷新或检查远程桥接版本及网络。';
    return [{ id: 'remote', state: 'healthy', label: usage?.accountEmail || usage?.planType || '远程账号',
      usage: { checkedAt: state.updatedAt, note, ...usage, loggedIn: true } }];
  }
  const { root, profiles } = pool(deps, agent);
  const activeEmail = platform === 'antigravity' && profiles.length ? await getActiveAntigravityEmail({ force: refresh }) : undefined;
  let remaining = profiles.length;
  const tasks = profiles.map(async (profile): Promise<Choice | undefined> => {
    if (selected && selected !== profile.id) return;
    const { id, provider, billingType, label, state } = profile;
    if (profilePlatform(provider, platform) !== platform) return;
    try {
      const dir = resolveProfileDirectory(root, profile.profileDir);
      if (billingType === 'api_key') {
        if (platform === 'antigravity' || !profileKey(deps.vault, id)) return;
      } else if (!hasProfileLogin(dir, platform)) {
        clearProfileUsageCache(id, root);
        return;
      }
      const usage = await probeProfileUsage(root, profile, platform, { forceRefresh: refresh, activeEmail });
      if (usage.loggedIn) return { id, label, state, usage };
    } catch { /* One inaccessible profile must not hide the other signed-in accounts. */ }
  }).map((task) => task.finally(() => { remaining--; }));
  // Return the requested account first if other providers are still probing.
  // Never guess a replacement while the selected account is unresolved.
  if (preview && tasks.length > 1 && platform !== 'antigravity') {
    const index = preview.preferred ? profiles.findIndex((p) => p.id === preview.preferred) : 0;
    const first = await tasks[index];
    if (first && remaining) {
      preview.partial = true;
      return [first];
    }
  }
  const rows = await Promise.all(tasks);
  const choices = rows.filter((row): row is Choice => Boolean(row));
  return platform === 'antigravity'
    ? choices.sort((a, b) => Number(!!b.usage.activeInSystem) - Number(!!a.usage.activeInSystem)) : choices;
}

// Check again at the write boundary, including queued sends, forks and pre-created sessions.
// Only the provider receives the scoped environment. Never return it in the account response.
export async function requireChatAccount(deps: Dependencies, agent: AgentRecord, selected?: string): Promise<AgentRecord> {
  const gate = chatAccountScope(deps.db(), agent);
  if (!gate && !selected) return agent;
  const [choice] = await chatAccounts(deps, agent, false, selected);
  if (gate?.scope === 'remote') {
    if (!choice || (selected && selected !== choice.id)) throw appError('CONFLICT', remoteLogin);
    return agent;
  }
  const { root, profiles } = pool(deps, agent);
  const profile = profiles.find((item) => item.id === (gate ? choice?.id : selected));
  if (!profile) {
    if (!gate) return agent;
    throw appError('CONFLICT', addAccount);
  }
  const dir = resolveProfileDirectory(root, profile.profileDir);
  const env = parseJson<Record<string, string>>(agent.env, {});
  const platform = gate?.platform ?? agent.adapterType;
  if (gate) mkdirSync(dir, { recursive: true });
  if (gate && profilePlatform(profile.provider, platform) !== platform) {
    throw appError('CONFLICT', addAccount);
  }
  if (platform === 'claude') delete env['ANTHROPIC_API_KEY'];
  if (platform === 'codex') delete env['OPENAI_API_KEY'];
  if (gate && profile.billingType === 'api_key') {
    const secret = profileKey(deps.vault, profile.id);
    if (!secret || platform === 'antigravity') throw appError('CONFLICT', addAccount);
    env[platform === 'grok' ? 'XAI_API_KEY' : platform === 'claude' ? 'ANTHROPIC_API_KEY' : 'OPENAI_API_KEY'] = secret;
  } else if (gate && !hasProfileLogin(dir, platform)) throw appError('CONFLICT', addAccount);
  if (platform === 'codex') {
    if (profile.sessionShareMode !== 'isolated') {
      const src = join(deps.env['CODEX_HOME']?.trim() || join(homedir(), '.codex'), 'sessions');
      const dst = join(dir, 'sessions');
      if (existsSync(src) && !existsSync(dst)) {
        try { symlinkSync(src, dst, process.platform === 'win32' ? 'junction' : 'dir'); } catch { /* directory may already exist */ }
      }
    }
    env['CODEX_HOME'] = dir;
  } else if (platform === 'antigravity') {
    const email = readAntigravityVaultMeta(dir)?.email.toLowerCase();
    if (!email) throw appError('CONFLICT', addAccount);
    if ((await getActiveAntigravityEmail({ force: true }))?.toLowerCase() !== email) {
      throw appError('CONFLICT', 'AntiGravity 当前登录账号已变化，请在账号管理中确认后刷新。');
    }
  } else if (platform === 'claude') env['CLAUDE_CONFIG_DIR'] = dir;
  else if (platform === 'grok') env['GROK_HOME'] = dir;
  else if (platform === 'gemini') env['GEMINI_CLI_HOME'] = dir;
  else if (platform === 'workbuddy') env['WORKBUDDY_HOME'] = dir;
  return { ...agent, env: JSON.stringify(env), chatProfileId: profile.id };
}

// Codex indexes threads under CODEX_HOME. Preserve only the binding and sidebar
// metadata, not credentials or transcripts. Revalidate the directory on every read.
function threadStore(db: DbHandle) {
  db.sqlite.exec('CREATE TABLE IF NOT EXISTS native_codex_profiles (' +
    'agent_id TEXT, session_id TEXT, profile_id TEXT, title TEXT, cwd TEXT, updated_at TEXT, PRIMARY KEY(agent_id, session_id))');
  // The original history stays in one place, even across A -> B -> C.
  // An empty owner denotes the agent's original non-pool CODEX_HOME.
  db.sqlite.exec('CREATE TABLE IF NOT EXISTS native_codex_history_owners (' +
    'agent_id TEXT, session_id TEXT, profile_id TEXT NOT NULL, PRIMARY KEY(agent_id, session_id))');
  return db.sqlite;
}

export function rememberCodexProfile(db: DbHandle, agent: AgentRecord, session: NativeChatSummary, owner?: string) {
  if (agent.adapterType !== 'codex' || !agent.chatProfileId) return;
  const store = threadStore(db);
  store.transaction(() => {
    if (owner !== undefined) store.prepare('INSERT OR IGNORE INTO native_codex_history_owners VALUES (?,?,?)')
      .run(agent.id, session.id, owner);
    store.prepare('INSERT OR REPLACE INTO native_codex_profiles VALUES (?,?,?,?,?,?)')
      .run(agent.id, session.id, agent.chatProfileId, session.title, session.cwd, session.updatedAt);
  })();
}

export function profileThreads(db: DbHandle, agent: AgentRecord, all = false) {
  if (agent.adapterType !== 'codex' || agent.deviceId || agent.scope === 'remote') return [];
  const rows = threadStore(db).prepare('SELECT s.session_id AS id,s.title,s.cwd,s.updated_at AS updatedAt,s.profile_id AS accountProfileId ' +
    'FROM native_codex_profiles s JOIN agent_account_profiles p ON p.id=s.profile_id AND p.agent_id=s.agent_id ' +
    'WHERE s.agent_id=? ORDER BY s.updated_at DESC LIMIT ?').all(agent.id, all ? -1 : 100) as (NativeChatSummary & { accountProfileId: string })[];
  return rows.filter((row) => isAuthorizedChatCwd(row.cwd, agent, db.path, db));
}

export function codexProfileForThread(db: DbHandle, agent: AgentRecord, id?: string) {
  if (!id || agent.adapterType !== 'codex' || agent.deviceId || agent.scope === 'remote') return;
  const row = threadStore(db).prepare('SELECT profile_id FROM native_codex_profiles WHERE agent_id=? AND session_id=?')
    .get(agent.id, id) as { profile_id: string } | undefined;
  return row?.profile_id;
}

function historyOwner(db: DbHandle, agent: AgentRecord, id?: string) {
  const bound = codexProfileForThread(db, agent, id);
  if (!bound) return undefined;
  const row = db.sqlite.prepare('SELECT profile_id FROM native_codex_history_owners WHERE agent_id=? AND session_id=?')
    .get(agent.id, id) as { profile_id: string } | undefined;
  return row?.profile_id ?? bound;
}

export function codexHistoryForTurn(deps: Dependencies, agent: AgentRecord, selected: AgentRecord, id?: string) {
  if (!id || agent.adapterType !== 'codex' || agent.deviceId || agent.scope === 'remote' || !selected.chatProfileId) return;
  const owner = historyOwner(deps.db(), agent, id);
  if (owner === selected.chatProfileId) return;
  const source = withHistoryHome(deps, agent, owner);
  const home = parseJson<Record<string, string>>(source.env, {})['CODEX_HOME'] ||
    deps.env['CODEX_HOME'] || process.env['CODEX_HOME'] || join(homedir(), '.codex');
  return { home, owner: owner ?? '', fallbackOnly: owner === undefined };
}

export function historyAgent(deps: Dependencies, agent: AgentRecord, id?: string) {
  return withHistoryHome(deps, agent, historyOwner(deps.db(), agent, id));
}

function withHistoryHome(deps: Dependencies, agent: AgentRecord, profileId?: string) {
  if (!profileId) return agent;
  const root = profilesRoot(deps);
  const row = deps.db().sqlite.prepare('SELECT profile_dir FROM agent_account_profiles WHERE id=? AND agent_id=?')
    .get(profileId, agent.id) as { profile_dir: string } | undefined;
  if (!row) throw appError('CONFLICT', '原会话所在账号目录不可用，请恢复原账号后重试。');
  const home = resolveProfileDirectory(root, row.profile_dir);
  return { ...agent, env: JSON.stringify({ ...parseJson(agent.env, {}), CODEX_HOME: home }) };
}
