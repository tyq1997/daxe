import { z } from 'zod';
import { resolveDbPath } from './db/client.ts';

/** 环境变量 Schema：启动时校验一次，缺省值见 default。 */
export const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(5181),
  // 与 db/client.ts 的 resolveDbPath 保持一致，避免随 cwd 落成不同库文件。
  DB_PATH: z.string().optional(),
  AUTH_TOKEN: z.string().default(''),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  DATA_DIR: z.string().min(1).default('./data'),
  /** 仅开发/测试可显式设为 1 关闭写接口鉴权；生产一律忽略。 */
  DAEX_ALLOW_NO_AUTH: z.string().default(''),
  /** 测试用：空库时自动内置 daxe 团队；默认关闭，仅显式设为 1 生效。 */
  DAEX_BOOTSTRAP_DEFAULT_TEAM: z.string().default(''),
  /** TAN-11022：普通启动默认开启周期自动结转；仅显式 0 关闭。 */
  DAEX_CYCLE_LOOP: z.string().default('1'),
  /** TAN-11022：启动时即暂停自动结转（配置式暂停，仅 1 生效）。 */
  DAEX_CYCLE_LOOP_PAUSED: z.string().default(''),
  /** TAN-11022：自动结转轮询间隔（毫秒）；空或非法使用默认值。 */
  DAEX_CYCLE_LOOP_TICK_MS: z.string().default(''),
  /** TAN-11022：调度器生效时间（ISO）；空表示立即生效。 */
  DAEX_CYCLE_LOOP_EFFECTIVE_AT: z.string().default(''),
});

export type AppConfig = {
  nodeEnv: 'development' | 'test' | 'production';
  port: number;
  dbPath: string;
  authToken: string;
  logLevel: 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent';
  dataDir: string;
  /** AUTH_TOKEN 为空且显式 DAEX_ALLOW_NO_AUTH=1 时为 false；其余情况必须带 token。 */
  authEnabled: boolean;
  /** 显式 DAEX_BOOTSTRAP_DEFAULT_TEAM=1 时，空库自动内置测试用 daxe 团队。 */
  bootstrapDefaultTeam: boolean;
  /** TAN-11022：普通启动是否开启周期自动结转；DAEX_CYCLE_LOOP=0 时关闭。 */
  cycleLoopEnabled: boolean;
  /** TAN-11022：启动时是否处于暂停态（DAEX_CYCLE_LOOP_PAUSED=1）。 */
  cycleLoopPaused: boolean;
  /** TAN-11022：轮询间隔（毫秒）；缺省由 CycleService 使用默认值。 */
  cycleLoopTickMs: number | undefined;
  /** TAN-11022：调度器生效时间（ISO）；缺省立即生效。 */
  cycleLoopEffectiveAt: string | undefined;
};

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || 'env'}: ${issue.message}`)
      .join('; ');
    throw new ConfigError(`配置校验失败：${details}`);
  }
  const value = parsed.data;
  const token = value.AUTH_TOKEN.trim();

  if (token.length === 0) {
    // 安全默认：没有 token 就拒绝启动；开发/测试必须显式声明跳过鉴权。
    if (value.NODE_ENV === 'production') {
      throw new ConfigError('生产环境（NODE_ENV=production）必须设置 AUTH_TOKEN');
    }
    if (value.DAEX_ALLOW_NO_AUTH !== '1') {
      throw new ConfigError(
        'AUTH_TOKEN 为空：默认拒绝启动；本地开发请显式设置 DAEX_ALLOW_NO_AUTH=1 关闭写接口鉴权',
      );
    }
  }

  return {
    nodeEnv: value.NODE_ENV,
    port: value.PORT,
    dbPath: resolveDbPath(env),
    authToken: token,
    logLevel: value.LOG_LEVEL,
    dataDir: value.DATA_DIR,
    authEnabled: token.length > 0,
    bootstrapDefaultTeam: value.DAEX_BOOTSTRAP_DEFAULT_TEAM.trim() === '1',
    cycleLoopEnabled: value.DAEX_CYCLE_LOOP.trim() !== '0',
    cycleLoopPaused: value.DAEX_CYCLE_LOOP_PAUSED.trim() === '1',
    cycleLoopTickMs: (() => {
      const parsed = Number.parseInt(value.DAEX_CYCLE_LOOP_TICK_MS, 10);
      return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
    })(),
    cycleLoopEffectiveAt: value.DAEX_CYCLE_LOOP_EFFECTIVE_AT.trim() || undefined,
  };
}

