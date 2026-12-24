import type { DbHandle } from '../../db/client.ts';
import { nativeChatProvider, type AgentRecord, type ChatProvider } from './native-sessions.ts';
import { codexHistoryForTurn, codexProfileForThread, historyAgent, profileThreads,
  rememberCodexProfile, requireChatAccount } from './chat-accounts.ts';

export type DesktopAccountContext = Pick<Parameters<typeof requireChatAccount>[0], 'env' | 'vault'>;

// Desktop Codex sessions may live under different account profiles. Reuse the sidebar's
// authorized store and resolve the bound account again at the read and send boundaries.
export function desktopChatProvider(db: DbHandle, agent: AgentRecord, env: NodeJS.ProcessEnv,
  cwd: string, primary: ChatProvider, accounts?: DesktopAccountContext): ChatProvider {
  if (agent.adapterType !== 'codex' || agent.deviceId || agent.scope === 'remote') return primary;
  const deps = { db: () => db, env: accounts?.env ?? env, vault: accounts?.vault };
  function scoped(record: AgentRecord) {
    const provider = nativeChatProvider(db, record, env, { cwd });
    if (!provider) throw new Error('当前账号没有可用的桌面会话');
    return provider;
  }
  async function active(id?: string) {
    const selected = await requireChatAccount(deps, agent, codexProfileForThread(db, agent, id));
    return { selected, provider: scoped(selected) };
  }
  return {
    ...primary,
    async list(all, current, includeArchived) {
      const pinned = profileThreads(db, agent, all);
      const rows = await primary.list(all, current, includeArchived).catch(error => {
        if (!pinned.length) throw error;
        return [];
      });
      const sessions = new Map(rows.map(row => [row.id, row]));
      for (const row of pinned) {
        const currentRow = sessions.get(row.id);
        if (!currentRow || currentRow.updatedAt < row.updatedAt) sessions.set(row.id, row);
      }
      return [...sessions.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    },
    read(id, cursor, limit) {
      const source = historyAgent(deps, agent, id);
      return (source === agent ? primary : scoped(source)).read(id, cursor, limit);
    },
    async settings(id, model) {
      // Like the desktop settings route, reading a catalog must not require creating a
      // new thread or choosing a writable account first.
      const source = historyAgent(deps, agent, id);
      const provider = source === agent ? primary : scoped(source);
      return provider.settings?.(id, model) ?? { models: [] };
    },
    async prepareNewSession() {
      const { selected, provider } = await active();
      if (!provider.prepareNewSession) throw new Error('当前账号不能创建会话');
      const prepared = await provider.prepareNewSession();
      rememberCodexProfile(db, selected, prepared.session);
      return prepared;
    },
    async send(turn) {
      const { selected, provider } = await active(turn.sessionId);
      const history = codexHistoryForTurn(deps, agent, selected, turn.sessionId);
      let owner: string | undefined;
      await provider.send({
        ...turn,
        ...(history ? { codexHistory: { home: history.home, fallbackOnly: history.fallbackOnly,
          onResumed: () => { owner = history.owner; } } } : {}),
        onSession(session) {
          if (!turn.sessionId || session.id === turn.sessionId) rememberCodexProfile(db, selected, session, owner);
          turn.onSession(session);
        },
      });
    },
  };
}
