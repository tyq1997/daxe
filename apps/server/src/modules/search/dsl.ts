/**
 * 搜索 DSL 解析器（TAN-9835 / M1-9）。
 *
 * 语法（Linear 风格）：
 *   state:todo label:bug priority:high 修复 登录
 *   state:todo AND (label:bug OR label:crash) sort:updated
 *   assignee:me project:"API 网关" -label:wontfix
 *
 * 语义：
 * - 裸词/引号短语 → 全文检索项（AND 连接）；
 * - `field:value` → 结构化过滤；未知字段 → 400（可读错误）；
 * - `-field:value` 或 `NOT` → 取反；
 * - `AND` / `OR` / 括号 → 布尔组合；
 * - `sort:field` / `sort:-field` → 排序（可多个，按出现顺序）；
 * - 不支持 `(` 嵌套过深（>8 层）与空括号，返回可读错误。
 */

export interface TextTerm {
  kind: 'text';
  value: string;
}

export type FilterField = 'state' | 'priority' | 'label' | 'assignee' | 'project' | 'identifier';

export interface FilterTerm {
  kind: 'filter';
  field: FilterField;
  value: string;
  negated: boolean;
}

export type Term = TextTerm | FilterTerm;

export type Expr =
  | { type: 'term'; term: Term }
  | { type: 'not'; expr: Expr }
  | { type: 'and'; left: Expr; right: Expr }
  | { type: 'or'; left: Expr; right: Expr };

export interface SortSpec {
  field: 'updated' | 'created' | 'priority' | 'identifier';
  desc: boolean;
}

export interface ParsedQuery {
  expr: Expr | null;
  sorts: SortSpec[];
  /** 原始查询（回显/保存搜索用）。 */
  raw: string;
  /** 提取出的全文词（供高亮）。 */
  textTerms: string[];
}

export class DslError extends Error {
  readonly position: number;

  constructor(message: string, position = 0) {
    super(message);
    this.name = 'DslError';
    this.position = position;
  }
}

const FILTER_FIELDS: FilterField[] = [
  'state',
  'priority',
  'label',
  'assignee',
  'project',
  'identifier',
];
const SORT_FIELDS: SortSpec['field'][] = ['updated', 'created', 'priority', 'identifier'];
const MAX_DEPTH = 8;

type Token =
  | { type: 'word'; value: string; quoted: boolean; position: number }
  | { type: 'colon'; position: number }
  | { type: 'lparen'; position: number }
  | { type: 'rparen'; position: number }
  | { type: 'minus'; position: number }
  | { type: 'and'; position: number }
  | { type: 'or'; position: number }
  | { type: 'not'; position: number }
  | { type: 'eof'; position: number };

export function parseQuery(input: string): ParsedQuery {
  const raw = input;
  const trimmed = input.trim();
  if (!trimmed) {
    return { expr: null, sorts: [], raw, textTerms: [] };
  }

  // sort:field / sort:-field 是语句级修饰符，先摘出来（避免参与布尔表达式）。
  const sorts: SortSpec[] = [];
  let rest = input;
  rest = rest.replace(/(^|\s)sort:(-?[A-Za-z]+)(?=\s|$)/g, (_all, space: string, value: string) => {
    // 约定：时间字段（updated/created）默认倒序；`-` 前缀显式倒序；其它字段默认升序。
    const prefixed = value.startsWith('-');
    const field = (prefixed ? value.slice(1) : value) as SortSpec['field'];
    if (!SORT_FIELDS.includes(field)) {
      throw new DslError(
        `不支持的排序字段：${field}（可用：${SORT_FIELDS.join(' / ')}）`,
        input.indexOf(value),
      );
    }
    const timeField = field === 'updated' || field === 'created';
    const desc = prefixed ? true : timeField;
    sorts.push({ field, desc });
    return space;
  });

  if (!rest.trim()) {
    return { expr: null, sorts, raw, textTerms: [] };
  }

  // 多态 assignee：`assignee:agent:<id>` 的值本身含冒号，先转成引号字符串再分词。
  rest = rest.replace(
    /(^|\s)assignee:(user|agent):([^\s)]+)/gi,
    (_all, space: string, type: string, id: string) => `${space}assignee:"${type}:${id}"`,
  );

  const tokens = tokenize(rest);
  const state = { index: 0, depth: 0, textTerms: [] as string[], sorts };

  const expr = parseOr(tokens, state);
  if (peek(tokens, state).type !== 'eof') {
    const token = peek(tokens, state);
    throw new DslError(`无法解析的符号：${describe(token)}`, token.position);
  }
  return { expr, sorts: state.sorts, raw, textTerms: state.textTerms };
}

function tokenize(input: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;

  while (index < input.length) {
    const char = input[index]!;
    if (/\s/.test(char)) {
      index += 1;
      continue;
    }
    if (char === '(') {
      tokens.push({ type: 'lparen', position: index });
      index += 1;
      continue;
    }
    if (char === ')') {
      tokens.push({ type: 'rparen', position: index });
      index += 1;
      continue;
    }
    if (char === ':') {
      tokens.push({ type: 'colon', position: index });
      index += 1;
      continue;
    }
    if (char === '-') {
      tokens.push({ type: 'minus', position: index });
      index += 1;
      continue;
    }
    if (char === '"') {
      const { value, next } = readQuoted(input, index);
      tokens.push({ type: 'word', value, quoted: true, position: index });
      index = next;
      continue;
    }

    let value = '';
    const start = index;
    while (index < input.length && !/[\s():"]/.test(input[index]!)) {
      value += input[index];
      index += 1;
    }
    const upper = value.toUpperCase();
    if (upper === 'AND') tokens.push({ type: 'and', position: start });
    else if (upper === 'OR') tokens.push({ type: 'or', position: start });
    else if (upper === 'NOT') tokens.push({ type: 'not', position: start });
    else tokens.push({ type: 'word', value, quoted: false, position: start });
  }

  tokens.push({ type: 'eof', position: input.length });
  return tokens;
}

function readQuoted(input: string, start: number): { value: string; next: number } {
  let index = start + 1;
  let value = '';
  while (index < input.length) {
    const char = input[index]!;
    if (char === '\\' && index + 1 < input.length) {
      value += input[index + 1];
      index += 2;
      continue;
    }
    if (char === '"') return { value, next: index + 1 };
    value += char;
    index += 1;
  }
  throw new DslError('引号未闭合', start);
}

function peek(tokens: Token[], state: { index: number }): Token {
  return tokens[state.index] ?? { type: 'eof', position: 0 };
}

function next(tokens: Token[], state: { index: number }): Token {
  const token = peek(tokens, state);
  if (token.type !== 'eof') state.index += 1;
  return token;
}

function parseOr(
  tokens: Token[],
  state: { index: number; textTerms: string[]; sorts: SortSpec[]; depth: number },
): Expr {
  let left = parseAnd(tokens, state);
  while (peek(tokens, state).type === 'or') {
    next(tokens, state);
    const right = parseAnd(tokens, state);
    left = { type: 'or', left, right };
  }
  return left;
}

function parseAnd(
  tokens: Token[],
  state: { index: number; textTerms: string[]; sorts: SortSpec[]; depth: number },
): Expr {
  let left = parseUnary(tokens, state);
  for (;;) {
    const token = peek(tokens, state);
    if (token.type === 'and') {
      next(tokens, state);
      left = { type: 'and', left, right: parseUnary(tokens, state) };
      continue;
    }
    // 隐式 AND：相邻项（如 `state:todo 登录`）
    if (
      token.type === 'word' ||
      token.type === 'minus' ||
      token.type === 'lparen' ||
      token.type === 'not'
    ) {
      left = { type: 'and', left, right: parseUnary(tokens, state) };
      continue;
    }
    return left;
  }
}

function parseUnary(
  tokens: Token[],
  state: { index: number; textTerms: string[]; sorts: SortSpec[]; depth: number },
): Expr {
  const token = peek(tokens, state);
  if (token.type === 'minus' || token.type === 'not') {
    next(tokens, state);
    return { type: 'not', expr: parseUnary(tokens, state) };
  }
  if (token.type === 'lparen') {
    next(tokens, state);
    state.depth += 1;
    if (state.depth > MAX_DEPTH) throw new DslError(`括号嵌套超过 ${MAX_DEPTH} 层`, token.position);
    if (peek(tokens, state).type === 'rparen') throw new DslError('空括号', token.position);
    const expr = parseOr(tokens, state);
    if (peek(tokens, state).type !== 'rparen') {
      throw new DslError('缺少右括号', peek(tokens, state).position);
    }
    next(tokens, state);
    state.depth -= 1;
    return expr;
  }
  return { type: 'term', term: parseTerm(tokens, state) };
}

function parseTerm(
  tokens: Token[],
  state: { index: number; textTerms: string[]; sorts: SortSpec[] },
): Term {
  const token = next(tokens, state);
  if (token.type !== 'word') {
    throw new DslError(`此处应为关键词或 field:value，实际是 ${describe(token)}`, token.position);
  }

  // field:value？
  if (peek(tokens, state).type === 'colon') {
    next(tokens, state);
    const valueToken = next(tokens, state);
    if (valueToken.type !== 'word' || valueToken.value === '') {
      throw new DslError(`字段 ${token.value} 缺少值`, valueToken.position);
    }
    const value = valueToken.value;

    if (!FILTER_FIELDS.includes(token.value as FilterField)) {
      throw new DslError(
        `未知字段：${token.value}（可用：${FILTER_FIELDS.join(' / ')} / sort）`,
        token.position,
      );
    }
    return {
      kind: 'filter',
      field: token.value as FilterField,
      value,
      negated: false,
    };
  }

  if (token.value === 'sort') {
    throw new DslError('sort 需要写成 sort:field 或 sort:-field', token.position);
  }

  state.textTerms.push(token.value);
  return { kind: 'text', value: token.value };
}

function describe(token: Token): string {
  switch (token.type) {
    case 'word':
      return `“${token.value}”`;
    case 'colon':
      return '“:”';
    case 'lparen':
      return '“(”';
    case 'rparen':
      return '“)”';
    case 'minus':
      return '“-”';
    case 'and':
      return 'AND';
    case 'or':
      return 'OR';
    case 'not':
      return 'NOT';
    default:
      return '结尾';
  }
}

/** 把文本词转成 FTS5 查询串（每个词加引号转义，避免语法注入）。 */
/** 按 AST 构造 FTS 候选：正项 AND/OR 分组；否定项不进入候选（交给 SQL WHERE 精确排除）。 */
export function toFtsQueryFromExpr(expr: Expr | null): string {
  const build = (node: Expr | null): string | null => {
    if (!node) return null;
    switch (node.type) {
      case 'term':
        return node.term.kind === 'text' ? quoteFts(node.term.value) : null;
      case 'not':
        // 否定项不加入候选：NOT foo / -foo 由外层 SQL 的 NOT(...) 精确求值。
        return null;
      case 'and': {
        const left = build(node.left);
        const right = build(node.right);
        if (left && right) return `(${left} AND ${right})`;
        return left ?? right;
      }
      case 'or': {
        const left = build(node.left);
        const right = build(node.right);
        // 一侧没有文本约束（如 state:todo）时不能只取另一侧，否则会漏掉另一侧分支。
        if (left && right) return `(${left} OR ${right})`;
        return null;
      }
    }
  };
  return build(expr) ?? '';
}

/** 正项文本词（排除 NOT/- 子树），用于高亮，避免把被排除的词标黄。 */
export function positiveTextTerms(expr: Expr | null): string[] {
  const collect = (node: Expr | null, out: string[]): void => {
    if (!node) return;
    switch (node.type) {
      case 'term':
        if (node.term.kind === 'text') out.push(node.term.value);
        return;
      case 'not':
        return;
      case 'and':
      case 'or':
        collect(node.left, out);
        collect(node.right, out);
        return;
    }
  };
  const terms: string[] = [];
  collect(expr, terms);
  return [...new Set(terms)];
}

function quoteFts(value: string): string {
  return `"${value.replace(/"/g, '""')}"`;
}

export function toFtsQuery(terms: string[]): string {
  const cleaned = terms
    .map((term) => term.replace(/"/g, '""'))
    .filter((term) => term.trim().length > 0);
  if (cleaned.length === 0) return '';
  return cleaned.map((term) => `"${term}"`).join(' AND ');
}
