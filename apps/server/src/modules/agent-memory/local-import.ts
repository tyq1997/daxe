import type { DbHandle } from '../../db/client.ts';
import { appError } from '../../http/errors.ts';
import { redactSecrets } from '../secrets/crypto.ts';
import type { MemoryBackend, MemoryScopeKey } from './backend.ts';
import { discoverLocalMemory, fingerprint, type LocalMemoryKind } from './local-sources.ts';

export const kindLabels = { session: '会话', skill: '技能', plugin: '插件', note: '记忆文档' };
interface Job {
  agentId: string;
  kinds: string;
  state: string;
  total: number;
  processed: number;
  imported: number;
  unchanged: number;
  empty: number;
  failed: number;
  detail: string;
}
interface Stored {
  source_key: string;
  revision: string;
  indexed_revision: string | null;
  uploaded: number;
  content: string;
  title: string;
  platform: string;
  kind: LocalMemoryKind;
}
type ImportIndex = Pick<MemoryBackend, 'indexImport' | 'removeImportRevision'>;

export class LocalMemoryImports {
  private readonly database: () => DbHandle;
  private readonly memory: ImportIndex;
  private readonly discover: typeof discoverLocalMemory;
  private readonly active = new Map<string, Promise<void>>();
  private closing = false;

  constructor(database: () => DbHandle, memory: ImportIndex, discover = discoverLocalMemory) {
    this.database = database;
    this.memory = memory;
    this.discover = discover;
  }
  async close() {
    this.closing = true;
    await Promise.allSettled(this.active.values());
  }
  async preview() {
    const sources = new Map<string, number>();
    for (const item of await this.discover())
      sources.set(item.platform, (sources.get(item.platform) ?? 0) + 1);
    return { sources: [...sources].map(([platform, count]) => ({ platform, count })) };
  }
  status(scopeId: string) {
    const job = this.database()
      .sqlite.prepare(
        'SELECT agent_id AS agentId, kinds, state, total, processed, imported, unchanged, empty, failed, detail FROM agent_memory_local_jobs WHERE scope_id=?',
      )
      .get(scopeId) as Job | undefined;
    if (!job) return null;
    const running = ['scanning', 'reading', 'indexing'].includes(job.state);
    return {
      ...job,
      kinds: JSON.parse(job.kinds) as LocalMemoryKind[],
      state: running && !this.active.has(scopeId) ? 'interrupted' : job.state,
    };
  }
  start(scope: MemoryScopeKey, agentId: string, kinds: LocalMemoryKind[]) {
    const scopeId = scope.teamId,
      db = this.database().sqlite;
    const selected = [...new Set(kinds)].sort();
    if (this.active.has(scopeId)) {
      const job = this.status(scopeId)!;
      if (selected.every((k) => job.kinds.includes(k))) return job;
      throw appError('CONFLICT', '此记忆库正在导入其他类型，请等待本次导入完成');
    }
    db.prepare(
      'INSERT OR REPLACE INTO agent_memory_local_jobs(scope_id,agent_id,kinds,state,updated_at) VALUES(?,?,?, ?,?)',
    ).run(scopeId, agentId, JSON.stringify(selected), 'scanning', new Date().toISOString());
    const task = this.run(scope, selected)
      .catch((cause: unknown) => {
        this.update(
          scopeId,
          'error',
          cause instanceof Error ? redactSecrets(cause.message).slice(0, 350) : '导入失败，请重试',
        );
      })
      .finally(() => this.active.delete(scopeId));
    this.active.set(scopeId, task);
    return this.status(scopeId);
  }
  private update(scope: string, state: string, detail: string) {
    this.database()
      .sqlite.prepare(
        'UPDATE agent_memory_local_jobs SET state=?,detail=?,updated_at=? WHERE scope_id=?',
      )
      .run(state, detail, new Date().toISOString(), scope);
  }
  private async run(scope: MemoryScopeKey, kinds: LocalMemoryKind[]) {
    const id = scope.teamId,
      db = this.database().sqlite;
    const sources = (await this.discover()).filter((item) => kinds.includes(item.kind));
    db.prepare("UPDATE agent_memory_local_jobs SET total=?,state='reading' WHERE scope_id=?").run(
      sources.length,
      id,
    );
    const failures: string[] = [];
    const progress = db.prepare(
      'UPDATE agent_memory_local_jobs SET processed=processed+1,imported=imported+?,unchanged=unchanged+?,empty=empty+?,failed=failed+?,updated_at=? WHERE scope_id=?',
    );
    const get = db.prepare(
      'SELECT revision FROM agent_memory_local_sources WHERE scope_id=? AND source_key=?',
    );
    const save = db.prepare(
      'INSERT INTO agent_memory_local_sources(scope_id,source_key,platform,kind,title,content,revision,updated_at) VALUES(?,?,?,?,?,?,?,?) ' +
        'ON CONFLICT(scope_id,source_key) DO UPDATE SET title=excluded.title,content=excluded.content,revision=excluded.revision,indexed_revision=NULL,uploaded=0,updated_at=excluded.updated_at',
    );
    for (const item of sources) {
      if (this.closing) return;
      const now = new Date().toISOString();
      try {
        const content = redactSecrets((await item.read()).trim());
        const title = redactSecrets(
          (item.kind === 'session'
            ? content
                .replace(/^(?:用户|助手)\s*\n/, '')
                .slice(0, 160)
                .split('\n', 1)[0] || item.title
            : item.title
          ).slice(0, 160),
        );
        const rev = fingerprint(content);
        const old = get.get(id, item.key) as { revision: string } | undefined;
        db.transaction(() => {
          if (content && old?.revision !== rev) {
            if (old)
              db.prepare('INSERT OR IGNORE INTO agent_memory_index_cleanup VALUES(?,?,?)').run(
                id,
                item.key,
                old.revision,
              );
            save.run(id, item.key, item.platform, item.kind, title, content, rev, now);
          }
          progress.run(
            +(!!content && old?.revision !== rev),
            +(!!content && old?.revision === rev),
            +!content,
            0,
            now,
            id,
          );
        })();
      } catch {
        if (failures.length < 3)
          failures.push(
            item.platform + ' · ' + kindLabels[item.kind] + ' · ' + item.title.slice(0, 65),
          );
        progress.run(0, 0, 0, 1, now, id);
      }
    }
    const issue = failures.length ? '读取失败：' + failures.join('；') : '';
    this.update(id, 'indexing', issue);
    const pending = db
      .prepare(
        'SELECT source_key FROM agent_memory_local_sources WHERE scope_id=? AND indexed_revision IS NOT revision',
      )
      .all(id) as { source_key: string }[];
    for (const { source_key } of pending) {
      if (this.closing) return;
      const row = db
        .prepare('SELECT * FROM agent_memory_local_sources WHERE scope_id=? AND source_key=?')
        .get(id, source_key) as Stored;
      const chunks = row.content.match(/[\s\S]{1,1800}/gu) ?? [];
      const heading = row.platform + ' · ' + kindLabels[row.kind] + ' · ' + row.title;
      for (let offset = row.uploaded; offset < chunks.length; offset += 16) {
        if (this.closing) return;
        const batch = chunks.slice(offset, offset + 16).map((text) => heading + '\n' + text);
        await this.memory.indexImport(scope, source_key, row.revision, offset, batch, heading);
        db.prepare(
          'UPDATE agent_memory_local_sources SET uploaded=? WHERE scope_id=? AND source_key=?',
        ).run(offset + batch.length, id, source_key);
      }
      const obsolete = db
        .prepare(
          'SELECT revision FROM agent_memory_index_cleanup WHERE scope_id=? AND source_key=?',
        )
        .all(id, source_key) as { revision: string }[];
      for (const { revision } of obsolete) {
        if (revision !== row.revision)
          await this.memory.removeImportRevision(id, source_key, revision);
        db.prepare(
          'DELETE FROM agent_memory_index_cleanup WHERE scope_id=? AND source_key=? AND revision=?',
        ).run(id, source_key, revision);
      }
      db.prepare(
        'UPDATE agent_memory_local_sources SET indexed_revision=revision WHERE scope_id=? AND source_key=?',
      ).run(id, source_key);
    }
    this.update(id, failures.length ? 'partial' : 'done', issue);
  }
  list(scope: string, page: number, search = '', platform = '') {
    const db = this.database().sqlite;
    const where =
      " FROM agent_memory_local_sources WHERE scope_id=? AND (? = '' OR lower(platform)=lower(?)) AND (? = '' OR instr(lower(title||platform||content),lower(?))>0)";
    const params = [scope, platform, platform, search, search];
    const total = (db.prepare('SELECT count(*) AS n' + where).get(...params) as { n: number }).n;
    const items = db
      .prepare(
        "SELECT 'local-'||source_key AS id,platform,kind,title,updated_at AS createdAt" +
          where +
          ' ORDER BY updated_at DESC,source_key LIMIT 20 OFFSET ?',
      )
      .all(...params, (page - 1) * 20);
    const indexed = (
      db
        .prepare(
          'SELECT count(*) AS n FROM agent_memory_local_sources WHERE scope_id=? AND indexed_revision=revision',
        )
        .get(scope) as { n: number }
    ).n;
    return { items, total, indexed, hasMore: page * 20 < total, job: this.status(scope) };
  }
  entry(scope: string, key: string) {
    const row = this.database()
      .sqlite.prepare(
        "SELECT 'local-'||source_key AS id,platform,kind,title,content,updated_at AS createdAt FROM agent_memory_local_sources WHERE scope_id=? AND source_key=?",
      )
      .get(scope, key) as { id: string; title: string; content: string; createdAt: string } | undefined;
    if (!row) throw appError('NOT_FOUND', '记忆条目不存在');
    return row;
  }
}
