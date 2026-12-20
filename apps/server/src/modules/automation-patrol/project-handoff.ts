import { createHash } from 'node:crypto';
import type { MemoryRecord } from '../agent-memory/backend.ts';
import type { Task } from './contracts.ts';

export function projectRecord(projectId: string, name: string, description: string | null): MemoryRecord {
  const content = [`项目：${name}`, description?.trim() || '项目暂无简介。', '轮巡集成分支：dev'].join('\n');
  return versionedRecord(projectId, '项目基础信息 · ' + name, content);
}

export function deliveryRecord(task: Task): MemoryRecord | undefined {
  if (!['merged', 'done'].includes(task.phase) || !task.head || !task.mergedSha) return;
  const content = [
    `事项：${task.identifier} · ${task.title}`,
    `交付提交：${task.head}`,
    `已确认合入 dev：${task.mergedSha}`,
    `轮巡状态：${task.phase === 'done' ? '已完成收尾' : '已合并，等待收尾'}`,
    ...(task.reviewed?.verdict === 'pass' ? ['验收记录：' + task.reviewed.summary.slice(0, 1200)] : []),
  ].join('\n');
  return versionedRecord(task.issueId, '轮巡交接 · ' + task.identifier, content);
}

function versionedRecord(id: string, title: string, content: string): MemoryRecord {
  const revision = createHash('sha256').update(content).digest('hex');
  return { key: `patrol:${id}:${revision}`, title, content };
}
