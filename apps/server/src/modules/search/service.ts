import { parseQuery, positiveTextTerms, toFtsQueryFromExpr, DslError, type Expr } from './dsl.ts';
import type { DbHandle } from '../../db/client.ts';

export interface SearchHit {
  issueId: string;
  identifier: string;
  title: string;
  state: string;
  priority: string;
  updatedAt: string;
  /** 命中片段（标题/描述/评论），含 <mark> 高亮。 */
  snippet: string;
  /** 命中来源：title / description / comment。 */
  source: 'title' | 'description' | 'comment';
  /** 所属分组：state 值。 */
  group: string;
  score: number;
}

export interface SearchResult {
  hits: SearchHit[];
  total: number;
  tookMs: number;
  groups: Array<{ key: string; count: number }>;
}

export interface SearchOptions {
  limit?: number;
  /** 允许测试固定时钟。 */
  now?: () => number;
}

interface Row {
  id: string;
  identifier: string;
  title: string;
  description: string | null;
  state: string;
  priority: string;
  updated_at: string;
  group_concat_body: string | null;
  score: number;
}

const MAX_LIMIT = 100;

/** 把布尔表达式编译成 SQL 片段（全部用位置参数 ?，禁止拼接用户输入）。 */
function compile(expr: Expr | null, params: unknown[]): string {
  if (!expr) return '1=1';
  switch (expr.type) {
    case 'term': {
      const term = expr.term;
      if (term.kind === 'text') {
        // 标题/描述/评论任一命中；同一个值重复三次，需要 push 三次占位符。
        params.push(term.value, term.value, term.value);
        return `(i.title LIKE '%' || ? || '%' COLLATE NOCASE
          OR coalesce(i.description, '') LIKE '%' || ? || '%' COLLATE NOCASE
          OR EXISTS (SELECT 1 FROM comments c WHERE c.issue_id = i.id AND c.body LIKE '%' || ? || '%' COLLATE NOCASE))`;
      }
      switch (term.field) {
        case 'assignee':
          if (term.value === 'unassigned' || term.value === 'me') break;
          params.push(term.value);
          break;
        default:
          params.push(term.value);
          break;
      }
      switch (term.field) {
        case 'state':
          return 'i.state = ?';
        case 'priority':
          return 'i.priority = ?';
        case 'identifier':
          return 'i.identifier = ?';
        case 'assignee': {
          // 多态快捷值：assignee:unassigned / assignee:me（本机默认用户）。
          if (term.value === 'unassigned')
            return '(i.assignee_type IS NULL AND i.assignee_id IS NULL)';
          if (term.value === 'me')
            return "(i.assignee_type = 'user' AND i.assignee_id = 'local-user')";
          return "(i.assignee_type || ':' || coalesce(i.assignee_id, '')) = ?";
        }
        case 'label':
          return `EXISTS (SELECT 1 FROM issue_labels il JOIN labels l ON l.id = il.label_id
                   WHERE il.issue_id = i.id AND l.name = ?)`;
        default:
          return 'EXISTS (SELECT 1 FROM projects p WHERE p.id = i.project_id AND p.name = ?)';
      }
    }
    case 'not':
      return `NOT (${compile(expr.expr, params)})`;
    case 'and':
      return `(${compile(expr.left, params)} AND ${compile(expr.right, params)})`;
    case 'or':
      return `(${compile(expr.left, params)} OR ${compile(expr.right, params)})`;
  }
}

const SORT_COLUMN: Record<string, string> = {
  updated: 'i.updated_at',
  created: 'i.created_at',
  priority:
    "case i.priority when 'urgent' then 0 when 'high' then 1 when 'medium' then 2 when 'low' then 3 else 4 end",
  identifier: 'i.identifier',
};

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/** 高亮命中词（先转义再包 <mark>，避免 XSS）。 */
export function highlight(text: string, terms: string[]): string {
  let html = escapeHtml(text);
  for (const term of terms) {
    if (!term.trim()) continue;
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    html = html.replace(new RegExp(escaped, 'gi'), (match) => `<mark>${match}</mark>`);
  }
  return html;
}

function snippetOf(
  title: string,
  description: string,
  comments: string[],
  terms: string[],
): {
  html: string;
  source: SearchHit['source'];
} {
  const lowered = terms.map((term) => term.toLowerCase());
  const hitIn = (text: string): boolean =>
    lowered.some((term) => text.toLowerCase().includes(term));

  if (hitIn(title)) return { html: highlight(title, terms), source: 'title' };
  if (hitIn(description) && description) {
    return { html: highlight(clipAround(description, lowered), terms), source: 'description' };
  }
  const comment = comments.find((body) => hitIn(body));
  if (comment) return { html: highlight(clipAround(comment, lowered), terms), source: 'comment' };
  return { html: highlight(title, terms), source: 'title' };
}

function clipAround(text: string, terms: string[], radius = 60): string {
  const lower = text.toLowerCase();
  const index = terms.reduce((best, term) => {
    const found = lower.indexOf(term);
    if (found < 0) return best;
    return best < 0 || found < best ? found : best;
  }, -1);
  if (index < 0) return text.slice(0, radius * 2);
  const start = Math.max(0, index - radius);
  const end = Math.min(text.length, index + radius);
  return `${start > 0 ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}`;
}

/** 搜索：FTS5 取候选 + SQL 过滤 + 分组/排序，返回高亮片段。 */
export function searchIssues(
  handle: DbHandle,
  query: string,
  options: SearchOptions = {},
): SearchResult {
  const started = options.now?.() ?? performance.now();
  const parsed = parseQuery(query);
  const limit = Math.min(MAX_LIMIT, Math.max(1, options.limit ?? 30));

  const whereParams: unknown[] = [];
  const where = compile(parsed.expr, whereParams);

  // 候选按布尔表达式构造：foo OR bar → 两个词都可命中；NOT/-foo 不进候选（SQL 精确排除）。
  const fts = toFtsQueryFromExpr(parsed.expr);
  const terms = positiveTextTerms(parsed.expr);
  const orderBy = parsed.sorts.length
    ? parsed.sorts
        .map((sort) => `${SORT_COLUMN[sort.field] ?? 'i.updated_at'} ${sort.desc ? 'DESC' : 'ASC'}`)
        .join(', ')
    : 'i.updated_at DESC';

  const selectSql = (join: string): string => `
    SELECT i.rowid AS rowid, i.id, i.identifier, i.title, i.description, i.state, i.priority, i.updated_at,
           (SELECT group_concat(c.body, char(31)) FROM comments c WHERE c.issue_id = i.id) AS group_concat_body
    FROM issues i
    ${join}
    WHERE (${where}) AND i.archived_at IS NULL
    ORDER BY ${orderBy}
    LIMIT ?`;

  const runQuery = (join: string, ftsParams: unknown[]): Row[] =>
    handle.sqlite.prepare(selectSql(join)).all(...ftsParams, ...whereParams, limit) as Row[];

  // contentless FTS 不存列值：comment_fts.rowid 对应 comments.rowid，需回表拿 issue。
  const ftsJoin = `JOIN (
      SELECT rowid AS issue_rowid FROM issue_fts WHERE issue_fts MATCH ?
      UNION
      SELECT i2.rowid AS issue_rowid FROM comment_fts cf
        JOIN comments c2 ON c2.rowid = cf.rowid
        JOIN issues i2 ON i2.id = c2.issue_id
       WHERE comment_fts MATCH ?
    ) f ON f.issue_rowid = i.rowid`;

  let rows = fts ? runQuery(ftsJoin, [fts, fts]) : runQuery('', []);
  // 兜底：unicode61 对中文/短词分词有限，候选为空而 WHERE 仍可能命中时退回 LIKE 扫描。
  // 只在「有 FTS 约束但零候选」时发生，避免每条查询都全表扫。
  if (fts && rows.length === 0) rows = runQuery('', []);

  const hits: SearchHit[] = rows.map((row) => {
    const comments = row.group_concat_body
      ? row.group_concat_body.split(String.fromCharCode(31))
      : [];
    const snippet = snippetOf(row.title, row.description ?? '', comments, terms);
    return {
      issueId: row.id,
      identifier: row.identifier,
      title: row.title,
      state: row.state,
      priority: row.priority,
      updatedAt: row.updated_at,
      snippet: snippet.html,
      source: snippet.source,
      group: row.state,
      score: 0,
    };
  });

  const counts = new Map<string, number>();
  for (const hit of hits) counts.set(hit.group, (counts.get(hit.group) ?? 0) + 1);
  const groups = [...counts.entries()].map(([key, count]) => ({ key, count }));

  return {
    hits,
    total: hits.length,
    tookMs: Math.round(((options.now?.() ?? performance.now()) - started) * 100) / 100,
    groups,
  };
}

export { DslError };
