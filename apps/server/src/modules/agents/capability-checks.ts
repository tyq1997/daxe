import type { DbHandle } from '../../db/client.ts';
import { checkStatusOf, type AgentMemoryConnections } from '../agent-memory/connections.ts';
import type { MemoryBackend } from '../agent-memory/backend.ts';
import { PatrolExecution } from '../automation-patrol/execution.ts';
import type { AgentView } from './schemas.ts';

const REFRESH_MS = 5 * 60_000;
const RETRY_MS = 60_000;
type Target = Pick<AgentView, 'id' | 'version' | 'enabled' | 'scope' | 'deviceId' | 'adapterType' | 'health'>
  & { platformId?: string | null };
type Catalog = { version: number; at: number; models: string[]; defaultModel?: string };

/** 只读探测与状态快照分开，避免每次 SSE 广播都拉起 CLI 或访问 Daxe Memory。 */
export class AgentCapabilityChecks {
  private readonly execution: PatrolExecution;
  private readonly catalogs = new Map<string, Catalog>();
  private readonly pending = new Map<string, Promise<void>>();
  private readonly workspaces = new Map<string, Promise<void>>();
  private stopped = false;

  constructor(
    db: DbHandle, env: NodeJS.ProcessEnv,
    readonly connections: AgentMemoryConnections,
    private readonly memory: MemoryBackend,
    execution = new PatrolExecution(db, env),
  ) {
    this.execution = execution;
  }

  stop() { this.stopped = true; }

  catalog(id: string, version?: number) {
    const entry = this.catalogs.get(id);
    return entry && entry.version === version && Date.now() - entry.at < 2 * REFRESH_MS ? entry : undefined;
  }

  async refresh(agents: Target[], force = false) {
    // 同工作区只发一次连接检查，模型枚举串行执行，避免同时启动多个原生进程。
    const local = agents.filter(a => a.enabled && a.scope === 'local' && !a.deviceId);
    const checks = local.map(a => this.checkMemory(a.id, force));
    for (const agent of local) {
      if (this.stopped) break;
      if (!(['codex', 'antigravity', 'dsh', 'workbuddy'].includes(agent.adapterType) ||
            agent.platformId === 'grok' || agent.adapterType === 'acp') ||
          ['missing', 'unauthenticated'].includes(agent.health)) continue;
      const cached = this.catalog(agent.id, agent.version);
      if (!force && cached && Date.now() - cached.at < (cached.models.length ? REFRESH_MS : RETRY_MS)) continue;
      const key = JSON.stringify([agent.id, agent.version]);
      let probe = this.pending.get(key);
      if (!probe) {
        probe = this.readModels(agent).finally(() => this.pending.delete(key));
        this.pending.set(key, probe);
      }
      await probe;
    }
    await Promise.all(checks);
  }

  private async readModels({ id, version }: Target) {
    const result: Catalog = { version, at: Date.now(), models: [] };
    try {
      const agent = this.execution.agent(id);
      if (!agent?.enabled || agent.deviceId || agent.scope !== 'local') return;
      const settings = await this.execution.models(agent);
      result.models = [...new Set(settings.models.map(m => m.id.trim()).filter(Boolean))];
      const preferred = [settings.currentModel, settings.defaultModel].find(m => m && result.models.includes(m));
      if (preferred) result.defaultModel = preferred;
    } catch { /* 枚举失败不改动用户的模型设置，稍后重试。 */ }
    if (!this.stopped && (this.catalogs.get(id)?.version ?? 0) <= version) this.catalogs.set(id, result);
  }

  private async checkMemory(id: string, force: boolean) {
    try {
      const view = this.connections.ensure(id);
      if (!view?.configured || view.state !== 'connected' || view.consent !== 'granted') return;
      const { teamId, lastCheck } = view;
      this.connections.assertAllowed({ id, teamId });
      if (!force && lastCheck && Date.now() - Date.parse(lastCheck.at) <
          (lastCheck.status === 'ok' ? REFRESH_MS : RETRY_MS)) return;
      let check = this.workspaces.get(teamId);
      if (!check) {
        check = this.memory.check(teamId).then(() => {}).finally(() => this.workspaces.delete(teamId));
        this.workspaces.set(teamId, check);
      }
      const status = await check.then(() => 'ok' as const, checkStatusOf);
      if (this.stopped) return;
      // 等待期间可能撤回同意、解绑或更换团队。
      this.connections.assertAllowed({ id, teamId });
      this.connections.recordCheck(
        id,
        status,
        status === 'ok' ? (this.memory.status(teamId).message ?? view.workspace) : null,
      );
    } catch { /* 连接失效或已停用时不恢复授权，也不覆盖上一次检查。 */ }
  }
}
