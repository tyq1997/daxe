import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildHunkBlocks,
  buildSplitRows,
  extractDiffContext,
  parseGitDiff,
} from './diff-parser.ts';
import { formatDurationMs, parseDispatchSessionLink } from './types.ts';

const SAMPLE_DIFF = [
  'diff --git a/src/app.ts b/src/app.ts',
  'index 1111111..2222222 100644',
  '--- a/src/app.ts',
  '+++ b/src/app.ts',
  '@@ -10,5 +10,6 @@ export function start() {',
  '   const a = 1;',
  '-  const b = 2;',
  '+  const b = 20;',
  '+  const c = 30;',
  '   return a + b;',
  ' }',
  'diff --git a/src/new.ts b/src/new.ts',
  'new file mode 100644',
  'index 0000000..3333333',
  '--- /dev/null',
  '+++ b/src/new.ts',
  '@@ -0,0 +1,2 @@',
  '+export const added = true;',
  '+export const count = 2;',
  'diff --git a/old.txt b/renamed.txt',
  'similarity index 100%',
  'rename from old.txt',
  'rename to renamed.txt',
  'diff --git a/logo.png b/logo.png',
  'Binary files a/logo.png and b/logo.png differ',
].join('\n');

test('parseGitDiff：正确解析修改/新增/重命名与二进制文件及精确行号', () => {
  const files = parseGitDiff(SAMPLE_DIFF);
  assert.equal(files.length, 4);

  const app = files[0]!;
  assert.equal(app.path, 'src/app.ts');
  assert.equal(app.status, 'M');
  assert.equal(app.hunks.length, 1);
  assert.deepEqual(
    app.hunks[0]!.lines.map((line) => [line.kind, line.oldLine, line.newLine]),
    [
      ['ctx', 10, 10],
      ['del', 11, null],
      ['add', null, 11],
      ['add', null, 12],
      ['ctx', 12, 13],
      ['ctx', 13, 14],
    ],
  );

  assert.equal(files[1]!.status, 'A');
  assert.equal(files[1]!.path, 'src/new.ts');
  assert.equal(files[2]!.status, 'R');
  assert.equal(files[2]!.oldPath, 'old.txt');
  assert.equal(files[2]!.path, 'renamed.txt');
  assert.equal(files[3]!.binary, true);
});

test('buildSplitRows：上下文共享行、连续删增块左右对齐', () => {
  const [app] = parseGitDiff(SAMPLE_DIFF);
  const rows = buildSplitRows(app!.hunks[0]!.lines);
  assert.equal(rows.length, 5);
  assert.equal(rows[0]!.left?.oldLine, 10);
  assert.equal(rows[0]!.right?.newLine, 10);
  // 1 行 del + 2 行 add 对齐为两行，第二行左侧补 null
  assert.equal(rows[1]!.left?.kind, 'del');
  assert.equal(rows[1]!.right?.kind, 'add');
  assert.equal(rows[1]!.right?.newLine, 11);
  assert.equal(rows[2]!.left, null);
  assert.equal(rows[2]!.right?.newLine, 12);
});

test('buildHunkBlocks：长连续上下文折叠并保留边界行', () => {
  const lines: import('./diff-parser.ts').ParsedDiffLine[] = Array.from({ length: 18 }, (_, i) => ({
    kind: 'ctx' as const,
    oldLine: i + 1,
    newLine: i + 1,
    text: `line ${i + 1}`,
  }));
  lines.splice(16, 0, { kind: 'add', oldLine: null, newLine: 17, text: 'added' });
  const blocks = buildHunkBlocks(0, lines, true);
  assert.ok(blocks.some((block) => block.kind === 'collapsed' && block.lines.length > 0));
});

test('extractDiffContext 与 parseDispatchSessionLink', () => {
  const [app] = parseGitDiff(SAMPLE_DIFF);
  const ctx = extractDiffContext(app, 12, 'new', 1);
  assert.deepEqual(
    ctx.map((c) => [c.number, c.highlight]),
    [
      [11, false],
      [12, true],
      [13, false],
    ],
  );

  const runLink = parseDispatchSessionLink({
    dispatchChannel: 'session',
    dispatchTarget: 'run-99',
    dispatchReceipt: JSON.stringify({ runId: 'run-99', sessionKey: 'sk-1' }),
  });
  assert.equal(runLink?.href, '#/run/run-99');

  const patrolLink = parseDispatchSessionLink(
    {
      dispatchChannel: 'patrol',
      dispatchTarget: 'sess-7',
      dispatchReceipt: JSON.stringify({ sessionId: 'sess-7', patrolId: 'p1' }),
    },
    'dsh-1',
  );
  assert.equal(patrolLink?.href, '#/chat?agent=dsh-1&session=sess-7');
  assert.equal(formatDurationMs(8400), '8.4s');
});
