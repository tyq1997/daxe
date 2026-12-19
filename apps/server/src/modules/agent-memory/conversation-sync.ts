import type { DbHandle } from '../../db/client.ts';
import { nativeChatProvider, type AgentRecord } from '../chat/native-sessions.ts';
import type { MemoryAccess } from './connections.ts';
import { fingerprint, importedSnapshot, projectCatalog, type Catalog } from './conversation-projects.ts';
import { saveConversation } from './conversations.ts';
import { personalMemoryWorkspace, type HonchoMemory } from './honcho.ts';

type Access = (agentId: string, teamId: string, sessionId: string) => MemoryAccess | undefined;
type Source = { source_key: string; revision: string; platform: string; title: string };
type Pending = { next: string; seen: Set<string> };

export function conversationSync(db: () => DbHandle, memory: () => HonchoMemory, env: NodeJS.ProcessEnv,
  access: Access, failed: (message: string) => void) {
  let closing = false;
  let backlog = false;
  const cursors = new Map<string, Pending>();
  const retry = new Map<string, number>();
  const done = (key: string, rev: string) => db().sqlite.prepare(
    'SELECT 1 FROM conversation_memory_progress WHERE source_hash=? AND revision=?').get(key, rev);
  function mark(key: string, rev: string) {
    db().sqlite.prepare(`INSERT OR REPLACE INTO conversation_memory_progress(source_hash,revision) VALUES(?,?)`).run(key, rev);
    retry.delete(key);
  }

  async function imports(agent: AgentRecord, auth: MemoryAccess, catalog: Catalog, version: string) {
    if (auth.scope.connectionId || auth.scope.projectId || !catalog.projects.length) return;
    const personal = personalMemoryWorkspace(auth.scope.userId);
    const rows = db().sqlite.prepare(`SELECT source_key,revision,platform,title FROM agent_memory_local_sources
      WHERE scope_id=? AND kind='session' AND lower(platform)=? ORDER BY updated_at DESC`)
      .all(personal, agent.adapterType.toLowerCase()) as Source[];
    let budget = 48;
    for (const row of rows) {
      if (closing) break;
      const key = fingerprint([agent.id, auth.scope, 'import', row.source_key]);
      const revision = fingerprint([version, row.revision]);
      if (done(key, revision) || (retry.get(key) ?? 0) > Date.now()) continue;
      if (!budget--) { backlog = true; break; }
      const input = db().sqlite.prepare('SELECT content FROM agent_memory_local_sources WHERE scope_id=? AND source_key=? AND revision=?')
        .get(personal, row.source_key, row.revision) as { content: string } | undefined;
      if (!input) continue;
      const allowed = () => !closing && sameScope(auth, access(agent.id, auth.scope.teamId, ''));
      try {
        const snapshot = importedSnapshot('import-' + key.slice(0, 12), row.title, input.content);
        await saveConversation(memory(), auth.scope, auth.sourceIdentity, row.platform, snapshot, catalog, true, allowed);
        if (allowed()) mark(key, revision);
      } catch { retry.set(key, Date.now() + 120_000); failed('历史导入归纳将在下轮重试'); }
    }
  }

  function sameScope(before: MemoryAccess, after?: MemoryAccess) {
    return !!after && JSON.stringify(before.scope) === JSON.stringify(after.scope);
  }

  async function syncAgent(agent: AgentRecord) {
    const team = agent.teamId;
    if (!team || closing || !memory().status(team).configured) return;
    const auth = access(agent.id, team, '');
    let catalog = auth && projectCatalog(db(), auth.scope);
    const versionOf = (data: Catalog) => fingerprint([data.projects, [...data.issues], data.bound]);
    let version = catalog && versionOf(catalog);
    const native = async () => {
      const provider = nativeChatProvider(db(), agent, env);
      if (!provider) return;
      const sessions = await provider.list(true, undefined, true);
      let budget = 8;
      for (const session of sessions) {
        if (closing) break;
        const binding = access(agent.id, team, session.id);
        if (!binding) continue;
        catalog ??= projectCatalog(db(), binding.scope);
        version ??= versionOf(catalog);
        const key = fingerprint([agent.id, binding.scope, session.id]);
        const revision = fingerprint([version, session.updatedAt, session.title]);
        if (done(key, revision) || (retry.get(key) ?? 0) > Date.now()) continue;
        if (!budget--) { backlog = true; break; }
        try {
          const allowed = () => !closing && sameScope(binding, access(agent.id, team, session.id));
          const recent = await provider.read(session.id);
          if (!allowed()) continue;
          await saveConversation(memory(), binding.scope, binding.sourceIdentity, agent.adapterType, recent, catalog, false, allowed);
          // 即使原会话正在运行也回看历史，每轮限制页数，避免整段历史占满同步队列。
          let pending = cursors.get(key);
          if (!pending && recent.historyCursor) pending = { next: recent.historyCursor, seen: new Set() };
          for (let page = 0; pending && page < 3 && allowed(); page++) {
            const older = await provider.read(session.id, pending.next);
            await saveConversation(memory(), binding.scope, binding.sourceIdentity, agent.adapterType, older, catalog, false, allowed);
            pending.seen.add(pending.next);
            if (older.historyCursor && pending.seen.has(older.historyCursor)) throw new Error('重复的历史游标');
            pending = older.historyCursor ? { next: older.historyCursor, seen: pending.seen } : undefined;
          }
          if (pending) { cursors.set(key, pending); backlog = true; }
          else {
            cursors.delete(key);
            if (allowed() && !recent.busy && !recent.hasQueuedMessages) mark(key, revision);
          }
        } catch {
          cursors.delete(key);
          retry.set(key, Date.now() + 90_000);
          failed('原生会话记忆将在下次同步重试');
        }
      }
    };
    await Promise.all([
      native().catch(() => failed('原生会话目录暂未同步到记忆库')),
      auth && catalog && version && imports(agent, auth, catalog, version),
    ]);
  }

  async function run() {
    backlog = false;
    const agents = db().sqlite.prepare(`SELECT a.id,a.adapter_type AS adapterType,a.adapter_config AS adapterConfig,
      a.args,a.command,a.cwd,a.device_id AS deviceId,m.team_id AS teamId,a.scope,a.env,a.enabled,a.model_ref AS modelRef
      FROM agents a JOIN agent_memory_connections m ON m.agent_id=a.id AND (m.team_id=a.team_id OR a.team_id IS NULL)
      WHERE a.enabled=1 AND a.scope='local' AND a.device_id IS NULL AND a.owner_user_id=m.user_id
        AND m.state='connected' AND m.consent='granted' AND m.write_policy='read_write'`).all() as unknown as AgentRecord[];
    await Promise.all(agents.map(agent => syncAgent(agent).catch(() => failed('智能体的会话同步暂不可用'))));
  }
  return { run, hasBacklog: () => !closing && backlog, stop: () => { closing = true; } };
}
