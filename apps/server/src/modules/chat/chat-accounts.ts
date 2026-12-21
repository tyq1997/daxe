import { existsSync, mkdirSync, symlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import type { NativeChatSummary } from '@daex/adapters';
import type { DbHandle } from '../../db/client.ts';
import { appError } from '../../http/errors.ts';
import { AccountProfileService } from '../agents/account-relay.ts';
import { profileKey, clearProfileUsageCache, hasProfileLogin, probeProfileUsage, type ProfileUsageSnapshot } from '../agents/account-usage.ts';
import { activateAntigravityAccount, getActiveAntigravityEmail, readAntigravityVaultMeta } from '../agents/antigravity-vault.ts';
import { resolveProfileDirectory } from '../agents/profile-directory.ts';
import { isAuthorizedChatCwd } from './worktree-routes.ts';
import { parseJson } from '../agents/view.ts';
import type { SecretVault } from '../secrets/vault.ts';
import type { AgentRecord } from './native-sessions.ts';
import { readAgentRemotePlatform } from './remote-bridges.ts';
import { chatBridgeReady, readRemoteBridgeState } from './remote-chat.ts';
import { remoteAccount } from './remote-account.ts';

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

export async function chatAccounts(deps: Dependencies, agent: AgentRecord, refresh = false, selected?: string): Promise<Choice[]> {
  const db = deps.db();
  const gate = chatAccountScope(db, agent);
  if (!gate) return [];
  const { platform } = gate;
  if (gate.scope === 'remote' && (platform === 'codex' || platform === 'antigravity')) {
    const state = readRemoteBridgeState(db, agent.id, platform);
    if (!chatBridgeReady(db, agent.id) || state.authState !== 'signed-in' ||
        !state.updatedAt || !(Date.now() - Date.parse(state.updatedAt) < 120_000)) return [];
    const usage = remoteAccount(db, agent.id, platform);
    return [{ id: 'remote', state: 'healthy', label: usage?.accountEmail || usage?.planType || '远程账号',
      usage: { checkedAt: state.updatedAt, ...usage, loggedIn: true } }];
  }
  const { root, profiles } = pool(deps, agent);
  const rows = await Promise.all(profiles.map(async (profile): Promise<Choice | undefined> => {
    if (selected && selected !== profile.id) return;
    const { id, provider, billingType, label, state } = profile;
    if (provider !== platform && !(provider === 'api_key' && billingType === 'api_key')) return;
    try {
      const dir = resolveProfileDirectory(root, profile.profileDir);
      if (billingType === 'api_key') {
        if (platform === 'antigravity' || !profileKey(deps.vault, id)) return;
      } else if (!hasProfileLogin(dir, platform)) {
        clearProfileUsageCache(id);
        return;
      }
      const usage = await probeProfileUsage(root, profile, platform, { forceRefresh: refresh });
      if (usage.loggedIn) return { id, label, state, usage };
    } catch { /* One inaccessible profile must not hide the other signed-in accounts. */ }
  }));
  return rows.filter((row): row is Choice => Boolean(row));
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
  if (gate && profile.provider !== platform && !(profile.provider === 'api_key' && profile.billingType === 'api_key')) {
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
    if ((await getActiveAntigravityEmail())?.toLowerCase() !== email) {
      await activateAntigravityAccount(dir);
      clearProfileUsageCache();
      if ((await getActiveAntigravityEmail())?.toLowerCase() !== email) throw appError('CONFLICT', addAccount);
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
  return db.sqlite;
}

export function rememberCodexProfile(db: DbHandle, agent: AgentRecord, session: NativeChatSummary) {
  if (agent.adapterType !== 'codex' || !agent.chatProfileId) return;
  threadStore(db).prepare('INSERT OR REPLACE INTO native_codex_profiles VALUES (?,?,?,?,?,?)')
    .run(agent.id, session.id, agent.chatProfileId, session.title, session.cwd, session.updatedAt);
}

export function profileThreads(db: DbHandle, agent: AgentRecord) {
  if (agent.adapterType !== 'codex' || agent.deviceId || agent.scope === 'remote') return [];
  const rows = threadStore(db).prepare('SELECT s.session_id AS id,s.title,s.cwd,s.updated_at AS updatedAt,s.profile_id AS accountProfileId ' +
    'FROM native_codex_profiles s JOIN agent_account_profiles p ON p.id=s.profile_id AND p.agent_id=s.agent_id ' +
    'WHERE s.agent_id=? ORDER BY s.updated_at DESC LIMIT 100').all(agent.id) as (NativeChatSummary & { accountProfileId: string })[];
  return rows.filter((row) => isAuthorizedChatCwd(row.cwd, agent, db.path));
}

export function codexProfileForThread(db: DbHandle, agent: AgentRecord, id?: string) {
  if (!id || agent.adapterType !== 'codex' || agent.deviceId || agent.scope === 'remote') return;
  const row = threadStore(db).prepare('SELECT profile_id FROM native_codex_profiles WHERE agent_id=? AND session_id=?')
    .get(agent.id, id) as { profile_id: string } | undefined;
  return row?.profile_id;
}

export function historyAgent(deps: Dependencies, agent: AgentRecord, id?: string) {
  const profileId = codexProfileForThread(deps.db(), agent, id);
  if (!profileId) return agent;
  const root = profilesRoot(deps);
  const row = deps.db().sqlite.prepare('SELECT profile_dir FROM agent_account_profiles WHERE id=? AND agent_id=?')
    .get(profileId, agent.id) as { profile_dir: string } | undefined;
  if (!row) return agent;
  const home = resolveProfileDirectory(root, row.profile_dir);
  return { ...agent, env: JSON.stringify({ ...parseJson(agent.env, {}), CODEX_HOME: home }) };
}
