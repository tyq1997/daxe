import { compareMergePriority, type MergePriority } from './merge-queue.ts';
/**
 * TAN-11157：轮巡关键路径排序。
 *
 * 轮巡此前只按优先级和创建时间扫描，既不看 blocks 前置，也不知道某个事项
 * 解锁了多少下游。这里把依赖图计算独立成纯函数，供扫描和只读队列接口共用：
 *
 * - 只把未完成（且未归档）的事项当作有效依赖节点；
 * - blocks A→B 与 blocked_by B→A 是同一个有向边，重复关系去重；
 * - 共享后继按事项集合去重，菱形依赖不会重复计数；
 * - 环路用强连通分量定位，环内事项不参与开工，也不会拖住其他事项；
 * - 同优先级下按「关键路径 → 去重下游数 → 等待时间」排序；
 * - 等待超过公平阈值的普通事项提升到同优先级队首，避免长期饿死。
 */
export interface PatrolQueueIssue {
  id: string;
  identifier: string;
  title: string;
  projectId: string;
  state: string;
  priority: string;
  createdAt: string;
  archivedAt: string | null;
}

export interface PatrolQueueRelation {
  type: string;
  issueId: string;
  relatedIssueId: string;
}

export interface PatrolQueueBlocker {
  id: string;
  identifier: string;
  state: string;
}

export interface PatrolQueueEntry {
  issue: PatrolQueueIssue;
  /** 前置全部完成、不在环内且仍可执行。 */
  executable: boolean;
  /** 直接未完成前置，用于输出阻塞前置编号。 */
  blockers: PatrolQueueBlocker[];
  /** 去重后的未完成下游事项数。 */
  downstream: number;
  /** 最长剩余路径（边数），只经过可继续推进的未完成事项。 */
  criticalPath: number;
  waitingMs: number;
  /** 等待时间达到公平阈值，本轮提升到同优先级队首。 */
  aged: boolean;
  reason: string;
  /** 环路成员的 identifier；仅在 executable=false 且命中环路时出现。 */
  cycle?: string[];
}

export interface PatrolQueuePlan {
  executable: PatrolQueueEntry[];
  waiting: PatrolQueueEntry[];
  /** executable 在前、waiting 在后，供扫描直接按序消费。 */
  entries: PatrolQueueEntry[];
  cycles: string[][];
  byId: Map<string, PatrolQueueEntry>;
}

export interface PatrolQueueInput {
  /** 团队全部事项（包含轮巡范围外的事项，跨项目前置也要参与判断）。 */
  issues: PatrolQueueIssue[];
  /** 当前轮巡范围；不在范围内的事项不进入队列输出，但仍参与依赖图计算。 */
  scopedIssueIds: Iterable<string>;
  relations: PatrolQueueRelation[];
  terminalStates: Iterable<string>;
  now: Date;
  /** 公平阈值，默认 72 小时。 */
  fairnessMs?: number;
}

const defaultFairnessMs = 72 * 60 * 60_000;

/** 与轮巡 SQL 的历史优先级口径保持一致：none 与 low 同档。 */
export function patrolPriorityRank(priority: string): number {
  if (priority === 'urgent') return 0;
  if (priority === 'high') return 1;
  if (priority === 'medium') return 2;
  return 3;
}

function waitText(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes} 分钟`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} 小时`;
  return `${Math.floor(hours / 24)} 天`;
}

function compareEntries(a: PatrolQueueEntry, b: PatrolQueueEntry): number {
  const priority = patrolPriorityRank(a.issue.priority) - patrolPriorityRank(b.issue.priority);
  if (priority !== 0) return priority;
  // 公平优先只压过关键路径和影响范围，不跨用户优先级。
  if (a.aged !== b.aged) return a.aged ? -1 : 1;
  if (a.criticalPath !== b.criticalPath) return b.criticalPath - a.criticalPath;
  if (a.downstream !== b.downstream) return b.downstream - a.downstream;
  if (a.waitingMs !== b.waitingMs) return b.waitingMs - a.waitingMs;
  return (
    a.issue.identifier.localeCompare(b.issue.identifier) || a.issue.id.localeCompare(b.issue.id)
  );
}

/**
 * 计算 SCC 使用迭代版 Kosaraju，避免长链依赖在递归 DFS 下爆栈。
 * 返回的环成员按 identifier 排序，便于日志稳定对照。
 */
function findCycles(
  nodes: string[],
  edges: ReadonlyMap<string, string[]>,
  byId: ReadonlyMap<string, PatrolQueueIssue>,
) {
  const visited = new Set<string>();
  const finish: string[] = [];
  for (const start of nodes) {
    if (visited.has(start)) continue;
    visited.add(start);
    const stack: Array<{ id: string; index: number }> = [{ id: start, index: 0 }];
    while (stack.length > 0) {
      const top = stack[stack.length - 1]!;
      const children = edges.get(top.id) ?? [];
      const next = children[top.index];
      if (next === undefined) {
        finish.push(top.id);
        stack.pop();
        continue;
      }
      top.index += 1;
      if (!visited.has(next)) {
        visited.add(next);
        stack.push({ id: next, index: 0 });
      }
    }
  }

  const reverse = new Map<string, string[]>(nodes.map((id) => [id, []]));
  for (const id of nodes) {
    for (const next of edges.get(id) ?? []) reverse.get(next)?.push(id);
  }

  const assigned = new Set<string>();
  const cycles: string[][] = [];
  for (let index = finish.length - 1; index >= 0; index -= 1) {
    const start = finish[index]!;
    if (assigned.has(start)) continue;
    const component: string[] = [];
    const stack = [start];
    assigned.add(start);
    while (stack.length > 0) {
      const id = stack.pop()!;
      component.push(id);
      for (const next of reverse.get(id) ?? []) {
        if (assigned.has(next)) continue;
        assigned.add(next);
        stack.push(next);
      }
    }
    const selfLoop = (edges.get(component[0]!) ?? []).includes(component[0]!);
    if (component.length > 1 || selfLoop) {
      component.sort((a, b) => byId.get(a)!.identifier.localeCompare(byId.get(b)!.identifier));
      cycles.push(component);
    }
  }
  cycles.sort((a, b) =>
    (byId.get(a[0]!)?.identifier ?? '').localeCompare(byId.get(b[0]!)?.identifier ?? ''),
  );
  return cycles;
}

/**
 * Kahn 拓扑排序。环内节点已提前剔除，正常不会残留；若历史数据仍有残留，
 * 只按 identifier 顺序追加，不能让调度因为一张坏图整体停摆。
 */
function topologicalOrder(nodes: string[], edges: ReadonlyMap<string, string[]>): string[] {
  const indegree = new Map<string, number>(nodes.map((id) => [id, 0]));
  for (const id of nodes) {
    for (const next of edges.get(id) ?? []) indegree.set(next, (indegree.get(next) ?? 0) + 1);
  }
  const ready = nodes.filter((id) => indegree.get(id) === 0).sort();
  const order: string[] = [];
  while (ready.length > 0) {
    const id = ready.shift()!;
    order.push(id);
    for (const next of edges.get(id) ?? []) {
      const remaining = (indegree.get(next) ?? 0) - 1;
      indegree.set(next, remaining);
      if (remaining === 0) ready.push(next);
    }
  }
  if (order.length !== nodes.length) {
    const seen = new Set(order);
    order.push(...nodes.filter((id) => !seen.has(id)).sort());
  }
  return order;
}

export function planPatrolQueue(input: PatrolQueueInput): PatrolQueuePlan {
  const byId = new Map(input.issues.map((issue) => [issue.id, issue]));
  const terminal = new Set(input.terminalStates);
  const scoped = new Set(input.scopedIssueIds);
  const now = input.now.getTime();
  const fairnessMs = input.fairnessMs ?? defaultFairnessMs;

  const active = (id: string): boolean => {
    const issue = byId.get(id);
    return Boolean(issue && !issue.archivedAt && !terminal.has(issue.state));
  };

  // 归一化并去重所有阻塞边：blocker → blocked。
  const out = new Map<string, Set<string>>();
  const incoming = new Map<string, Set<string>>();
  for (const relation of input.relations) {
    let blocker: string;
    let blocked: string;
    if (relation.type === 'blocks') {
      blocker = relation.issueId;
      blocked = relation.relatedIssueId;
    } else if (relation.type === 'blocked_by') {
      blocker = relation.relatedIssueId;
      blocked = relation.issueId;
    } else {
      continue;
    }
    if (blocker === blocked || !byId.has(blocker) || !byId.has(blocked)) continue;
    const children = out.get(blocker) ?? new Set<string>();
    children.add(blocked);
    out.set(blocker, children);
    const parents = incoming.get(blocked) ?? new Set<string>();
    parents.add(blocker);
    incoming.set(blocked, parents);
  }

  const nodes = input.issues
    .filter((issue) => active(issue.id))
    .map((issue) => issue.id)
    .sort();
  const activeEdges = new Map<string, string[]>(
    nodes.map((id) => [id, [...(out.get(id) ?? [])].filter((next) => active(next)).sort()]),
  );
  const cycles = findCycles(nodes, activeEdges, byId);
  const cycleNodes = new Set(cycles.flat());
  const cyclicIds = new Map<string, string[]>(
    cycles.flatMap((cycle) => cycle.map((id) => [id, cycle]) as Array<[string, string[]]>),
  );

  // 环内事项永远不会解锁，不参与关键路径和影响范围计算。
  const schedulable = nodes.filter((id) => !cycleNodes.has(id));
  const schedulableSet = new Set(schedulable);
  const dag = new Map<string, string[]>(
    schedulable.map((id) => [
      id,
      (activeEdges.get(id) ?? []).filter((next) => schedulableSet.has(next)),
    ]),
  );
  const order = topologicalOrder(schedulable, dag);
  const downstream = new Map<string, Set<string>>();
  const critical = new Map<string, number>();
  for (const id of [...order].reverse()) {
    const reachable = new Set<string>();
    let longest = 0;
    for (const next of dag.get(id) ?? []) {
      reachable.add(next);
      for (const item of downstream.get(next) ?? []) reachable.add(item);
      longest = Math.max(longest, 1 + (critical.get(next) ?? 0));
    }
    downstream.set(id, reachable);
    critical.set(id, longest);
  }

  const entries: PatrolQueueEntry[] = [];
  for (const issue of input.issues) {
    if (!scoped.has(issue.id) || !active(issue.id)) continue;
    const blockers = [...(incoming.get(issue.id) ?? [])]
      .filter((id) => active(id))
      .map((id) => byId.get(id)!)
      .sort((a, b) => a.identifier.localeCompare(b.identifier))
      .map(({ id, identifier, state }) => ({ id, identifier, state }));
    const cycle = cyclicIds.get(issue.id);
    const executable = !cycle && blockers.length === 0;
    const waitingMs = Math.max(0, now - Date.parse(issue.createdAt));
    const aged = executable && waitingMs >= fairnessMs;
    const path = critical.get(issue.id) ?? 0;
    const impact = downstream.get(issue.id)?.size ?? 0;
    let reason: string;
    if (cycle) {
      reason = `依赖环路：${cycle.map((id) => byId.get(id)?.identifier ?? id).join(' → ')}`;
    } else if (blockers.length > 0) {
      reason = `前置未完成：${blockers.map((blocker) => `${blocker.identifier}（${blocker.state}）`).join('、')}`;
    } else if (aged) {
      reason = `等待 ${waitText(waitingMs)}，公平轮转优先；关键路径 ${path}，去重下游 ${impact}`;
    } else {
      reason = `关键路径 ${path}，去重下游 ${impact}，已等待 ${waitText(waitingMs)}`;
    }
    entries.push({
      issue,
      executable,
      blockers,
      downstream: impact,
      criticalPath: path,
      waitingMs,
      aged,
      reason,
      ...(cycle ? { cycle: cycle.map((id) => byId.get(id)?.identifier ?? id) } : {}),
    });
  }

  const executable = entries.filter((entry) => entry.executable).sort(compareEntries);
  const waiting = entries
    .filter((entry) => !entry.executable)
    .sort((a, b) => {
      const priority = patrolPriorityRank(a.issue.priority) - patrolPriorityRank(b.issue.priority);
      if (priority !== 0) return priority;
      if (a.waitingMs !== b.waitingMs) return b.waitingMs - a.waitingMs;
      return (
        a.issue.identifier.localeCompare(b.issue.identifier) || a.issue.id.localeCompare(b.issue.id)
      );
    });
  return {
    executable,
    waiting,
    entries: [...executable, ...waiting],
    cycles: cycles.map((cycle) => cycle.map((id) => byId.get(id)?.identifier ?? id)),
    byId: new Map(entries.map((entry) => [entry.issue.id, entry])),
  };
}

/** 需要收尾（等待审核/审核中/已通过待合并/已合并）的阶段：这些比新开工的优先扫描。 */
export const FINISHING_PHASES: readonly string[] = ['awaiting_review', 'reviewing', 'approved', 'merged'];

/**
 * 扫描顺序：已有交付、正在审核或待合并的事项排在前面（合并优先），其余按依赖计划顺序。
 * 合并验证与 dev 前进是竞态：交付在队列里等得越久，越容易在轮到合并时撞上别的提交。
 */
export function orderScanIssues<T extends { id: string }>(
  issues: readonly T[],
  rank: ReadonlyMap<string, number>,
  phaseOf: (issueId: string) => string | undefined,
  priorities?: ReadonlyMap<string, MergePriority>,
): T[] {
  const finishing = (id: string) => {
    const phase = phaseOf(id);
    return phase !== undefined && FINISHING_PHASES.includes(phase);
  };
  return [...issues].sort((a, b) => {
    const fa = finishing(a.id) ? 0 : 1;
    const fb = finishing(b.id) ? 0 : 1;
    if (fa !== fb) return fa - fb;
    if (!fa && priorities) {
      const diff = compareMergePriority(priorities.get(a.id), priorities.get(b.id));
      if (diff) return diff;
    }
    return (
      (rank.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b.id) ?? Number.MAX_SAFE_INTEGER)
    );
  });
}
