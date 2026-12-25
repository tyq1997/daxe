import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { posix, resolve } from 'node:path';
import { availableParallelism, cpus, freemem } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import ts from 'typescript';

const git = (cwd, ...args) => execFileSync('git', args, {
  cwd, encoding: 'utf8', windowsHide: true, maxBuffer: 32 * 1024 * 1024,
});
const testPath = /^(?:(?:apps\/(?:web|desktop|server)|packages\/[^/]+)\/(?:src|test)\/|(?:tests|scripts)\/)[^\\\r\n]+\.test\.[cm]?[jt]sx?$/;

export const CACHE_SCHEMA_VERSION = 'verify-cache@2';
export const TEST_MARKER_TTL_MS = 7 * 24 * 60 * 60_000;

/**
 * Only manifest fields that affect dependency resolution, installed node_modules,
 * or runtime module resolution belong in dependency / test cache fingerprints.
 * Editing `version`, `scripts`, `description`, `build`, etc. must NOT invalidate caches.
 */
export const DEPENDENCY_MANIFEST_FIELDS = [
  'name', 'packageManager', 'engines', 'workspaces',
  'type', 'main', 'module', 'types', 'typings', 'exports', 'imports', 'bin', 'files',
  'dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies',
  'peerDependenciesMeta', 'bundledDependencies', 'bundleDependencies',
  'overrides', 'resolutions', 'pnpm',
];

const WORKSPACE_PACKAGE_DIRS = {
  '@daex/protocol': ['packages/protocol/'],
  '@daex/studio-core': ['packages/studio-core/'],
  '@daex/studio-templates': ['packages/studio-templates/', 'packages/studio-core/'],
  '@daex/core': ['packages/core/', 'packages/protocol/'],
  '@daex/adapters': ['packages/adapters/', 'packages/core/', 'packages/protocol/'],
  '@daex/device-agent': ['packages/device-agent/', 'packages/protocol/'],
  '@daex/installer': ['packages/installer/', 'packages/core/', 'packages/protocol/'],
  '@daex/mcp-server': ['packages/mcp-server/', 'packages/core/', 'packages/protocol/'],
};

/**
 * Runtime modules audited to only read known static repo assets (or caller/temp paths),
 * never arbitrary unmodeled repo source files.
 */
const MODELED_ASSET_READERS = new Map([
  ['apps/server/src/db/migrate.ts', ['apps/server/drizzle/']],
  ['apps/server/src/db/pg/migrate.ts', ['apps/server/drizzle-pg/']],
  ['apps/server/src/modules/agent-memory/routes.ts', ['apps/server/src/modules/chat/dsh-remote-bridge.mjs']],
  ['apps/server/src/modules/agent-memory/local-sources.ts', []],
  ['apps/server/src/modules/kb/extract.ts', []],
  ['apps/server/src/db/client.ts', []],
  ['apps/server/src/db/indexes.ts', []],
  ['apps/server/src/db/fts.ts', []],
  ['apps/server/src/scripts/backup.ts', []],
  ['apps/server/src/scripts/seed.ts', []],
  ['apps/server/src/scripts/demo.ts', []],
  ['apps/server/src/modules/policy/engine.ts', []],
  ['apps/server/src/modules/runs/service.ts', []],
  ['apps/server/src/modules/runs/executor.ts', []],
  ['apps/server/src/modules/agent-memory/codex-hook.ts', []],
  ['apps/server/src/modules/agent-memory/native-install.ts', []],
  ['apps/server/src/modules/automation-patrol/repository.ts', []],
  ['apps/desktop/src/server-process.ts', []],
  ['packages/core/src/provider/registry.ts', ['packages/core/src/provider/catalog.json']],
  ['packages/adapters/src/codex.ts', []],
  ['packages/adapters/src/codex-app-server.ts', []],
  ['packages/studio-templates/src/loader.ts', ['packages/studio-templates/templates/', 'packages/studio-templates/design-presets/']],
]);

const LOCKFILE_RE = /(?:^|\/)(?:pnpm-lock\.yaml|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-workspace\.yaml|\.npmrc|pnpmfile\.cjs|\.pnpmfile\.cjs)$|^patches\//;
const TSCONFIG_RE = /(?:^|\/)tsconfig[^/]*\.json$/;
const PACKAGE_JSON_RE = /(?:^|\/)package\.json$/;
const TEST_FILE_RE = /\.test\.[cm]?[jt]sx?$/;

function sortDeep(value) {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, sortDeep(value[key])]));
  }
  return value;
}

export function normalizePackageManifest(raw) {
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { rawHash: createHash('sha256').update(raw).digest('hex') };
    }
    const picked = {};
    for (const field of DEPENDENCY_MANIFEST_FIELDS) {
      if (parsed[field] !== undefined) picked[field] = sortDeep(parsed[field]);
    }
    return picked;
  } catch {
    return { rawHash: createHash('sha256').update(raw).digest('hex') };
  }
}

export function discoverTests(root) {
  const files = git(root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard',
    '--', 'apps', 'packages', 'scripts', 'tests').split('\0');
  const tests = [...new Set(files.filter(file => testPath.test(file) &&
    !file.split('/').some(part => ['node_modules', 'dist', 'coverage', '.git'].includes(part))))].sort();
  if (!tests.length) throw new Error('未发现测试文件，拒绝空验证');
  return tests;
}

// Count only actual JS entrypoints. cmd.exe and multiple pnpm shims are
// ancestors of the same job, not competing builds.
export function otherVerifiers(rows, pid) {
  return rows.filter(row => Number(row.ProcessId) !== pid && /^node(?:\.exe)?$/i.test(row.Name) &&
    /(?:^|[\s"\\/])scripts[\\/]verify\.mjs(?:["\s]|$)/i.test(row.CommandLine ?? '')).length;
}

export function olderVerifier(rows, pid) {
  const current = rows.find(row => Number(row.ProcessId) === pid);
  if (!current?.Started) return false;
  return otherVerifiers(rows.filter(row => row.Started < current.Started ||
    row.Started === current.Started && Number(row.ProcessId) < pid), pid) > 0;
}

function competing(olderOnly = false) {
  if (process.platform !== 'win32') return false;
  try {
    const data = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      'Get-CimInstance Win32_Process -Filter "Name = \'node.exe\'" | Select-Object ProcessId,Name,CommandLine,@{Name="Started";Expression={$_.CreationDate.ToUniversalTime().ToString("o")}} | ConvertTo-Json -Compress'],
    { windowsHide: true, encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] });
    const rows = [JSON.parse(data)].flat().filter(Boolean);
    return olderOnly ? olderVerifier(rows, process.pid) : otherVerifiers(rows, process.pid) > 0;
  } catch { return false; }
}

// Different workspaces can launch verification concurrently. Only the newer
// full verification yields; targeted baseline diagnostics take priority and
// run serially so they never abort with `busy` behind an external workspace.
export async function awaitBuildSlot({ diagnostic = process.env.VERIFY_PRIORITY === 'diagnostic' } = {}) {
  if (diagnostic) return;
  if (!competing(true)) return;
  console.log('另一条验证先启动，等待释放本机资源');
  const deadline = Date.now() + 120_000;
  do {
    await delay(12_000);
    if (!competing(true)) return;
  } while (Date.now() < deadline);
  console.error('DAXE_VERIFICATION_RESOURCE_LIMIT=busy');
  throw new Error('已有全量验证占用本机，保留交付等待重试');
}

export async function waitForBenchmark() {
  const deadline = Date.now() + 60_000;
  const sample = () => cpus().reduce((sum, { times }) => ({
    idle: sum.idle + times.idle, total: sum.total + Object.values(times).reduce((a, b) => a + b, 0),
  }), { total: 0, idle: 0 });
  while (Date.now() < deadline) {
    const before = sample();
    await delay(300);
    const after = sample();
    const total = after.total - before.total;
    if ((!total || (after.idle - before.idle) / total >= 0.4) && !competing(true)) break;
    await delay(2500);
  }
}

// Keep an execution slot for the OS/desktop on low-memory machines.
export function parallelism(free = freemem(), processors = availableParallelism()) {
  return Math.max(1, Math.min(3, processors - 1, Math.floor(free / (1024 ** 3))));
}

let sampledAt = 0;
let commitFree = Infinity;
export function memoryBudget() {
  // On Windows the commit limit may be reached with GiBs of physical RAM
  // still free. Cache the measurement instead of starting a shell per test.
  if (process.platform === 'win32' && Date.now() - sampledAt > 20_000) {
    sampledAt = Date.now();
    try {
      const sample = Number(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        '(Get-CimInstance Win32_OperatingSystem -Property FreeVirtualMemory).FreeVirtualMemory'],
      { windowsHide: true, encoding: 'utf8', timeout: 4000, stdio: ['ignore', 'pipe', 'ignore'] }));
      commitFree = Number.isFinite(sample) && sample > 0 ? sample * 1024 : 1.5 * 1024 ** 3;
    } catch { commitFree = 1.5 * 1024 ** 3; }
  }
  return Math.min(freemem(), commitFree);
}

export async function waitForMemory() {
  const deadline = Date.now() + 60_000;
  while (memoryBudget() < 1024 ** 3) {
    if (Date.now() >= deadline) {
      console.error('DAXE_VERIFICATION_RESOURCE_LIMIT=memory');
      throw new Error('验证进程内存不足，等待释放资源后重试');
    }
    await delay(3000);
  }
}

export function resourceFailure(output) {
  const errors = output.split('✖ failing tests:').at(-1);
  if (/^FATAL ERROR:.*out of memory/im.test(errors)) return 'memory';
  if (/(?:^|\n)\s*(?:AssertionError \[ERR_ASSERTION\]: (?:事项在交付前阻塞：)?Git 操作失败（[^）]+）：)?(?:error launching git:|error: cannot spawn git:|spawn UNKNOWN\b)/i.test(errors) ||
      /(?:^|\n)\s*(?:Error: )?spawn \S+ (?:ENOMEM|EAGAIN)\b/.test(errors)) return 'spawn';
}

export function retryableFailure(output) {
  const errors = output.split('✖ failing tests:').at(-1);
  return Boolean(resourceFailure(output)) ||
    /(?:^|\n)\s*(?:failureType:\s*['"]testTimeoutFailure|error:\s*['"]?test timed out|(?:Error|AssertionError(?: \[ERR_ASSERTION\])?): 等待[^\n]{0,80}超时|Error: test timed out)/i.test(errors);
}

export function sensitive(file) {
  // TAN-11195：delivery 集成测试会创建真实 Git 仓库并执行 revert/push，独占执行避免与批次抢磁盘。
  // TAN-11264：templates-build 集成测试会对 3 套模板执行真实依赖安装与 vite build，独占执行避免争抢 IO。
  return /\/(?:sync|tan11178-auto-sync|chat-page|chat-split-page|issue-board-dom|indexes|delivery|templates-build)\.test\.ts$/.test(file) ||
    /\/automation-patrol\/(?:wake-integration|capacity|line-health|unattended-soak|patrol|patrol-priority|patrol-selection|handoff|stuck|recovery|overlap|merge-diagnosis|verification-cache|merge-repair)\.test\.ts$/.test(file);
}

const GLOBAL_MUTATION_RE = /\b(?:globalThis|global)\s*(?:\.|\[)|Object\.assign\(\s*globalThis|\bJSDOM\b|\bwindow\.|\bdocument\.|\bHTMLElement\b|process\.env\s*(?:\[[^\]]+\]|\.\w+)\s*=|delete\s+process\.env|process\.(?:chdir|exit|on|once|stdout\.write|stderr\.write)|\.prototype\b|\bmock\.|t\.mock\.timers|ForTests\b|\bfetch\s*=|beforeEach\s*\(|afterEach\s*\(|test\.before\s*\(|test\.after\s*\(/;
const DYNAMIC_IMPORT_RE = /\b(?:require|import)\s*\(\s*(?!\s*['"`][^'"`]+['"`]\s*\))|import\.meta\.glob|require\.resolve\s*\(/;
const FS_OR_SPAWN_RE = /\b(?:readFile|readdir|createReadStream|statSync|lstatSync|existsSync|execFile|spawn|fork)\w*\s*\(|from\s+['"]node:(?:fs|child_process|module|vm|worker_threads)/;
const REPO_PATH_RE = /import\.meta\.(?:dirname|url)|__dirname|__filename|process\.cwd\s*\(|['"](?:apps|packages|scripts|docs|tests|drizzle)\/|['"]package\.json['"]/;
const READ_WITHOUT_TMP_RE = /\b(?:readFile|readdir|createReadStream)\w*\s*\(|from\s+['"]node:fs/;

// Separate fine-grained static dependency tracking (for sound cross-commit cache keys)
// from process-isolation checks (for safe batching). Tests using mkdtemp/tmpdir SQLite
// fixtures keep exact module-level footprints and can safely batch when they do not
// mutate process/global/DOM state; any batch failure automatically retries per-file.
export function planTests(root, files) {
  const memo = new Map();
  const inputs = new Map();
  const read = file => {
    if (memo.has(file)) return memo.get(file);
    let source;
    try { source = readFileSync(resolve(root, file), 'utf8'); }
    catch { memo.set(file, null); return null; }
    const imports = ts.preProcessFile(source, true, true).importedFiles.map(row => row.fileName);
    const modeledAssets = MODELED_ASSET_READERS.get(file);
    const isTest = TEST_FILE_RE.test(file);
    const hasTempDir = /\b(?:tmpdir|mkdtemp|mkdtempSync)\b/.test(source);
    const dynamic = modeledAssets === undefined && (
      DYNAMIC_IMPORT_RE.test(source) || (
        FS_OR_SPAWN_RE.test(source) && (
          REPO_PATH_RE.test(source) ||
          (isTest && READ_WITHOUT_TMP_RE.test(source) && !hasTempDir)
        )
      )
    );
    const isTestOrHelper = isTest || /(?:test-support|test-helper|fixture)/i.test(file);
    const testIsolated = isTestOrHelper && (
      GLOBAL_MUTATION_RE.test(source) ||
      /\b(?:spawn|spawnSync|execFile|execFileSync|fork)\s*\(/.test(source)
    );
    const entry = { imports, dynamic, testIsolated, modeledAssets };
    memo.set(file, entry);
    return entry;
  };
  function dependencies(file) {
    const seen = new Set();
    const workspacePkgs = new Set();
    const assetDirs = new Set();
    let batchable = !sensitive(file) && !file.includes('/automation-patrol/') && !file.startsWith('scripts/');
    let dynamic = false;
    const visit = path => {
      if (seen.has(path)) return true;
      seen.add(path);
      if (seen.size > 600) { dynamic = true; return false; }
      const info = read(path);
      if (!info) { dynamic = true; return false; }
      if (info.modeledAssets) {
        for (const asset of info.modeledAssets) assetDirs.add(asset);
      }
      if (info.dynamic) { dynamic = true; return false; }
      if (info.testIsolated) batchable = false;
      for (const spec of info.imports) {
        if (spec.startsWith('@daex/')) {
          const pkgName = spec.split('/').slice(0, 2).join('/');
          const dirs = WORKSPACE_PACKAGE_DIRS[pkgName];
          if (!dirs) { dynamic = true; return false; }
          for (const dir of dirs) workspacePkgs.add(dir);
          continue;
        }
        if (/^(?:node:|[a-z@])/.test(spec)) {
          if (/^node:(?:module|vm|worker_threads)/.test(spec)) { dynamic = true; return false; }
          continue;
        }
        if (!spec.startsWith('.')) { dynamic = true; return false; }
        const name = posix.join(posix.dirname(path), spec);
        if (name.startsWith('../')) { dynamic = true; return false; }
        const base = name.replace(/\.[cm]?js$/, '');
        const candidates = [
          name, base + '.ts', base + '.tsx', base + '.mts', base + '.mjs',
          base + '/index.ts', base + '/index.tsx', base + '/index.js',
        ];
        const matches = [...new Set(candidates)].filter(candidate => read(candidate));
        if (matches.length !== 1) { dynamic = true; return false; }
        if (!visit(matches[0])) return false;
      }
      return true;
    };
    const ok = visit(file);
    if (!ok || dynamic) {
      return { deps: undefined, workspacePkgs: [...workspacePkgs].sort(), assetDirs: [...assetDirs].sort(), dynamic: true, batchable: false };
    }
    return {
      deps: [...seen].sort(),
      workspacePkgs: [...workspacePkgs].sort(),
      assetDirs: [...assetDirs].sort(),
      dynamic: false,
      batchable,
    };
  }
  for (const file of files) inputs.set(file, dependencies(file));
  return inputs;
}

// Per-suite dependency keys can cross commits and deliveries.
// Scheduling config (verify-plan.mjs / verify.mjs), docs, and package.json scripts/version
// are decoupled from test result fingerprints; workspace packages are hashed per package.
export function testMarkers(root, cache, files, graph, integrationFiles) {
  const markers = new Map();
  if (!cache) return markers;
  try {
    if (git(root, 'status', '--porcelain').trim()) return markers;
    const entries = git(root, 'ls-tree', '-r', '-z', 'HEAD').split('\0').filter(Boolean);
    const rows = new Map(entries.map(row => [row.slice(row.indexOf('\t') + 1), row]));
    const hash = values => createHash('sha256').update(JSON.stringify(values)).digest('hex');

    const lockEntries = entries.filter(row => LOCKFILE_RE.test(row.slice(row.indexOf('\t') + 1)));
    const tsconfigEntries = entries.filter(row => TSCONFIG_RE.test(row.slice(row.indexOf('\t') + 1)));
    const normalizedManifests = [...rows.keys()]
      .filter(path => PACKAGE_JSON_RE.test(path))
      .sort()
      .map(path => [path, normalizePackageManifest(readFileSync(resolve(root, path), 'utf8'))]);

    const shared = hash([
      CACHE_SCHEMA_VERSION, process.version, process.platform, process.arch,
      lockEntries, tsconfigEntries, normalizedManifests,
    ]);

    const dirCache = new Map();
    const dirHash = (prefix, excludeTests = true) => {
      const cacheKey = `${excludeTests ? 'src' : 'all'}:${prefix}`;
      if (dirCache.has(cacheKey)) return dirCache.get(cacheKey);
      const matched = entries.filter(row => {
        const path = row.slice(row.indexOf('\t') + 1);
        if (!path.startsWith(prefix)) return false;
        if (excludeTests && TEST_FILE_RE.test(path)) return false;
        if (PACKAGE_JSON_RE.test(path)) return false;
        return true;
      });
      const digest = hash(matched);
      dirCache.set(cacheKey, digest);
      return digest;
    };

    const allPackagesHash = () => dirHash('packages/', true);
    const repoNonDocsHash = () => {
      if (dirCache.has('repo:nondocs')) return dirCache.get('repo:nondocs');
      const matched = entries.filter(row => {
        const path = row.slice(row.indexOf('\t') + 1);
        return !path.startsWith('docs/') && !/^(?:README|CHANGELOG)/i.test(path) && !PACKAGE_JSON_RE.test(path);
      });
      const digest = hash(matched);
      dirCache.set('repo:nondocs', digest);
      return digest;
    };

    for (const file of files) {
      if (!rows.has(file)) continue;
      const plan = graph.get(file);
      let footprint;
      if (plan && !plan.dynamic && plan.deps && plan.deps.every(dep => rows.has(dep))) {
        footprint = {
          deps: plan.deps.map(dep => rows.get(dep)),
          pkgs: plan.workspacePkgs.map(dir => [dir, dirHash(dir, true)]),
          assets: plan.assetDirs.map(asset => [asset, rows.has(asset) ? rows.get(asset) : dirHash(asset, false)]),
        };
      } else if (integrationFiles.has(file)) {
        footprint = {
          file: rows.get(file),
          apps: [dirHash('apps/web/', true), dirHash('apps/server/', true)],
          pkgs: allPackagesHash(),
        };
      } else if (file.startsWith('apps/')) {
        const app = file.split('/').slice(0, 2).join('/') + '/';
        footprint = {
          file: rows.get(file),
          app: app === 'apps/desktop/' ? [dirHash('apps/desktop/', true), dirHash('apps/server/', true)] : dirHash(app, true),
          pkgs: allPackagesHash(),
        };
      } else if (file.startsWith('packages/')) {
        const pkg = file.split('/').slice(0, 2).join('/') + '/';
        footprint = {
          file: rows.get(file),
          pkg: dirHash(pkg, true),
          pkgs: allPackagesHash(),
        };
      } else {
        footprint = { file: rows.get(file), repo: repoNonDocsHash() };
      }

      const key = hash([shared, file, footprint]);
      const path = resolve(cache, key + '.ok');
      let hit = false;
      try {
        const age = Date.now() - statSync(path).mtimeMs;
        hit = age >= 0 && age < TEST_MARKER_TTL_MS && readFileSync(path, 'utf8') === key;
      } catch { /* cold */ }
      markers.set(file, { key, path, hit });
    }
  } catch { markers.clear(); }
  return markers;
}
