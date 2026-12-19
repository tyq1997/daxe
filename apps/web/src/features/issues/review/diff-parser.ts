/**
 * TAN-11196：Git Unified Diff 解析、Split 双栏对齐、上下文折叠与上下文提取纯函数。
 *
 * 无 DOM/React 依赖，供 IssueCodeReview 与 TAN-11197 工作台右栏共用，也可直接用 node:test 单测。
 */

import type { DiffFileStatus } from './types.ts';

export type DiffLineKind = 'ctx' | 'add' | 'del';

export interface ParsedDiffLine {
  kind: DiffLineKind;
  oldLine: number | null;
  newLine: number | null;
  text: string;
}

export interface ParsedDiffHunk {
  header: string;
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: ParsedDiffLine[];
}

export interface ParsedDiffFile {
  path: string;
  oldPath?: string;
  status: DiffFileStatus;
  binary: boolean;
  hunks: ParsedDiffHunk[];
  totalLines: number;
}

export interface SplitDiffRow {
  left: ParsedDiffLine | null;
  right: ParsedDiffLine | null;
}

export type HunkRenderBlock =
  | { kind: 'lines'; id: string; lines: ParsedDiffLine[] }
  | { kind: 'collapsed'; id: string; lines: ParsedDiffLine[] };

/** 单文件 Diff 超过该行数时默认折叠，点击按需展开，防止长文件卡顿。 */
export const LARGE_FILE_DIFF_LINE_THRESHOLD = 400;

/** 连续未变更上下文行达到该阈值时折叠中间行，首尾各保留 CONTEXT_EDGE_KEEP 行。 */
export const CONTEXT_FOLD_THRESHOLD = 12;
export const CONTEXT_EDGE_KEEP = 3;

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

export function canonicalDiffPath(value: string): string {
  return value.trim().replaceAll('\\', '/').replace(/^\.\//, '');
}

function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\(["\\])/g, '$1');
  }
  return trimmed;
}

function parseDiffGitPaths(line: string): { oldPath: string; newPath: string } {
  const rest = line.slice('diff --git '.length);
  const quoted = /^"a\/((?:\\.|[^"])+)"\s+"b\/((?:\\.|[^"])+)"$/.exec(rest);
  if (quoted && quoted[1] !== undefined && quoted[2] !== undefined) {
    return {
      oldPath: unquoteGitPath(`"${quoted[1]}"`),
      newPath: unquoteGitPath(`"${quoted[2]}"`),
    };
  }
  const simple = /^a\/(.+?)\s+b\/(.+)$/.exec(rest);
  if (simple && simple[1] !== undefined && simple[2] !== undefined) {
    return { oldPath: simple[1], newPath: simple[2] };
  }
  return { oldPath: rest, newPath: rest };
}

/**
 * 解析完整或多文件 `git diff` 文本为结构化文件/Hunk/行模型。
 */
export function parseGitDiff(rawDiff: string): ParsedDiffFile[] {
  if (!rawDiff || !rawDiff.trim()) return [];

  const files: ParsedDiffFile[] = [];
  let currentFile: ParsedDiffFile | null = null;
  let currentHunk: ParsedDiffHunk | null = null;
  let oldLine = 0;
  let newLine = 0;

  const pushCurrent = (): void => {
    if (!currentFile) return;
    currentFile.totalLines = currentFile.hunks.reduce((sum, h) => sum + h.lines.length, 0);
    files.push(currentFile);
  };

  for (const line of rawDiff.split(/\r?\n/)) {
    if (line.startsWith('diff --git ')) {
      pushCurrent();
      const { oldPath, newPath } = parseDiffGitPaths(line);
      currentFile = {
        path: canonicalDiffPath(newPath),
        ...(canonicalDiffPath(oldPath) !== canonicalDiffPath(newPath)
          ? { oldPath: canonicalDiffPath(oldPath) }
          : {}),
        status: 'M',
        binary: false,
        hunks: [],
        totalLines: 0,
      };
      currentHunk = null;
      continue;
    }

    if (!currentFile) {
      // 兼容单文件仅包含 @@ hunk 的简化输入
      if (HUNK_HEADER_RE.test(line)) {
        currentFile = {
          path: 'unknown',
          status: 'M',
          binary: false,
          hunks: [],
          totalLines: 0,
        };
      } else {
        continue;
      }
    }

    if (!currentHunk) {
      if (line.startsWith('new file mode')) {
        currentFile.status = 'A';
        continue;
      }
      if (line.startsWith('deleted file mode')) {
        currentFile.status = 'D';
        continue;
      }
      if (line.startsWith('rename from ')) {
        currentFile.oldPath = canonicalDiffPath(unquoteGitPath(line.slice('rename from '.length)));
        currentFile.status = 'R';
        continue;
      }
      if (line.startsWith('rename to ')) {
        currentFile.path = canonicalDiffPath(unquoteGitPath(line.slice('rename to '.length)));
        currentFile.status = 'R';
        continue;
      }
      if (line.startsWith('copy from ')) {
        currentFile.oldPath = canonicalDiffPath(unquoteGitPath(line.slice('copy from '.length)));
        currentFile.status = 'C';
        continue;
      }
      if (line.startsWith('copy to ')) {
        currentFile.path = canonicalDiffPath(unquoteGitPath(line.slice('copy to '.length)));
        currentFile.status = 'C';
        continue;
      }
      if (line.startsWith('Binary files ') || line.startsWith('GIT binary patch')) {
        currentFile.binary = true;
        continue;
      }
      if (line.startsWith('--- ') || line.startsWith('+++ ') || line.startsWith('index ') || line.startsWith('similarity index ')) {
        continue;
      }
    }

    const hunkMatch = HUNK_HEADER_RE.exec(line);
    if (hunkMatch) {
      const oStart = Number(hunkMatch[1]);
      const oCount = hunkMatch[2] !== undefined ? Number(hunkMatch[2]) : 1;
      const nStart = Number(hunkMatch[3]);
      const nCount = hunkMatch[4] !== undefined ? Number(hunkMatch[4]) : 1;
      oldLine = oStart;
      newLine = nStart;
      currentHunk = {
        header: line,
        oldStart: oStart,
        oldCount: oCount,
        newStart: nStart,
        newCount: nCount,
        lines: [],
      };
      currentFile.hunks.push(currentHunk);
      continue;
    }

    if (!currentHunk) continue;
    if (line.startsWith('\\ No newline at end of file')) continue;

    if (line.startsWith('+')) {
      currentHunk.lines.push({
        kind: 'add',
        oldLine: null,
        newLine,
        text: line.slice(1),
      });
      newLine += 1;
    } else if (line.startsWith('-')) {
      currentHunk.lines.push({
        kind: 'del',
        oldLine,
        newLine: null,
        text: line.slice(1),
      });
      oldLine += 1;
    } else if (line.startsWith(' ') || line === '') {
      // git diff 末尾可能会有一个空行（split 产生），只在非尾空行或显式空格行计数
      if (line === '') continue;
      currentHunk.lines.push({
        kind: 'ctx',
        oldLine,
        newLine,
        text: line.slice(1),
      });
      oldLine += 1;
      newLine += 1;
    }
  }

  pushCurrent();
  return files;
}

/**
 * 将一个 Hunk 的行对齐为 Split 双栏行：
 * - 上下文行同时占左右两栏；
 * - 连续的删除/新增块按行配对并列展示，短侧补 null。
 */
export function buildSplitRows(lines: readonly ParsedDiffLine[]): SplitDiffRow[] {
  const rows: SplitDiffRow[] = [];
  let idx = 0;

  while (idx < lines.length) {
    const line = lines[idx];
    if (!line) break;

    if (line.kind === 'ctx') {
      rows.push({ left: line, right: line });
      idx += 1;
      continue;
    }

    const dels: ParsedDiffLine[] = [];
    const adds: ParsedDiffLine[] = [];
    while (idx < lines.length && lines[idx]?.kind === 'del') {
      dels.push(lines[idx]!);
      idx += 1;
    }
    while (idx < lines.length && lines[idx]?.kind === 'add') {
      adds.push(lines[idx]!);
      idx += 1;
    }
    const pairLen = Math.max(dels.length, adds.length);
    for (let j = 0; j < pairLen; j += 1) {
      rows.push({
        left: dels[j] ?? null,
        right: adds[j] ?? null,
      });
    }
  }

  return rows;
}

/**
 * 将 Hunk 内较长的连续上下文行折叠为可展开分段。
 */
export function buildHunkBlocks(
  hunkIndex: number,
  lines: readonly ParsedDiffLine[],
  collapseContext = true,
): HunkRenderBlock[] {
  if (!collapseContext || lines.length < CONTEXT_FOLD_THRESHOLD) {
    return [{ kind: 'lines', id: `h-${hunkIndex}-all`, lines: [...lines] }];
  }

  const blocks: HunkRenderBlock[] = [];
  let buf: ParsedDiffLine[] = [];
  let ctxRun: ParsedDiffLine[] = [];
  let blockSeq = 0;

  const flushBuf = (): void => {
    if (buf.length === 0) return;
    blocks.push({ kind: 'lines', id: `h-${hunkIndex}-b-${blockSeq++}`, lines: buf });
    buf = [];
  };

  const flushCtxRun = (isAtEnd: boolean): void => {
    if (ctxRun.length === 0) return;
    const isAtStart = blocks.length === 0 && buf.length === 0;
    const minToCollapse = isAtStart || isAtEnd
      ? CONTEXT_EDGE_KEEP + 5
      : CONTEXT_FOLD_THRESHOLD;

    if (ctxRun.length < minToCollapse) {
      buf.push(...ctxRun);
      ctxRun = [];
      return;
    }

    const headKeep = isAtStart ? 0 : CONTEXT_EDGE_KEEP;
    const tailKeep = isAtEnd ? 0 : CONTEXT_EDGE_KEEP;
    const head = ctxRun.slice(0, headKeep);
    const middle = ctxRun.slice(headKeep, ctxRun.length - tailKeep);
    const tail = ctxRun.slice(ctxRun.length - tailKeep);

    if (head.length > 0) buf.push(...head);
    flushBuf();
    if (middle.length > 0) {
      blocks.push({ kind: 'collapsed', id: `h-${hunkIndex}-c-${blockSeq++}`, lines: middle });
    }
    if (tail.length > 0) buf.push(...tail);
    ctxRun = [];
  };

  for (const line of lines) {
    if (line.kind === 'ctx') {
      ctxRun.push(line);
    } else {
      flushCtxRun(false);
      buf.push(line);
    }
  }
  flushCtxRun(true);
  flushBuf();

  return blocks;
}

/**
 * 提取目标代码行周围上下文，供行内评论编辑器预览与回传给后端。
 */
export function extractDiffContext(
  file: ParsedDiffFile | undefined,
  lineNumber: number,
  side: 'new' | 'old',
  radius = 3,
): Array<{ number: number; text: string; highlight: boolean }> {
  if (!file) return [];
  const entries: Array<{ number: number; text: string }> = [];
  const seen = new Set<number>();

  for (const hunk of file.hunks) {
    for (const line of hunk.lines) {
      const ln = side === 'old' ? line.oldLine : line.newLine;
      if (ln !== null && !seen.has(ln)) {
        seen.add(ln);
        entries.push({ number: ln, text: line.text });
      }
    }
  }
  entries.sort((a, b) => a.number - b.number);
  const idx = entries.findIndex((entry) => entry.number === lineNumber);
  if (idx === -1) return [];
  const start = Math.max(0, idx - radius);
  const end = Math.min(entries.length, idx + radius + 1);
  return entries.slice(start, end).map((entry) => ({
    number: entry.number,
    text: entry.text,
    highlight: entry.number === lineNumber,
  }));
}
