/**
 * Web 构建体积守护。
 *
 * 数据来自 esbuild metafile：主入口大小、入口静态依赖闭包总大小、
 * 以及最大非 React 共享 chunk（dist/chunks/chunk-*.js）。
 * 预算按 2026-12 TAN-11228 优化后的实测值留出少量余量；超限直接让 build 失败。
 */

const SHARED_CHUNK = /(?:^|\/)chunks\/chunk-[^/]+\.js$/;
const REACT_RUNTIME = /node_modules\/(?:react|react-dom|scheduler)\//;
const ZOD_RUNTIME = /node_modules\/zod\//;

export const BUNDLE_BUDGETS = {
  mainBytes: 170 * 1024,
  initialBytes: 460 * 1024,
  maxNonReactSharedBytes: 64 * 1024,
};

export function formatKiB(bytes) {
  return `${(bytes / 1024).toFixed(1)} KB`;
}

function normalized(path) {
  return path.replaceAll('\\', '/');
}

export function measureBundle(meta) {
  const outputs = meta?.outputs ?? {};
  const keys = Object.keys(outputs);
  const mainKeys = keys.filter((key) => /(?:^|\/)main\.js$/.test(normalized(key)));
  if (mainKeys.length !== 1) {
    throw new Error(`bundle budget: 期望恰好一个 main.js 输出，实际 ${mainKeys.length} 个`);
  }
  const mainKey = mainKeys[0];
  const byPath = new Map(keys.map((key) => [normalized(key), key]));

  const initialKeys = new Set([mainKey]);
  const queue = [mainKey];
  while (queue.length > 0) {
    const key = queue.shift();
    for (const imported of outputs[key]?.imports ?? []) {
      if (imported.kind !== 'import-statement') continue;
      const target = byPath.get(normalized(imported.path));
      if (target && !initialKeys.has(target)) {
        initialKeys.add(target);
        queue.push(target);
      }
    }
  }
  let initialBytes = 0;
  for (const key of initialKeys) initialBytes += outputs[key].bytes;

  let maxNonReactShared = { path: null, bytes: 0 };
  let zodBytes = 0;
  for (const key of keys) {
    const info = outputs[key];
    for (const [input, data] of Object.entries(info.inputs ?? {})) {
      if (ZOD_RUNTIME.test(normalized(input))) zodBytes += data.bytesInOutput ?? 0;
    }
    if (!SHARED_CHUNK.test(normalized(key))) continue;
    const inputs = Object.keys(info.inputs ?? {});
    if (inputs.some((input) => REACT_RUNTIME.test(normalized(input)))) continue;
    if (info.bytes > maxNonReactShared.bytes) {
      maxNonReactShared = { path: normalized(key), bytes: info.bytes };
    }
  }

  return {
    mainKey,
    mainBytes: outputs[mainKey].bytes,
    initialBytes,
    initialFileCount: initialKeys.size,
    maxNonReactShared,
    zodBytes,
  };
}

export function checkBundleBudgets(meta, budgets = BUNDLE_BUDGETS) {
  const metrics = measureBundle(meta);
  const violations = [];
  if (metrics.mainBytes > budgets.mainBytes) {
    violations.push(`main.js ${formatKiB(metrics.mainBytes)} > ${formatKiB(budgets.mainBytes)}`);
  }
  if (metrics.initialBytes > budgets.initialBytes) {
    violations.push(
      `首屏静态 JS 合计 ${formatKiB(metrics.initialBytes)} > ${formatKiB(budgets.initialBytes)}`,
    );
  }
  if (metrics.maxNonReactShared.bytes > budgets.maxNonReactSharedBytes) {
    violations.push(
      `最大非 React 共享 chunk ${metrics.maxNonReactShared.path ?? '(无)'} `
      + `${formatKiB(metrics.maxNonReactShared.bytes)} > ${formatKiB(budgets.maxNonReactSharedBytes)}`,
    );
  }
  if (metrics.zodBytes > 0) {
    violations.push(`Web 产物不应包含 zod schema 运行时（${formatKiB(metrics.zodBytes)}）`);
  }
  return { metrics, violations };
}
