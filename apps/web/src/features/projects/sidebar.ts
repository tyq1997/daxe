import type { ProjectDetailDto, ProjectUpdateDto } from './api.ts';

export function escapeProjectText(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[char] ?? char);
}

export function isMilestoneCompleted(item: {
  state?: string | null;
  issueCounts?: { total: number; done: number } | null;
}): boolean {
  if (item.state === 'canceled') return false;
  if (item.state === 'done') return true;
  const total = item.issueCounts?.total ?? 0;
  const done = item.issueCounts?.done ?? 0;
  return total > 0 && done >= total;
}

export function projectMilestoneFilters(project: ProjectDetailDto): string {
  const completed = project.milestones.filter((item) => isMilestoneCompleted(item));
  const pending = project.milestones.filter((item) => !isMilestoneCompleted(item));
  const row = (item: ProjectDetailDto['milestones'][number]): string => `
    <button class="project-side-filter" type="button" data-milestone-filter="${escapeProjectText(item.id)}" aria-pressed="false">
      <span class="project-side-filter__ring" aria-hidden="true" style="--milestone-progress:${Math.min(100, Math.max(0, Number(item.progressPercent) || 0))}%"></span>
      <span class="project-side-filter__name" title="${escapeProjectText(item.name)}">${escapeProjectText(item.name)}</span>
      <span class="project-side-filter__value">${item.progressPercent}% · ${item.issueCounts.done}/${item.issueCounts.total}</span>
    </button>`;
  return `
    <div class="project-side-filters">
      ${pending.map(row).join('')}
      ${completed.length ? `<details class="project-completed-milestones"><summary>已完成 · ${completed.length}</summary>${completed.map(row).join('')}</details>` : ''}
      <button class="project-side-filter" type="button" data-milestone-filter="__none__" aria-pressed="false">
        <span class="project-side-filter__glyph" aria-hidden="true">○</span><span class="project-side-filter__name">无里程碑</span>
      </button>
      <button class="project-side-clear" type="button" data-clear-milestone hidden>清除筛选</button>
    </div>`;
}

export function projectProgressChart(project: ProjectDetailDto, filter = ''): string {
  const milestone = project.milestones.find((item) => item.id === filter);
  const metrics = milestone ?? project;
  const unassigned = filter === '__none__';
  const allocated = unassigned ? project.milestones : [];
  const total = Math.max(0, metrics.issueCounts.total - allocated.reduce((sum, item) => sum + item.issueCounts.total, 0));
  const done = Math.max(0, Math.min(total, metrics.issueCounts.done - allocated.reduce((sum, item) => sum + item.issueCounts.done, 0)));
  const started = Math.max(0, Math.min(total - done, (metrics.startedIssueCount ?? 0) - allocated.reduce((sum, item) => sum + (item.startedIssueCount ?? 0), 0)));
  const waiting = total - done - started;
  const data = [
    { key: 'waiting', label: '未开始', value: waiting },
    { key: 'started', label: '进行中', value: started },
    { key: 'done', label: '已完成', value: done },
  ];
  const percent = total ? Math.round(done / total * 100) : 0;
  return `<div class="project-side-chart" data-project-progress-summary>
    <div class="project-side-chart__head"><span>${escapeProjectText(milestone?.name ?? (unassigned ? '无里程碑' : '项目范围'))} · ${total} 项</span><strong>${percent}%</strong></div>
    <div class="project-side-chart__track" role="img" aria-label="${data.map(({ label, value }) => `${label} ${value}`).join('，')}">
      ${data.filter(({ value }) => value > 0).map(({ key, value }) => `<i class="is-${key}" style="flex-grow:${value}"></i>`).join('')}
    </div>
    <ul class="project-side-chart__legend">${data.map(({ key, label, value }) =>
      `<li><i class="is-${key}" aria-hidden="true"></i><span>${label}</span><b>${value}</b></li>`).join('')}</ul>
    ${total ? '' : '<p class="project-side-muted">暂无可统计的事项</p>'}
    <p class="project-side-chart__note">当前快照 · 历史趋势见下方</p>
  </div>
  <div data-project-history></div>`;
}

/** TAN-11090：摘要按更新 ID 深链，不用文案反查原记录。 */
export function projectActivityHref(projectId: string, updateId: string): string {
  const params = new URLSearchParams({ tab: 'updates', update: updateId });
  return `#/project/${encodeURIComponent(projectId)}?${params}`;
}

export function projectActivitySummary(items: readonly ProjectUpdateDto[], projectId: string): string {
  if (!items.length) {
    return '<p class="project-side-muted">这个项目从未更新过。发布第一条更新后，这里会显示最近动态。</p>';
  }
  return `<ul class="project-side-activity">${items.slice(0, 5).map((item) => `
    <li>
      <span class="project-side-activity__dot" aria-hidden="true"></span>
      <a class="project-side-activity__link" href="${escapeProjectText(projectActivityHref(projectId, item.id))}"
         data-activity-update="${escapeProjectText(item.id)}"
         title="${escapeProjectText(item.body)}">
        <span class="project-side-activity__text">${escapeProjectText(item.body)}</span>
        <small>${escapeProjectText(item.authorName?.trim() || '系统')} · <time datetime="${escapeProjectText(item.createdAt)}">${escapeProjectText(item.createdAt.slice(0, 16).replace('T', ' '))}</time></small>
      </a>
    </li>`).join('')}</ul>`;
}
