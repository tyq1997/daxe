import { createHash } from 'node:crypto';
import type { NativeChatSnapshot } from '@daex/adapters';
import type { DbHandle } from '../../db/client.ts';
import { redactSecrets } from '../secrets/crypto.ts';
import { personalMemoryWorkspace, type MemoryRecord, type MemoryScopeKey } from './backend.ts';

export type Project = { id: string; name: string; teamId: string };
export type Catalog = { projects: Project[]; issues: Map<string, string>; bound?: string | null };
export const fingerprint = (input: unknown) => createHash('sha256').update(JSON.stringify(input)).digest('hex');

export function projectCatalog(db: DbHandle, scope: MemoryScopeKey): Catalog {
  const team = scope.teamId === personalMemoryWorkspace(scope.userId) ? null : scope.teamId;
  const projects = db.sqlite.prepare(`SELECT p.id,p.name,m.team_id AS teamId FROM projects p
    JOIN memberships m ON (m.team_id=p.team_id OR EXISTS
      (SELECT 1 FROM project_teams pt WHERE pt.project_id=p.id AND pt.team_id=m.team_id))
    WHERE p.archived_at IS NULL AND m.user_id=? AND (? IS NULL OR m.team_id=?) ORDER BY p.id,m.team_id`)
    .all(scope.userId, team, team) as Project[];
  const rows = db.sqlite.prepare(`SELECT i.identifier,i.project_id AS projectId FROM issues i
    JOIN memberships m ON m.team_id=i.team_id WHERE m.user_id=? AND (? IS NULL OR i.team_id=?)
    AND i.project_id IS NOT NULL AND i.archived_at IS NULL ORDER BY i.identifier`)
    .all(scope.userId, team, team) as { identifier: string; projectId: string }[];
  const issues = new Map<string, string>();
  for (const row of rows) {
    const key = row.identifier.toUpperCase();
    issues.set(key, issues.has(key) && issues.get(key) !== row.projectId ? '' : row.projectId);
  }
  return { projects, issues, bound: scope.projectId };
}

function match(text: string, catalog: Catalog): Project | null | undefined {
  const ids = [...text.matchAll(/\b[A-Z][A-Z0-9_]*-\d+\b/gi)]
    .map(m => catalog.issues.get(m[0].toUpperCase())).filter(id => id !== undefined);
  const lower = text.toLowerCase();
  const names = catalog.projects.filter(({ name }) => {
    const key = name.trim().toLowerCase();
    if (key.length < 2) return false;
    let pos = lower.indexOf(key);
    while (pos >= 0) {
      if (!/[a-z0-9_]/.test(lower[pos - 1] ?? '') && !/[a-z0-9_]/.test(lower[pos + key.length] ?? '')) return true;
      pos = lower.indexOf(key, pos + 1);
    }
    return false;
  });
  // 同一名称是另一个项目名的前缀时，优先选完整名称。
  const exact = names.filter(p => !names.some(q => q.name.length > p.name.length && q.name.toLowerCase().includes(p.name.toLowerCase())));
  if (!ids.length && !exact.length) return;
  if (ids.includes('') || new Set(ids).size > 1) return null;
  const candidates = ids.length ? catalog.projects.filter(p => p.id === ids[0]) : exact;
  if (ids.length && exact.length && !exact.some(p => p.id === ids[0])) return null;
  return candidates.length === 1 ? candidates[0] : null;
}

export function identifyProject(catalog: Catalog, text: string, title = '', cwd = '') {
  if (catalog.bound) return catalog.projects.find(p => p.id === catalog.bound);
  const direct = match(text, catalog);
  if (direct !== undefined) return direct ?? undefined;
  const named = match(title, catalog);
  if (named !== undefined) return named ?? undefined;
  return match(cwd.split(/[\\/]/).at(-1) ?? '', catalog) ?? undefined;
}

export function cleanConversationText(text: string) {
  return redactSecrets(text
    .replace(/<(system-reminder|project-memory|teammate-message|environment_context|permissions instructions)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    .replace(/\[Daxe 附件 ([a-f0-9-]{36})\][\s\S]*?\[\/Daxe 附件 \1\]/g, '[附件]')
    .replace(/^Time sampled while preparing turn .*$/gm, '')
    .replace(/(?:^|\n)# Files mentioned by the user:[\s\S]*?## My request:\s*/g, '\n')
    .replace(/(?:^|\n)\s*(?:[A-Z0-9_]*(?:API_KEY|PASSWORD|SECRET|TOKEN)|密码|密钥)\s*[:：=].*/gim, '\n[已隐藏凭据]')
    .replace(/https?:\/\/[^\s/]+:[^\s/]+@/gi, 'https://***@').trim());
}

function extract(text: string, user: boolean) {
  const rows = text.replace(/```[\s\S]*?(?:```|$)/g, '').split(/[\n。！？]+/u)
    .map(s => s.replace(/[*#`|]/g, '').replace(/\s+/g, ' ').trim())
    .filter(s => s.length >= 6 && !/^(?:我会|我将|接下来我|我先|正在检查|请稍|好的$|<|\{|\[已隐藏|https?:)/.test(s));
  const facts = new Map<string, string>();
  for (const sentence of rows) {
    const kind = user ? /不要|不允许|必须|只允许|先别|默认|仅限/.test(sentence) ? '约束' : '需求'
      : /阻塞|仍需|未完成|待处理|尚未|失败|还需|下一步/.test(sentence) ? '待跟进'
      : /测试通过|验证通过|已验证|已实测|通过了|已通过|验收通过/.test(sentence) ? '验证'
      : /已修复|已完成|已更新|已改|已合并|已推送|已实现|已添加|已接入|已恢复|已保存|已切换|已热更新|已部署|已解决|已将|已把|已取消|已移除/.test(sentence) ? '进展'
      : /根因|原因是|导致|采用|改为|改成|方案是|决定|设计为|修复了|修复方式/.test(sentence) ? '实现与决策' : '';
    if (!kind || facts.has(kind)) continue;
    facts.set(kind, sentence.length > 165 ? sentence.slice(0, 164) + '…' : sentence);
  }
  return [...facts].map(([kind, line]) => kind + '：' + line);
}

// 按消息归纳，键不依赖读取页码或会话标题。已导入的对话与原生历史可以互相去重。
export function projectNotes(adapter: string, snapshot: NativeChatSnapshot, catalog: Catalog) {
  const notes = new Map<Project, Map<string, MemoryRecord>>();
  const { session } = snapshot;
  let current: Project | undefined;
  for (const message of snapshot.messages) {
    if (message.status !== 'done') continue;
    const text = cleanConversationText(message.content);
    const user = message.role === 'user';
    const direct = match(text, catalog);
    if (user) current = identifyProject(catalog, text, session.title, session.cwd);
    const project = catalog.bound ? identifyProject(catalog, '') : user ? current :
      direct === null || (current && direct && current.id !== direct.id) ? undefined : direct ?? current;
    if (!project || !text) continue;
    const facts = extract(text, user);
    if (!facts.length) continue;
    const key = 'project-chat:' + fingerprint([project.id, facts]);
    const origin = [adapter, session.id, message.createdAt].filter(Boolean).join(' · ');
    const record = { key, title: '会话归纳 · ' + facts[0]!.slice(0, 60),
      content: facts.join('\n') + '\n来源：' + origin };
    if (!notes.has(project)) notes.set(project, new Map());
    notes.get(project)!.set(key, record);
  }
  return notes;
}

export function importedSnapshot(id: string, title: string, content: string): NativeChatSnapshot {
  return { session: { id, title, cwd: '', updatedAt: '' }, busy: false,
    messages: content.split(/\n\n(?=(?:用户|助手)\r?\n)/).flatMap((row, i) => {
      const parsed = /^(用户|助手)\r?\n([\s\S]*)$/.exec(row);
      return parsed ? [{ id: String(i), role: parsed[1] === '用户' ? 'user' : 'assistant',
        status: 'done', content: parsed[2]!, createdAt: '' }] : [];
    }) };
}
