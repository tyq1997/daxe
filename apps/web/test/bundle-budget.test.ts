import assert from 'node:assert/strict';
import test from 'node:test';
import { checkBundleBudgets, measureBundle } from '../scripts/bundle-budget.mjs';

function output(bytes: number, inputs: string[], imports: Array<{ path: string; kind: string }> = []) {
  return {
    bytes,
    inputs: Object.fromEntries(inputs.map((input) => [input, { bytesInOutput: 1 }])),
    imports,
  };
}

test('bundle budget：按静态依赖闭包计首屏 JS，并排除 React 运行时共享 chunk', () => {
  const meta = {
    outputs: {
      'dist/main.js': output(10 * 1024, ['src/main.ts'], [
        { path: 'dist/chunks/chunk-react.js', kind: 'import-statement' },
        { path: 'dist/chunks/Page-abc.js', kind: 'dynamic-import' },
      ]),
      'dist/chunks/chunk-react.js': output(100 * 1024, [
        '../../node_modules/react-dom/cjs/react-dom.production.min.js',
      ]),
      'dist/chunks/chunk-heavy.js': output(40 * 1024, ['../../node_modules/heavy-renderer/index.js']),
      'dist/chunks/Page-abc.js': output(500 * 1024, ['src/features/very-heavy.tsx']),
      'dist/chunks/LazyPage-abc.js': output(200 * 1024, ['src/features/lazy.ts']),
    },
  };

  const metrics = measureBundle(meta);
  assert.equal(metrics.mainBytes, 10 * 1024);
  assert.equal(metrics.initialBytes, 110 * 1024);
  assert.equal(metrics.initialFileCount, 2);
  assert.equal(metrics.maxNonReactShared.path, 'dist/chunks/chunk-heavy.js');
  assert.equal(metrics.maxNonReactShared.bytes, 40 * 1024);
  assert.equal(metrics.zodBytes, 0);

  const ok = checkBundleBudgets(meta, {
    mainBytes: 20 * 1024,
    initialBytes: 120 * 1024,
    maxNonReactSharedBytes: 50 * 1024,
  });
  assert.deepEqual(ok.violations, []);

  const bad = checkBundleBudgets(meta, {
    mainBytes: 9 * 1024,
    initialBytes: 100 * 1024,
    maxNonReactSharedBytes: 30 * 1024,
  });
  assert.equal(bad.violations.length, 3);
  assert.match(bad.violations[0]!, /main\.js/);
  assert.match(bad.violations[1]!, /首屏静态 JS/);
  assert.match(bad.violations[2]!, /chunk-heavy\.js/);
});

test('bundle budget：动态 import 不计入首屏，纯 React 共享 chunk 不作为非 React 上限依据', () => {
  const meta = {
    outputs: {
      'dist/main.js': output(5 * 1024, ['src/main.ts'], [
        { path: 'dist/chunks/chunk-react.js', kind: 'import-statement' },
        { path: 'dist/chunks/Lazy-page.js', kind: 'dynamic-import' },
      ]),
      'dist/chunks/chunk-react.js': output(90 * 1024, [
        '../../node_modules/react-dom/cjs/react-dom.production.min.js',
        '../../node_modules/scheduler/cjs/scheduler.production.min.js',
      ]),
      'dist/chunks/chunk-shared.js': output(5 * 1024, ['src/shared.ts']),
      'dist/chunks/Lazy-page.js': output(300 * 1024, ['src/features/lazy.tsx']),
    },
  };
  const metrics = measureBundle(meta);
  assert.equal(metrics.initialBytes, 95 * 1024);
  assert.equal(metrics.maxNonReactShared.bytes, 5 * 1024);
});

test('bundle budget：Web 产物出现 zod 运行时即判超限', () => {
  const meta = {
    outputs: {
      'dist/main.js': output(5 * 1024, ['src/main.ts'], [
        { path: 'dist/chunks/chunk-zod.js', kind: 'import-statement' },
      ]),
      'dist/chunks/chunk-zod.js': output(100 * 1024, [
        '../../node_modules/zod/v4/core/schemas.js',
      ]),
    },
  };
  const result = checkBundleBudgets(meta, {
    mainBytes: 100 * 1024,
    initialBytes: 200 * 1024,
    maxNonReactSharedBytes: 200 * 1024,
  });
  assert.equal(result.metrics.zodBytes, 1);
  assert.equal(result.violations.length, 1);
  assert.match(result.violations[0]!, /zod/);
});
