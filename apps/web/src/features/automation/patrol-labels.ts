import type { PatrolTask } from './patrol-api.ts';

export const PATROL_PHASE_LABEL: Record<string, string> = {
  ready: '待派发', working: '执行中', awaiting_review: '准备审核', reviewing: '评审中',
  rework: '待返修', approved: '待合并', merged: '待收尾', done: '已完成', blocked: '阻塞',
};

export function patrolPhaseLabel(phase: string): string {
  return PATROL_PHASE_LABEL[phase] ?? phase;
}

export function patrolTaskStatusLabel(task: Pick<PatrolTask, 'phase' | 'automaticRecovery' | 'mergeRepairing' | 'mergeRepairPending' | 'capacityWait' | 'remotePending'>): string {
  if (task.phase === 'working' && task.remotePending) return '待远端领取';
  if (task.capacityWait) return '等待并发名额';
  if (task.phase === 'blocked' && task.automaticRecovery) return '自动恢复中';
  if (task.mergeRepairing) return '返修中';
  if (task.phase === 'approved' && task.mergeRepairPending) return '待合并返修';
  return patrolPhaseLabel(task.phase);
}
