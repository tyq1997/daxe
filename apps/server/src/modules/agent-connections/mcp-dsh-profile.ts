import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * TAN-11172（M02）：DSH 当前 profile 的只读事实。
 *
 * 只读文件，不 import 插件、不启动会话、不调用模型。这里能证明“profile 里
 * 配了哪些 bundle/外部插件、版本和 Daxe MCP 入口”，但不能证明会话里真的
 * 注册了 mcp__daxe__* 工具；后者仍只认客户端回报。
 */

export interface DshPatchEntry {
  id: string;
  name: string;
  source: 'builtin' | 'file' | 'local' | 'package' | 'unknown';
  endpoint: string | null;
}

export interface DshDaxeMcp {
  present: boolean;
  managed: boolean;
  serverName: string | null;
  transport: string | null;
  endpoint: string | null;
  hasToken: boolean;
}

export interface DshProfileEvidence {
  home: string;
  profile: string;
  profilePath: string;
  present: boolean;
  packagePath: string | null;
  /** package.json 的 dsh.profile.bundles，保持声明顺序。 */
  bundles: string[];
  /** bundle/依赖的已安装版本；未安装或本地 link 为 null。 */
  versions: Record<string, string | null>;
  /** cordis.patch.yml 里显式 insert 的条目。 */
  patchEntries: DshPatchEntry[];
  externalPlugins: DshPatchEntry[];
  daxeMcp: DshDaxeMcp;
  warnings: string[];
}

function readJson(path: string): Record<string, unknown> | null {
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function unquote(value: string): string {
  return value.trim().replace(/^['"]|['"]$/g, '');
}

function classifySource(name: string): DshPatchEntry['source'] {
  if (name.startsWith('file://')) return 'file';
  if (name.startsWith('@local/') || name.startsWith('link:') || name.startsWith('workspace:'))
    return 'local';
  if (name.startsWith('@deepseek-ai/dsh')) return 'builtin';
  if (name.startsWith('@')) return 'package';
  return 'unknown';
}

/** 读取已安装包版本；先找 profile 自己的 node_modules，再找共享 node_modules。 */
function installedVersion(home: string, profile: string, name: string): string | null {
  if (name.startsWith('file://') || name.startsWith('link:')) return null;
  const segments = name.split('/');
  const bases = [
    join(home, 'profiles', profile, 'node_modules'),
    join(home, 'profiles', 'node_modules'),
  ];
  for (const base of bases) {
    const path = join(base, ...segments, 'package.json');
    const parsed = readJson(path);
    const version = text(parsed?.['version']);
    if (version) return version;
  }
  return null;
}

/**
 * cordis.patch.yml 是顶层 patch 数组；按 `- id:` 切块，只提取展示所需字段。
 * 这是只读近似解析，不执行 YAML，也不读取 config 里的令牌值。
 */
function parsePatchEntries(raw: string): DshPatchEntry[] {
  const entries: DshPatchEntry[] = [];
  const chunks = raw.split(/\n(?=\s*-\s+(?:insert:\s*)?$|\s*-\s+id:)/m);
  for (const chunk of chunks) {
    const idMatch = /-\s+id:\s*([^\s#]+)/.exec(chunk);
    if (!idMatch) continue;
    const nameMatch = /^\s+name:\s*(.+)$/m.exec(chunk);
    if (!nameMatch) continue;
    const name = unquote(nameMatch[1] ?? '');
    if (!name) continue;
    const urlMatch = /^\s+url:\s*(.+)$/m.exec(chunk);
    entries.push({
      id: idMatch[1] ?? '',
      name,
      source: classifySource(name),
      endpoint: urlMatch ? unquote(urlMatch[1] ?? '') : null,
    });
  }
  return entries;
}

function readDaxeMcp(raw: string, entries: readonly DshPatchEntry[]): DshDaxeMcp {
  const entry = entries.find((item) => item.id === 'daxe-mcp');
  const block =
    /# BEGIN Daxe MCP \(managed\)[\s\S]*?# END Daxe MCP \(managed\)/.exec(raw)?.[0] ?? '';
  const serverName = /serverName:\s*["']?([^\s"']+)/.exec(block)?.[1] ?? null;
  const transport = /transport:\s*["']?([^\s"']+)/.exec(block)?.[1] ?? null;
  const endpoint = /url:\s*["']([^"']+)["']/.exec(block)?.[1] ?? entry?.endpoint ?? null;
  return {
    present: Boolean(entry),
    managed: block.length > 0,
    serverName,
    transport,
    endpoint,
    hasToken: /Authorization:\s*["']?Bearer\s+\S+/.test(block),
  };
}

export function readDshProfileEvidence(
  options: {
    env?: Record<string, string | undefined>;
    profile?: string;
  } = {},
): DshProfileEvidence {
  const env = options.env ?? {};
  const home = env['DSH_HOME']?.trim() || join(homedir(), '.dsh');
  const profile = options.profile?.trim() || env['DSH_PROFILE']?.trim() || 'desktop';
  const profilePath = join(home, 'profiles', profile);
  const packagePath = join(profilePath, 'package.json');
  const patchPath = join(profilePath, 'cordis.patch.yml');
  const warnings: string[] = [];

  const pkg = readJson(packagePath);
  if (!pkg) warnings.push(`未找到 profile package.json：${packagePath}`);
  const dshSection = pkg?.['dsh'] as { profile?: { bundles?: unknown } } | undefined;
  const bundles = Array.isArray(dshSection?.profile?.bundles)
    ? dshSection.profile.bundles.filter((item): item is string => typeof item === 'string')
    : [];
  const dependencies = (pkg?.['dependencies'] ?? {}) as Record<string, unknown>;
  const versions: Record<string, string | null> = {};
  for (const name of [...bundles, ...Object.keys(dependencies)]) {
    if (name in versions) continue;
    versions[name] = installedVersion(home, profile, name);
  }

  let rawPatch = '';
  if (existsSync(patchPath)) {
    try {
      rawPatch = readFileSync(patchPath, 'utf8');
    } catch {
      warnings.push(`profile patch 不可读：${patchPath}`);
    }
  } else {
    warnings.push(`未找到 profile patch：${patchPath}`);
  }
  const patchEntries = parsePatchEntries(rawPatch);
  const externalPlugins = patchEntries.filter(
    (item) =>
      item.source === 'file' ||
      item.source === 'local' ||
      item.source === 'package' ||
      /^daxe[-_]/.test(item.id) ||
      item.id.includes('feishu'),
  );
  const daxeMcp = readDaxeMcp(rawPatch, patchEntries);
  if (!daxeMcp.present) warnings.push('profile patch 中没有 daxe-mcp 条目');

  return {
    home,
    profile,
    profilePath,
    present: Boolean(pkg) || rawPatch.length > 0,
    packagePath: pkg ? packagePath : null,
    bundles,
    versions,
    patchEntries,
    externalPlugins,
    daxeMcp,
    warnings,
  };
}
