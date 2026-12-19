/**
 * TAN-11067：运行 Agent 的接入模式与「调用工具的 MCP 通道」是两件事。
 *
 * - accessMode 决定 run 怎么执行：installed-cli（本机已安装 CLI）/ acp（标准 ACP stdio）/
 *   authorized-worker（已授权 Worker 通过 MCP/HTTP 领取任务）。
 * - mcpChannel 决定 Agent 在任务中通过哪条通道调用 Daxe 工具：none / bridge / native。
 *
 * 两者都放在 agent.adapterConfig.runtime，不新增数据库列；运行定义（RunSchema / runs 表 /
 * StartRunSchema）继续复用，不另造一套「第三方运行」实体。
 */
import { realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { z } from 'zod';

/**
 * TAN-11067 返修：把路径变成「按 OS 行为可比」的真实落点。
 *
 * 单纯的字符串 resolve 在 Windows 上不可靠：大小写不敏感、盘符根 (`C:\\`) 与
 * POSIX 根 (`/`) 的 `sep` 拼接会产生双分隔符、junction/symlink 的真实落点不同。
 * 这里对「已存在的最近祖先」做 realpath，再把它之下的路径段按 OS 分隔符补回；
 * Windows 上统一折叠大小写，根目录的边界比较交给 path.relative（不手工拼 sep）。
 */
export function canonicalizeFsPath(value: string): string {
  const absolute = resolve(value);
  let cursor = absolute;
  const tail: string[] = [];
  for (;;) {
    try {
      const real = realpathSync.native(cursor);
      const combined = tail.length ? resolve(real, ...tail.slice().reverse()) : real;
      return process.platform === 'win32' ? combined.toLowerCase() : combined;
    } catch {
      const parent = dirname(cursor);
      if (parent === cursor) break;
      tail.push(basename(cursor));
      cursor = parent;
    }
  }
  // 全路径都不存在（例如临时目录尚未创建）：退回词法归一化，仍按 OS 折叠大小写。
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
}

/** 两个已 canonicalize 的路径的包含关系；用 relative 避免根目录双 sep 与前缀误判。 */
export function isPathInside(target: string, root: string): boolean {
  const rel = relative(root, target);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

export const AGENT_ACCESS_MODES = ['installed-cli', 'acp', 'authorized-worker'] as const;
export type AgentAccessMode = (typeof AGENT_ACCESS_MODES)[number];

export const MCP_CHANNELS = ['none', 'bridge', 'native'] as const;
export type McpChannel = (typeof MCP_CHANNELS)[number];

export const RuntimeAccessSchema = z
  .object({
    accessMode: z.enum(AGENT_ACCESS_MODES),
    /** none=不从本 Agent 调用 Daxe 工具；bridge/native 对应现有 MCP 凭据通道。 */
    mcpChannel: z.enum(MCP_CHANNELS),
    /** 允许的工作目录；空数组=未限定（由上层策略决定）。 */
    allowedDirs: z.array(z.string().trim().min(1).max(2000)).max(64).optional(),
    /** ACP protocolVersion；缺省 1。 */
    protocolVersion: z.number().int().min(1).max(100).optional(),
  })
  .strict();
export type RuntimeAccess = z.infer<typeof RuntimeAccessSchema>;

export interface ResolvedAgentAccess extends RuntimeAccess {
  /** 与 adapterType 一致性已校验；调用方无需再猜。 */
  adapterType: string;
}

export class RuntimeAccessError extends Error {
  readonly code: 'INVALID_ACCESS_MODE' | 'INVALID_MCP_CHANNEL' | 'CWD_NOT_ALLOWED';
  constructor(
    code: 'INVALID_ACCESS_MODE' | 'INVALID_MCP_CHANNEL' | 'CWD_NOT_ALLOWED',
    message: string,
  ) {
    super(message);
    this.name = 'RuntimeAccessError';
    this.code = code;
  }
}

/** 从 adapterConfig 读取 runtime 段；不存在返回 undefined，格式错误抛可读错误。 */
export function extractRuntimeAccess(adapterConfig: unknown): RuntimeAccess | undefined {
  if (!adapterConfig || typeof adapterConfig !== 'object' || Array.isArray(adapterConfig)) {
    return undefined;
  }
  const runtime = (adapterConfig as Record<string, unknown>)['runtime'];
  if (runtime === undefined || runtime === null) return undefined;
  const parsed = RuntimeAccessSchema.safeParse(runtime);
  if (!parsed.success) {
    throw new RuntimeAccessError(
      'INVALID_ACCESS_MODE',
      `接入配置 runtime 无效：${parsed.error.issues.map((issue) => issue.message).join('；')}`,
    );
  }
  return parsed.data;
}

/** 旧实例没有 runtime 段时，从 adapterType 推导，保持向后兼容。 */
export function defaultAccessMode(adapterType: string): AgentAccessMode {
  if (adapterType === 'acp') return 'acp';
  if (adapterType === 'external') return 'authorized-worker';
  return 'installed-cli';
}

/**
 * 归一化接入模式，并校验与 adapterType/mcpChannel 的一致性：
 * acp 必须配 acp adapter，authorized-worker 必须配 external adapter，
 * Worker 必须明确选择 bridge/native 工具通道（不能写成 none 冒充本机执行）。
 */
export function resolveAgentAccess(adapterType: string, adapterConfig: unknown): ResolvedAgentAccess {
  const config = extractRuntimeAccess(adapterConfig);
  const accessMode = config?.accessMode ?? defaultAccessMode(adapterType);
  const mcpChannel = config?.mcpChannel ?? (accessMode === 'authorized-worker' ? 'bridge' : 'none');

  if (accessMode === 'acp' && adapterType !== 'acp') {
    throw new RuntimeAccessError('INVALID_ACCESS_MODE', 'ACP 接入需要 adapterType=acp');
  }
  if (accessMode === 'authorized-worker' && adapterType !== 'external') {
    throw new RuntimeAccessError(
      'INVALID_ACCESS_MODE',
      '授权 Worker 接入需要 adapterType=external（通过 MCP/HTTP 领取任务）',
    );
  }
  if (adapterType === 'external' && accessMode !== 'authorized-worker') {
    throw new RuntimeAccessError(
      'INVALID_ACCESS_MODE',
      'external adapter 只能使用 authorized-worker 接入模式',
    );
  }
  if (accessMode === 'authorized-worker' && mcpChannel === 'none') {
    throw new RuntimeAccessError(
      'INVALID_MCP_CHANNEL',
      '授权 Worker 必须选择 MCP 工具通道：bridge 或 native',
    );
  }
  return {
    adapterType,
    accessMode,
    mcpChannel,
    ...(config?.allowedDirs ? { allowedDirs: config.allowedDirs } : {}),
    ...(config?.protocolVersion ? { protocolVersion: config.protocolVersion } : {}),
  };
}

/** 把 runtime 段写入 adapterConfig，保留扣子等平台原有字段。 */
export function withRuntimeAccess(
  adapterConfig: Record<string, unknown> | undefined,
  access: RuntimeAccess,
): Record<string, unknown> {
  return {
    ...(adapterConfig ?? {}),
    runtime: RuntimeAccessSchema.parse(access),
  };
}

/**
 * 受限 cwd：按真实落点比较，避免 /work/a 误放行 /work/abc。
 * 相对路径一律拒绝；未给 cwd 时由调用方显式解析缺省值后再校验，不在这里悄悄放行。
 * 白名单为空表示未限定，沿用上层策略。
 */
export function assertCwdAllowed(cwd: string | undefined | null, allowedDirs: readonly string[]): void {
  if (!cwd || allowedDirs.length === 0) return;
  if (!isAbsolute(cwd)) {
    throw new RuntimeAccessError('CWD_NOT_ALLOWED', `工作目录必须是绝对路径：${cwd}`);
  }
  const target = canonicalizeFsPath(cwd);
  const allowed = allowedDirs.some((dir) => {
    if (!isAbsolute(dir)) return false;
    return isPathInside(target, canonicalizeFsPath(dir));
  });
  if (!allowed) {
    throw new RuntimeAccessError(
      'CWD_NOT_ALLOWED',
      `工作目录 ${cwd}（真实落点 ${target}）不在授权目录内；允许的目录：${allowedDirs.join(' / ')}`,
    );
  }
}
