import { useEffect, useState } from 'react';
import type { ApiClient } from '../../lib/api.ts';
import { agentTeamHeaders } from '../agents/team-auth.ts';

const labels = { session: '会话', skill: '技能', plugin: '插件', note: '记忆文档' };
const states: Record<string, string> = {
  scanning: '正在扫描本机资料',
  reading: '正在导入',
  indexing: '正在同步到 Daxe Memory',
  done: '导入完成',
  partial: '部分资料读取失败',
  error: '导入尚未完成',
  interrupted: '上次导入已中断',
};
interface Row {
  id: string;
  title: string;
  platform: string;
  kind: keyof typeof labels;
  createdAt: string;
}
interface Result {
  items: Row[];
  total: number;
  indexed: number;
  hasMore: boolean;
  job: {
    state: string;
    agentId: string;
    kinds: string[];
    processed: number;
    total: number;
    failed: number;
    empty: number;
    detail: string;
  } | null;
}
export function ImportedMemories({
  api,
  teamId,
  agentId,
  query,
  onOpen,
}: {
  api: ApiClient;
  teamId?: string;
  agentId?: string;
  query: string;
  onOpen: (row: Row) => void;
}) {
  const [data, setData] = useState<Result>();
  const [page, setPage] = useState(1);
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState('');
  const [retrying, setRetrying] = useState(false);
  const destination = teamId ? 'team' : 'personal';
  useEffect(() => {
    const ctrl = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function load() {
      try {
        const next = await api.get<Result>('/api/agent-memory/library/local-entries', {
          query: { destination, teamId, page, query: query || undefined, agentId: agentId || undefined },
          headers: agentTeamHeaders(teamId),
          signal: ctrl.signal,
        });
        if (ctrl.signal.aborted) return;
        setData(next);
        setError('');
        if (next.job && ['scanning', 'reading', 'indexing'].includes(next.job.state))
          timer = setTimeout(() => void load(), 1800);
      } catch (cause) {
        if (!ctrl.signal.aborted)
          setError(cause instanceof Error ? cause.message : '无法读取智能体资料');
      }
    }
    void load();
    return () => {
      ctrl.abort();
      clearTimeout(timer);
    };
  }, [api, teamId, agentId, destination, query, page, revision]);
  const job = data?.job;
  async function retry() {
    if (!job || retrying) return;
    setRetrying(true);
    try {
      await api.post(
        '/api/agent-memory/library/local-import',
        { destination, teamId, agentId: job.agentId, kinds: job.kinds },
        { headers: agentTeamHeaders(teamId) },
      );
      setRevision((n) => n + 1);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '重试失败');
    } finally {
      setRetrying(false);
    }
  }
  if (!job && !data?.total && !error) return null;
  return (
    <section className="lw-card memory-library__index" aria-label="智能体导入的记忆">
      <h2>智能体导入的记忆{data ? ' · ' + data.total : ''}</h2>
      {job && (
        <p role="status">
          {states[job.state]} · 已检查 {job.processed}/{job.total} 项 · 已同步到 Daxe Memory{' '}
          {data?.indexed} 项{job.empty > 0 && ' · 空记录 ' + job.empty + ' 项'}
          {job.failed > 0 && ' · 读取失败 ' + job.failed + ' 项'}
        </p>
      )}
      {job?.detail && <p className="lw-error">{job.detail}</p>}
      {error && (
        <p role="alert" className="lw-error">
          {error}
        </p>
      )}
      {job && ['error', 'partial', 'interrupted'].includes(job.state) && (
        <button
          type="button"
          className="lw-secondary"
          disabled={retrying}
          onClick={() => void retry()}
        >
          重试导入
        </button>
      )}
      <ul>
        {data?.items.map((item) => (
          <li key={item.id}>
            <button type="button" className="memory-library__row" onClick={() => onOpen(item)}>
              <span>
                {item.platform} · {labels[item.kind]} · {item.title}
              </span>
            </button>
          </li>
        ))}
      </ul>
      {data && (page > 1 || data.hasMore) && (
        <nav className="memory-library__paging" aria-label="导入记忆分页">
          <button
            className="lw-secondary"
            disabled={page === 1}
            onClick={() => setPage((n) => n - 1)}
          >
            上一页
          </button>
          <button
            className="lw-secondary"
            disabled={!data.hasMore}
            onClick={() => setPage((n) => n + 1)}
          >
            下一页
          </button>
        </nav>
      )}
    </section>
  );
}
