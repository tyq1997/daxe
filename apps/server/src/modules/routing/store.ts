import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  RoutingConfigSchema,
  RoutingError,
  type RouteRule,
  type RoutingConfig,
  type RoutingHit,
} from './types.ts';

/** 默认路由配置路径；测试与多实例可用 `DAEX_ROUTING_PATH` 覆盖。 */
export function routingConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return env['DAEX_ROUTING_PATH']?.trim() || join(homedir(), '.daex', 'routing.json');
}

const EMPTY: RoutingConfig = { version: 1, rules: [] };

/**
 * 路由配置存储：JSON 文件 + mtime 热加载。
 *
 * `get()` 每次比较 mtime，文件被外部改动后下一次调用即生效——**无需重启**。
 * 写入先校验 schema，失败不落盘。
 */
export class RoutingStore {
  readonly path: string;
  private cache: RoutingConfig = EMPTY;
  private cachedMtime = -1;
  private cachedSize = -1;
  private hits: RoutingHit[] = [];

  constructor(path: string = routingConfigPath()) {
    this.path = path;
  }

  /** 读取配置；文件不存在返回空配置。mtime 变化时重新解析。 */
  get(): RoutingConfig {
    if (!existsSync(this.path)) {
      this.cache = EMPTY;
      this.cachedMtime = -1;
      return this.cache;
    }
    const stat = statSync(this.path);
    const mtime = stat.mtimeMs;
    if (mtime === this.cachedMtime && stat.size === this.cachedSize) return this.cache;
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(this.path, 'utf8'));
    } catch (error) {
      throw new RoutingError('INVALID_CONFIG', `路由配置不是合法 JSON：${(error as Error).message}`);
    }
    const parsed = RoutingConfigSchema.safeParse(raw);
    if (!parsed.success) {
      throw new RoutingError(
        'INVALID_CONFIG',
        `路由配置校验失败：${parsed.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ')}`,
      );
    }
    this.cache = parsed.data;
    this.cachedMtime = mtime;
    this.cachedSize = stat.size;
    return this.cache;
  }

  /** 校验并写入；`touch` 后 mtime 必然变化，热加载立即读到新值。 */
  save(config: RoutingConfig): RoutingConfig {
    const parsed = RoutingConfigSchema.safeParse(config);
    if (!parsed.success) {
      throw new RoutingError(
        'INVALID_CONFIG',
        `路由配置校验失败：${parsed.error.issues.map((i) => `${i.path.join('.')} ${i.message}`).join('; ')}`,
      );
    }
    mkdirSync(dirname(this.path), { recursive: true });
    writeFileSync(this.path, `${JSON.stringify(parsed.data, null, 2)}\n`, 'utf8');
    this.cache = parsed.data;
    const stat = statSync(this.path);
    this.cachedMtime = stat.mtimeMs;
    this.cachedSize = stat.size;
    return this.cache;
  }

  /** 命中日志：内存环形缓冲（最近 200 条），同时交给调用方打结构化日志。 */
  recordHit(hit: RoutingHit): void {
    this.hits.push(hit);
    if (this.hits.length > 200) this.hits.splice(0, this.hits.length - 200);
  }

  listHits(limit = 50): RoutingHit[] {
    return this.hits.slice(-limit).reverse();
  }

  /** 选出匹配规则：agentId+taskType 最具体，其次 agentId，其次 taskType，最后 defaultRule。 */
  matchRule(config: RoutingConfig, agentId?: string, taskType?: string): RouteRule | undefined {
    const score = (rule: RouteRule): number => {
      let value = 0;
      if (rule.agentId && rule.agentId === agentId) value += 2;
      else if (rule.agentId) return -1;
      if (rule.taskType && rule.taskType === taskType) value += 1;
      else if (rule.taskType) return -1;
      return value;
    };
    const candidates = config.rules
      .map((rule) => ({ rule, score: score(rule) }))
      .filter((item) => item.score >= 0)
      .sort((a, b) => b.score - a.score);
    return candidates[0]?.rule ?? config.defaultRule ?? config.rules[0];
  }
}