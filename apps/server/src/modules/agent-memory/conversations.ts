import type { NativeChatSnapshot } from '@daex/adapters';
import { runInBatches } from '../../lib/background-queue.ts';
import { cleanConversationText, projectNotes, type Catalog } from './conversation-projects.ts';
import type { MemoryBackend } from './backend.ts';
import { personalMemoryWorkspace, type MemoryRecord, type MemoryScopeKey } from './backend.ts';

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

export async function saveConversation(memory: MemoryBackend, scope: MemoryScopeKey, author: string,
  adapter: string, snapshot: NativeChatSnapshot, catalog: Catalog, imported = false, allowed = () => true) {
  const { userId } = scope;
  const store = async (target: MemoryScopeKey, records: MemoryRecord[]) => {
    // TAN-11223：每批 12 条回写，批次之间让出事件循环，长时间历史同步不再连续占用主线程。
    await runInBatches(records, 12, async (batch) => {
      if (!allowed()) throw new Error('会话记忆同步已停止');
      await memory.rememberRecords(target, author, batch);
    });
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
