/**
 * 仅本地开发源码模式（非 production、非 Electron 打包、存在 .git 且来自回环地址）开放：
 * - GET  /api/dev/source-update        读取源码更新状态
 * - POST /api/dev/source-update/check  立即 fetch 检查远端更新
 * - POST /api/dev/source-update/apply  校验可快进更新并交由 scripts/dev.mjs（退出码 75）更新重启
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { appError } from '../../http/errors.ts';

export const EXIT_CODE_SELF_UPDATE = 75;
export const CLI_UPDATE_COMMAND = 'pnpm daxe:update';

export interface SourceUpdateStatus {
  supported: boolean;
  status: 'up-to-date' | 'available' | 'dirty' | 'diverged' | 'error' | 'skipped' | 'unsupported';
  reason: string | null;
  error: string | null;
  canApply: boolean;
  currentVersion: string;
  branch: string;
  upstream: string | null;
  currentCommit: string;
  remoteCommit: string | null;
  behindCount: number;
  aheadCount: number;
  dirty: boolean;
  commits: string[];
  startupAutoUpdateFailed: boolean;
  checkedAt: string;
  repoRoot?: string;
}

export interface DevSourceUpdateRoutesDeps {
  env: NodeJS.ProcessEnv;
  repoRoot?: string;
  statePath?: string;
  checkUpdate?: () => Promise<SourceUpdateStatus>;
  triggerRestart?: () => void;
}

const LOOPBACK_IPS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

function isLoopback(request: FastifyRequest): boolean {
  return LOOPBACK_IPS.has(request.ip);
}

function readState(statePath: string | undefined): SourceUpdateStatus | null {
  if (!statePath) return null;
  try {
    if (!existsSync(statePath)) return null;
    const parsed = JSON.parse(readFileSync(statePath, 'utf8')) as unknown;
    return parsed && typeof parsed === 'object' ? (parsed as SourceUpdateStatus) : null;
  } catch {
    return null;
  }
}

function writeState(statePath: string | undefined, state: SourceUpdateStatus): void {
  if (!statePath) return;
  try {
    mkdirSync(dirname(statePath), { recursive: true });
    writeFileSync(statePath, JSON.stringify(state, null, 2), 'utf8');
  } catch {
    // 写入状态失败不得影响接口响应。
  }
}

// 使用运行时动态 import 加载仓库根 scripts/update.mjs，避免 tsc rootDir 越界编译。
const dynamicImport = new Function('specifier', 'return import(specifier);') as (
  specifier: string,
) => Promise<{
  checkSourceUpdate: (opts: { root: string; fetchTimeoutMs?: number }) => SourceUpdateStatus;
}>;

export function registerDevSourceUpdateRoutes(
  app: FastifyInstance,
  deps: DevSourceUpdateRoutesDeps,
): void {
  const repoRoot = resolve(deps.repoRoot ?? resolve(import.meta.dirname, '../../../../..'));
  const statePath = deps.statePath ?? join(repoRoot, '.data', 'source-update-state.json');
  const devMode =
    deps.env['NODE_ENV'] !== 'production' && deps.env['ELECTRON_RUN_AS_NODE'] !== '1';
  const enabled = devMode && (Boolean(deps.checkUpdate) || existsSync(join(repoRoot, '.git')));
  const supervisorAvailable = deps.env['DAEX_DEV_SUPERVISOR'] === '1';

  const runCheck = async (): Promise<SourceUpdateStatus> => {
    if (deps.checkUpdate) return deps.checkUpdate();
    const mod = await dynamicImport(pathToFileURL(join(repoRoot, 'scripts', 'update.mjs')).href);
    return mod.checkSourceUpdate({ root: repoRoot, fetchTimeoutMs: 10_000 });
  };

  const formatPayload = (status: SourceUpdateStatus | null) => ({
    enabled: true,
    supervisorAvailable,
    command: CLI_UPDATE_COMMAND,
    ...(status ?? {
      supported: true,
      status: 'up-to-date' as const,
      reason: null,
      error: null,
      canApply: false,
      currentVersion: '0.0.0',
      branch: '',
      upstream: null,
      currentCommit: '',
      remoteCommit: null,
      behindCount: 0,
      aheadCount: 0,
      dirty: false,
      commits: [],
      startupAutoUpdateFailed: false,
      checkedAt: new Date().toISOString(),
    }),
  });

  app.get('/api/dev/source-update', async (request, reply) => {
    if (!enabled) return reply.header('cache-control', 'no-store').send({ enabled: false });
    if (!isLoopback(request)) throw appError('FORBIDDEN', '仅允许本机回环访问源码更新接口');
    const saved = readState(statePath);
    return reply.header('cache-control', 'no-store').send(formatPayload(saved));
  });

  app.post('/api/dev/source-update/check', async (request, reply) => {
    if (!enabled) throw appError('FORBIDDEN', '当前运行模式不支持源码更新');
    if (!isLoopback(request)) throw appError('FORBIDDEN', '仅允许本机回环访问源码更新接口');
    const next = await runCheck();
    writeState(statePath, next);
    return reply.header('cache-control', 'no-store').send(formatPayload(next));
  });

  app.post('/api/dev/source-update/apply', async (request, reply) => {
    if (!enabled) throw appError('FORBIDDEN', '当前运行模式不支持源码更新');
    if (!isLoopback(request)) throw appError('FORBIDDEN', '仅允许本机回环访问源码更新接口');
    if (!supervisorAvailable) {
      return reply.status(409).send({
        error: {
          code: 'SUPERVISOR_UNAVAILABLE',
          message: `当前进程未由 pnpm dev 守护启动，请在终端执行 ${CLI_UPDATE_COMMAND} 完成更新。`,
        },
        command: CLI_UPDATE_COMMAND,
      });
    }
    const status = await runCheck();
    writeState(statePath, status);
    if (!status.canApply) {
      return reply.status(409).send({
        error: {
          code: 'SOURCE_UPDATE_BLOCKED',
          message: status.error || (status.behindCount === 0 ? '当前已是最新版本' : '当前状态无法自动更新'),
        },
        command: CLI_UPDATE_COMMAND,
        status,
      });
    }

    const trigger =
      deps.triggerRestart ??
      (() => {
        setImmediate(() => {
          void app.close().finally(() => {
            process.exit(EXIT_CODE_SELF_UPDATE);
          });
        });
      });

    await reply.status(202).send({
      ok: true,
      restarting: true,
      message: '正在拉取最新代码、重建并重启服务…',
    });
    trigger();
    return reply;
  });
}
