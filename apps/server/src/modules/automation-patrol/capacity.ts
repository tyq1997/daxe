import { randomUUID } from 'node:crypto';
import { sampleHost, type HostResources } from '@daex/device-agent/resources';
import type { DbHandle } from '../../db/client.ts';

export type Sample = HostResources & { at: number };
export type Metrics = (device: string, now: number) => Sample | undefined;
export type Freshness = 'fresh' | 'stale' | 'unknown';

const costs = {
  light: { memory: 768, cpu: 0.5, io: 0.25 },
  code: { memory: 1536, cpu: 1, io: 0.5 },
  build: { memory: 3072, cpu: 2, io: 2 },
  hardware: { memory: 2048, cpu: 2, io: 2 },
};
export type Workload = keyof typeof costs;
export type Request = {
  issue: string;
  team: string;
  agent: string;
  device: string;
  account: string;
  role: 'dispatch' | 'execute';
  workload: Workload;
  automatic: boolean;
  teamLimit?: number;
  /** 该设备自己的手动并发上限（settings.capacity.devices[device]），缺省回退 teamLimit。 */
  deviceLimit?: number;
  agentLimit?: number;
};
export type CapacityView = {
  device: string;
  automatic: boolean;
  used: number;
  deviceUsed: number;
  effectiveLimit: number | null;
  deviceLimit: number | null;
  cpuPercent?: number;
  availableGB?: number;
  sampledAt: number | null;
  fresh: boolean;
  freshness: Freshness;
  adjustedAt: number;
  reason: string;
  deviceReason: string;
  dispatch: number;
  execute: number;
  duplicate: boolean;
};

type Lease = Pick<Request, 'issue' | 'team' | 'agent' | 'device' | 'account' | 'role' | 'workload'>;
// Native sessions may survive the coordinator. Keep their reservation until
// restart recovery has inspected the session and moved it out of the running phase.
export const ACTIVE_SESSION_LEASE_SQL = `EXISTS (SELECT 1 FROM automation_patrol_tasks t
  WHERE t.issue_id=patrol_capacity_leases.issue AND t.phase IN ('working','reviewing')
    AND coalesce(json_extract(t.data,'$.activity.sessionId'),json_extract(t.data,'$.session.id')) IS NOT NULL)`;
const activeSession = ACTIVE_SESSION_LEASE_SQL;
const defaults = {
  windowMs: 15_000,
  cooldownMs: 60_000,
  staleMs: 30_000,
  leaseMs: 90_000,
  reserveMiB: 2048,
  healthyWindows: 3,
  globalLimit: Infinity,
  accountLimit: Infinity,
  /**
   * 忽略物理资源折算：只看人工上限与硬上限。
   * 供「并发由用户手动设置、性能检测仅作参考」的显式档位使用。
   */
  ignoreResources: false,
};

type State = {
  limit: number;
  initialized: boolean;
  changed: number;
  window: number;
  good: number;
  completed: number;
  lastRate: number;
  baselineRate: number;
  backlog: boolean;
  cooldown: number;
  reason: string;
  lastBuildMs?: number;
};

export class CapacityWait extends Error {}

export class PatrolCapacity {
  private states = new Map<string, State>();
  private local?: Sample;
  private readonly db: DbHandle['sqlite'];
  private readonly metrics: Metrics;
  readonly policy: typeof defaults;

  constructor(db: DbHandle['sqlite'], metrics?: Metrics, options: Partial<typeof defaults> = {}) {
    this.db = db;
    this.policy = { ...defaults, ...options };
    this.metrics = metrics ?? ((device, now) => {
      if (device === 'local') {
        if (this.local && now - this.local.at < 2000) return this.local;
        const sample = sampleHost();
        this.local = sample && { ...sample, at: now };
        return this.local;
      }
      const row = this.db.prepare(`SELECT resource_sample AS sample FROM device_leases WHERE device_id=?
        AND state='connected' AND expires_at>? AND json_extract(resource_sample,'$.connection')=connection_id`)
        .get(device, new Date(now).toISOString()) as { sample: string } | undefined;
      return row && JSON.parse(row.sample) as Sample;
    });
  }

  pressure(device: string, now: number, reason: string) {
    const existing = this.states.get(device);
    if (!existing) {
      this.states.set(device, {
        limit: 1,
        initialized: false,
        changed: now,
        window: now,
        good: 0,
        completed: 0,
        lastRate: 0,
        baselineRate: 0,
        backlog: false,
        cooldown: now + this.policy.cooldownMs,
        reason,
      });
      return;
    }
    if (now >= existing.cooldown) {
      existing.limit = Math.max(1, Math.floor(existing.limit / 2));
      existing.changed = now;
    }
    Object.assign(existing, { reason, good: 0, baselineRate: 0, cooldown: now + this.policy.cooldownMs });
  }

  private assess(r: Request, now: number, admission: boolean): CapacityView {
    const rows = this.db.prepare(`SELECT * FROM patrol_capacity_leases WHERE expires>? OR ${activeSession}`).all(now) as Lease[];
    const local = rows.filter(x => x.device === r.device);
    const used = local.length;
    const sample = this.metrics(r.device, now);
    const freshness: Freshness = !sample
      ? 'unknown'
      : now >= sample.at && now - sample.at <= this.policy.staleMs
        ? 'fresh'
        : 'stale';
    const freshSample = freshness === 'fresh' ? sample : undefined;
    const initial = freshSample
      ? Math.min(3, Math.max(1, Math.floor((freshSample.freeMiB - this.policy.reserveMiB) / 4096)),
        Math.max(1, Math.floor(freshSample.cores / 4)))
      : 1;
    let state = this.states.get(r.device);
    if (!state) {
      state = {
        limit: initial,
        initialized: Boolean(freshSample),
        changed: now,
        window: now,
        good: 0,
        completed: 0,
        lastRate: 0,
        baselineRate: 0,
        backlog: false,
        cooldown: 0,
        reason: freshSample ? '按设备配置初始化' : '保守启动',
      };
      this.states.set(r.device, state);
    } else if (freshSample && !state.initialized && now >= state.cooldown) {
      state.limit = initial;
      state.initialized = true;
      state.changed = now;
      state.reason = '按设备配置初始化';
    }

    const deviceHardLimits: [number, string][] = [
      [this.policy.globalLimit - rows.length, '全局上限'],
      [(r.teamLimit ?? Infinity) - rows.filter(x => x.team === r.team).length, '团队硬上限'],
    ];
    if (!r.automatic) {
      deviceHardLimits.push([(r.deviceLimit ?? r.teamLimit ?? 1) - used, '手动上限']);
    }
    const hardLimits: [number, string][] = [
      ...deviceHardLimits,
      [(r.agentLimit ?? Infinity) - rows.filter(x => x.agent === r.agent).length, '智能体上限'],
      [this.policy.accountLimit - rows.filter(x => x.account === r.account).length, '共享账号上限'],
    ];
    const [hardRemaining, hardReason] = [...hardLimits].sort((a, b) => a[0] - b[0])[0]!;
    const [deviceHardRemaining, deviceHardReason] = [...deviceHardLimits].sort((a, b) => a[0] - b[0])[0]!;

    const laneUsed = local.filter(x => x.team === r.team && x.agent === r.agent && x.account === r.account).length;
    const dispatch = local.filter(x => x.role === 'dispatch').length;
    const execute = local.filter(x => x.role === 'execute').length;
    const duplicate = rows.some(x => x.issue === r.issue);

    if (!freshSample) {
      const unknownReason = freshness === 'stale'
        ? (r.device === 'local' ? '本机指标已过期' : '远端指标已过期')
        : (r.device === 'local' ? '本机指标未知' : '远端指标未知');
      if (hardRemaining <= 0) {
        return {
          device: r.device,
          automatic: r.automatic,
          used: laneUsed,
          deviceUsed: used,
          effectiveLimit: Math.max(0, laneUsed + hardRemaining),
          deviceLimit: deviceHardRemaining <= 0 ? Math.max(0, used + deviceHardRemaining) : null,
          sampledAt: sample?.at ?? null,
          fresh: false,
          freshness,
          adjustedAt: state.changed,
          reason: hardReason,
          deviceReason: deviceHardRemaining <= 0 ? deviceHardReason : unknownReason,
          dispatch,
          execute,
          duplicate,
        };
      }
      if (!r.automatic || (r.device === 'local' && r.workload === 'light')) {
        const conservativeReason = freshness === 'stale' ? '本机采样已过期，保守启动' : '本机探测失败，保守启动';
        // 手动模式下并发以人工上限为准（含远端无硬件指标的外部智能体）：探测不到资源只是「指标未知」，
        // 不能因此返回上限未知或把并发压到 0/1 路，否则用户设置的额度会被检测结果推翻。
        const conservative: [number, string][] = r.automatic ? [[1 - used, conservativeReason]] : [];
        const limits: [number, string][] = [
          ...hardLimits,
          ...conservative,
          ...(r.automatic ? [[state.limit - used, state.reason] as [number, string]] : []),
        ];
        const deviceLimits: [number, string][] = [
          ...deviceHardLimits,
          ...conservative,
          ...(r.automatic ? [[state.limit - used, state.reason] as [number, string]] : []),
        ];
        const [remaining, reason] = limits.sort((a, b) => a[0] - b[0])[0]!;
        const [deviceRemaining, deviceReason] = deviceLimits.sort((a, b) => a[0] - b[0])[0]!;
        return {
          device: r.device,
          automatic: r.automatic,
          used: laneUsed,
          deviceUsed: used,
          effectiveLimit: Math.max(0, laneUsed + remaining),
          deviceLimit: Math.max(0, used + deviceRemaining),
          sampledAt: sample?.at ?? null,
          fresh: false,
          freshness,
          adjustedAt: state.changed,
          reason,
          deviceReason,
          dispatch,
          execute,
          duplicate,
        };
      }
      return {
        device: r.device,
        automatic: r.automatic,
        used: laneUsed,
        deviceUsed: used,
        effectiveLimit: null,
        deviceLimit: null,
        sampledAt: sample?.at ?? null,
        fresh: false,
        freshness,
        adjustedAt: state.changed,
        reason: unknownReason,
        deviceReason: unknownReason,
        dispatch,
        execute,
        duplicate,
      };
    }

    const cost = costs[r.workload];
    const reserve = Math.min(this.policy.reserveMiB, freshSample.totalMiB * 0.25);
    const remainingFor = (budget: number, kind: keyof typeof cost) =>
      Math.floor((budget - local.reduce((sum, x) => sum + costs[x.workload][kind], 0)) / cost[kind]);
    const free = Math.min(
      remainingFor(freshSample.freeMiB - reserve, 'memory'),
      remainingFor(Math.max(1, freshSample.cores - 1), 'cpu'),
      remainingFor(Math.max(2, freshSample.cores / 2), 'io'),
    );
    let physical = Math.max(0, used + free);
    let resourceReason = '设备 CPU、内存或 I/O 余量';
    // 手动档位：并发数量以人工设置为准，性能检测只作展示、不参与名额折算；
    // 否则 8 核/4GB 可用时物理余量会把人工设的额度重新压回 0~3 路（界面上显示 1/0）。
    // 自动档位仍按资源余量折算。
    if (this.policy.ignoreResources || !r.automatic) {
      physical = Number.POSITIVE_INFINITY;
      resourceReason = '按人工上限，忽略资源折算';
    } else if (freshSample.busy > 0.9) {
      resourceReason = 'CPU 繁忙';
      physical = used;
      if (admission) this.pressure(r.device, now, 'CPU 繁忙');
    }

    if (admission && now - state.window >= this.policy.windowMs) {
      const rate = state.completed / (now - state.window);
      state.good = freshSample.busy < 0.75 && state.backlog && physical > state.limit &&
        rate > 0 && rate >= state.lastRate * 0.95 && now >= state.cooldown ? state.good + 1 : 0;
      if (state.good >= this.policy.healthyWindows && rate > state.baselineRate) {
        state.baselineRate = rate;
        state.limit++;
        Object.assign(state, { good: 0, changed: now, cooldown: now + this.policy.cooldownMs, reason: '持续积压且吞吐改善' });
      }
      Object.assign(state, { window: now, lastRate: rate, completed: 0, backlog: false });
    }

    const limits: [number, string][] = [
      ...hardLimits,
      [physical - used, resourceReason],
      ...(r.automatic ? [[state.limit - used, state.reason] as [number, string]] : []),
    ];
    const deviceLimits: [number, string][] = [
      ...deviceHardLimits,
      [physical - used, resourceReason],
      ...(r.automatic ? [[state.limit - used, state.reason] as [number, string]] : []),
    ];
    const [remaining, reason] = limits.sort((a, b) => a[0] - b[0])[0]!;
    const [deviceRemaining, deviceReason] = deviceLimits.sort((a, b) => a[0] - b[0])[0]!;
    if (admission && remaining <= 0 && r.automatic && reason === state.reason) state.backlog = true;
    return {
      device: r.device,
      automatic: r.automatic,
      used: laneUsed,
      deviceUsed: used,
      effectiveLimit: Math.max(0, laneUsed + remaining),
      deviceLimit: Math.max(0, used + deviceRemaining),
      cpuPercent: Math.round(freshSample.busy * 100),
      availableGB: Number((freshSample.freeMiB / 1024).toFixed(1)),
      sampledAt: freshSample.at,
      fresh: true,
      freshness: 'fresh',
      adjustedAt: state.changed,
      reason,
      deviceReason,
      dispatch,
      execute,
      duplicate,
    };
  }

  view(request: Request, now: number): CapacityView {
    return this.assess(request, now, false);
  }

  acquire(r: Request, now: number) {
    return this.db.transaction(() => {
      this.db.prepare(`DELETE FROM patrol_capacity_leases WHERE expires<=? AND NOT ${activeSession}`).run(now);
      const view = this.assess(r, now, true);
      if (view.duplicate || view.effectiveLimit === null || view.used >= view.effectiveLimit) {
        const limitLabel = view.effectiveLimit === null ? '未知' : String(view.effectiveLimit);
        throw new CapacityWait(view.duplicate
          ? '事项已有运行租约'
          : [view.device, r.agent, view.reason, view.used + '/' + limitLabel].join(' · '));
      }
      const token = randomUUID();
      this.db.prepare('INSERT INTO patrol_capacity_leases VALUES (?,?,?,?,?,?,?,?,?)')
        .run(r.issue, token, r.team, r.agent, r.account, r.device, r.role, r.workload, now + this.policy.leaseMs);
      return token;
    }).immediate();
  }

  renew(token: string, now: number) {
    // A delayed timer can miss the lease deadline while a native turn keeps
    // running. Renew only the exact reservation acquire() still protects.
    return this.db.prepare(`UPDATE patrol_capacity_leases SET expires=? WHERE token=? AND (expires>? OR ${activeSession})`)
      .run(now + this.policy.leaseMs, token, now).changes === 1;
  }

  release(token: string, device: string, completed: boolean, buildMs?: number, now = Date.now()) {
    if (!this.db.prepare('DELETE FROM patrol_capacity_leases WHERE token=?').run(token).changes) return;
    const state = this.states.get(device);
    if (!state || !completed) return;
    state.completed++;
    if (buildMs !== undefined) {
      if (state.lastBuildMs && buildMs > 1.4 * state.lastBuildMs) this.pressure(device, now, '构建变慢');
      state.lastBuildMs = buildMs;
    }
  }
}
