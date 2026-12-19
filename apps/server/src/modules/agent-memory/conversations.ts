import type { NativeChatSnapshot } from '@daex/adapters';
import { cleanConversationText, projectNotes, type Catalog } from './conversation-projects.ts';
import { personalMemoryWorkspace, type HonchoMemory, type MemoryRecord, type MemoryScopeKey } from './honcho.ts';

export function conversationRecords(adapter: string, snapshot: NativeChatSnapshot): MemoryRecord[] {
  const { session, messages } = snapshot;
  const title = cleanConversationText(session.title).slice(0, 42) || adapter;
  return messages.flatMap(({ id, status, role, content }) => {
    if (status !== 'done') return [];
    const visible = cleanConversationText(content);
    if (!visible) return [];
    const speaker = role === 'user' ? '用户' : '智能体';
    return [{
      key: JSON.stringify(['conversation', adapter, session.id, id, role]),
      title: `会话 · ${title} · ${speaker} · ${visible.replace(/\s+/g, ' ').slice(0, 56)}`,
      content: `${speaker}：${visible}`,
    }];
  });
}

export async function saveConversation(memory: HonchoMemory, scope: MemoryScopeKey, author: string,
  adapter: string, snapshot: NativeChatSnapshot, catalog: Catalog, imported = false, allowed = () => true) {
  const { userId } = scope;
  const store = async (target: MemoryScopeKey, records: MemoryRecord[]) => {
    for (let i = 0; i < records.length; i += 12) {
      if (!allowed()) throw new Error('会话记忆同步已停止');
      await memory.rememberRecords(target, author, records.slice(i, i + 12));
    }
  };
  // 旧导入的全文已经保存在个人索引里，只补项目归纳。
  const originals = imported ? [] : conversationRecords(adapter, snapshot);
  const summaries = projectNotes(adapter, snapshot, catalog);
  const personal = { userId, teamId: personalMemoryWorkspace(userId) };
  await store(personal, originals.slice(-12));
  for (const [project, notes] of summaries) {
    const target = { userId, teamId: project.teamId, projectId: project.id };
    await store(target, [...notes.values()].reverse());
  }
  await store(personal, originals.slice(0, -12));
}

