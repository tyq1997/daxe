import { createApiClient } from '../../lib/api.ts';
import { ProjectsApi, type ProjectDto } from '../projects/api.ts';
import {
  InitiativesApi,
  type CreateInitiativeBody,
  type InitiativeDto,
  type UpdateInitiativeBody,
} from './api.ts';

const STATE_LABELS: Record<string, string> = {
  planned: '计划中',
  in_progress: '进行中',
  completed: '已完成',
  canceled: '已取消',
};

function esc(value: unknown): string {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function stateLabel(state: string): string {
  return STATE_LABELS[state] ?? state;
}

function dateOnly(value: string | null): string {
  return value ? value.slice(0, 10) : '—';
}

function toIso(value: string): string | null {
  if (!value) return null;
  return new Date(`${value}T00:00:00.000Z`).toISOString();
}

function progressBar(percent: number, label = true): string {
  const safe = Math.max(0, Math.min(100, Math.round(percent)));
  return `<div class="initiative-progress"><div class="initiative-progress__track"><i style="width:${safe}%"></i></div>${label ? `<span>${safe}%</span>` : ''}</div>`;
}

interface EditorOptions {
  api: InitiativesApi;
  projects: ProjectDto[];
  teams: Array<{ id: string; name: string }>;
  members: Array<{ id: string; name: string }>;
  initiatives: InitiativeDto[];
  current?: InitiativeDto;
  onDone: () => void;
}

function editorMarkup(options: EditorOptions): string {
  const item = options.current;
  const selectedProjects = new Set(item?.projects.map((project) => project.id) ?? []);
  const selectedTeams = new Set(item?.teamIds ?? []);
  const projectOptions = options.projects
    .map(
      (project) =>
        `<option value="${esc(project.id)}" ${selectedProjects.has(project.id) ? 'selected' : ''}>${esc(project.name)}</option>`,
    )
    .join('');
  const teamOptions = options.teams
    .map(
      (team) =>
        `<option value="${esc(team.id)}" ${selectedTeams.has(team.id) ? 'selected' : ''}>${esc(team.name)}</option>`,
    )
    .join('');
  const ownerOptions = options.members
    .map(
      (member) =>
        `<option value="${esc(member.id)}" ${member.id === item?.ownerId ? 'selected' : ''}>${esc(member.name)}</option>`,
    )
    .join('');
  const parentOptions = options.initiatives
    .filter((candidate) => candidate.id !== item?.id && !candidate.archivedAt)
    .map(
      (candidate) =>
        `<option value="${esc(candidate.id)}" ${candidate.id === item?.parentId ? 'selected' : ''}>${esc(candidate.name)}</option>`,
    )
    .join('');
  return `
    <form class="initiative-editor" data-initiative-form>
      <div class="initiative-editor__grid">
        <label>名称 <input name="name" required maxlength="120" value="${esc(item?.name ?? '')}"></label>
        <label>状态 <select name="state">${['planned', 'in_progress', 'completed', 'canceled']
          .map((state) => `<option value="${state}" ${item?.state === state ? 'selected' : ''}>${stateLabel(state)}</option>`)
          .join('')}</select></label>
        <label>负责人 <select name="ownerId"><option value="">未指定</option>${ownerOptions}</select></label>
        <label>可见范围 <select name="visibility"><option value="workspace" ${item?.visibility !== 'teams' ? 'selected' : ''}>工作区</option><option value="teams" ${item?.visibility === 'teams' ? 'selected' : ''}>限定团队</option></select></label>
        <label>开始日期 <input type="date" name="startAt" value="${dateOnly(item?.startAt ?? null) === '—' ? '' : dateOnly(item?.startAt ?? null)}"></label>
        <label>目标日期 <input type="date" name="targetAt" value="${dateOnly(item?.targetAt ?? null) === '—' ? '' : dateOnly(item?.targetAt ?? null)}"></label>
        <label>父计划 <select name="parentId"><option value="">无（顶层计划）</option>${parentOptions}</select></label>
      </div>
      <label class="initiative-editor__wide">说明 <textarea name="description" rows="2" maxlength="10000">${esc(item?.description ?? '')}</textarea></label>
      <div class="initiative-editor__grid">
        <label>关联项目（可多选）<select name="projectIds" multiple size="5">${projectOptions}</select></label>
        <label>可见团队（可多选，限定团队时必填）<select name="teamIds" multiple size="5">${teamOptions}</select></label>
      </div>
      <div class="initiative-editor__actions">
        <button type="submit" class="initiative-primary">${item ? '保存计划' : '创建计划'}</button>
        <button type="button" class="initiative-secondary" data-initiative-cancel>取消</button>
        <span class="initiative-form-error" data-initiative-error role="alert"></span>
      </div>
    </form>`;
}

async function loadEditorOptions(
  api: InitiativesApi,
): Promise<{ projects: ProjectDto[]; teams: Array<{ id: string; name: string }>; members: Array<{ id: string; name: string }>; initiatives: InitiativeDto[] }> {
  const [projects, initiatives, teamsResult] = await Promise.all([
    new ProjectsApi().list().catch(() => [] as ProjectDto[]),
    api.list({ includeArchived: true }).catch(() => [] as InitiativeDto[]),
    createApiClient()
      .get<{ items?: Array<{ id: string; name: string }> }>('/api/teams')
      .catch(() => ({ items: [] as Array<{ id: string; name: string }> })),
  ]);
  const teams = teamsResult.items ?? [];
  const memberLists = await Promise.all(
    teams.map((team) =>
      createApiClient()
        .get<{ items?: Array<{ userId?: string; id?: string; name?: string }> }>(
          `/api/teams/${encodeURIComponent(team.id)}/members`,
        )
        .then((body) => body.items ?? [])
        .catch(() => []),
    ),
  );
  const members = new Map<string, string>();
  for (const list of memberLists) {
    for (const member of list) {
      const id = member.userId ?? member.id;
      if (id && member.name) members.set(id, member.name);
    }
  }
  return {
    projects,
    teams,
    members: [...members].map(([id, name]) => ({ id, name })),
    initiatives,
  };
}

function bindEditor(
  host: HTMLElement,
  options: EditorOptions,
): void {
  const form = host.querySelector<HTMLFormElement>('[data-initiative-form]');
  if (!form) return;
  form.querySelector('[data-initiative-cancel]')?.addEventListener('click', () => {
    form.remove();
  });
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const data = new FormData(form);
    const value = (key: string): string => String(data.get(key) ?? '');
    const body = {
      name: value('name').trim(),
      description: value('description'),
      state: value('state'),
      ownerId: value('ownerId') || null,
      visibility: value('visibility'),
      parentId: value('parentId') || null,
      projectIds: data.getAll('projectIds').map(String),
      teamIds: data.getAll('teamIds').map(String),
      startAt: toIso(value('startAt')),
      targetAt: toIso(value('targetAt')),
    } as CreateInitiativeBody & UpdateInitiativeBody;
    const error = form.querySelector<HTMLElement>('[data-initiative-error]');
    const submit = form.querySelector<HTMLButtonElement>('button[type="submit"]');
    if (submit) submit.disabled = true;
    const request = options.current
      ? options.api.update(options.current.id, { ...body, version: options.current.version })
      : options.api.create(body);
    void request
      .then(() => options.onDone())
      .catch((reason: unknown) => {
        if (error) error.textContent = reason instanceof Error ? reason.message : '保存失败';
        if (submit) submit.disabled = false;
      });
  });
}

/** 计划组合列表：所有数据来自 /api/initiatives 与真实项目 API。 */
export async function mountInitiatives(host: HTMLElement, api = new InitiativesApi()): Promise<void> {
  host.classList.add('initiatives-page');
  host.innerHTML = '<div class="initiative-loading">加载计划…</div>';
  try {
    const [items, options] = await Promise.all([api.list(), loadEditorOptions(api)]);
    let includeArchived = false;
    let query = '';
    let state = 'all';

    const render = (): void => {
      const filtered = items.filter((item) => {
        if (state !== 'all' && item.state !== state) return false;
        if (query && !`${item.name} ${item.description ?? ''}`.toLowerCase().includes(query)) return false;
        return true;
      });
      host.innerHTML = `
        <section class="initiative-page">
          <header class="initiative-head">
            <div><h1>计划</h1><p>${items.length} 个计划 · 工作区组合视图</p></div>
            <button type="button" class="initiative-primary" data-initiative-new>新建计划</button>
          </header>
          <div class="initiative-toolbar">
            <input type="search" placeholder="搜索计划…" aria-label="搜索计划" data-initiative-search value="${esc(query)}">
            <select aria-label="筛选状态" data-initiative-state>
              <option value="all">所有状态</option>
              ${Object.entries(STATE_LABELS)
                .map(([key, label]) => `<option value="${key}" ${state === key ? 'selected' : ''}>${label}</option>`)
                .join('')}
            </select>
            <label class="initiative-check"><input type="checkbox" data-initiative-archived ${includeArchived ? 'checked' : ''}> 显示归档</label>
            <span class="initiative-count" aria-live="polite">${filtered.length} / ${items.length}</span>
          </div>
          <div data-initiative-editor></div>
          ${
            filtered.length === 0
              ? '<div class="initiative-empty">还没有计划。创建计划后可关联多个跨团队项目并查看组合进度。</div>'
              : `<div class="initiative-table">
                  <div class="initiative-table__head"><span>名称</span><span>状态</span><span>负责人</span><span>项目</span><span>组合进度</span><span>目标日期</span><span>可见范围</span></div>
                  <div class="initiative-table__body">
                    ${filtered
                      .map(
                        (item) => `<a class="initiative-row" href="#/initiative/${encodeURIComponent(item.id)}">
                          <span class="initiative-row__name"><strong>${esc(item.name)}</strong>${item.parentId ? '<small>子计划</small>' : ''}${item.archivedAt ? '<small>已归档</small>' : ''}</span>
                          <span class="initiative-state">${stateLabel(item.state)}</span>
                          <span>${esc(item.ownerId ?? '—')}</span>
                          <span>${item.progress.totalProjectCount} 个项目${item.childIds.length ? ` · ${item.childIds.length} 个子计划` : ''}</span>
                          <span>${progressBar(item.progress.progressPercent)}<small class="initiative-row__meta">${item.progress.issueCounts.done}/${item.progress.issueCounts.total} 事项 · ${item.progress.completedProjectCount} 个完成项目</small></span>
                          <span>${dateOnly(item.targetAt)}</span>
                          <span>${item.visibility === 'teams' ? esc(item.teamIds.join(', ') || '限定团队') : '工作区'}</span>
                        </a>`,
                      )
                      .join('')}
                  </div>
                </div>`
          }
          <p class="initiative-formula">完成度口径：${esc('done / (done + open)')}，按当前可见项目内非取消事项实时加权；项目权限变化后立即重算。</p>
        </section>`;

      host.querySelector('[data-initiative-new]')?.addEventListener('click', () => {
        const editorHost = host.querySelector<HTMLElement>('[data-initiative-editor]');
        if (!editorHost) return;
        editorHost.innerHTML = editorMarkup({ ...options, api, onDone: () => void mountInitiatives(host, api) });
        bindEditor(editorHost, { ...options, api, onDone: () => void mountInitiatives(host, api) });
        editorHost.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      });
      host.querySelector<HTMLInputElement>('[data-initiative-search]')?.addEventListener('input', (event) => {
        query = (event.target as HTMLInputElement).value.toLowerCase();
        const caret = (event.target as HTMLInputElement).selectionStart;
        render();
        const next = host.querySelector<HTMLInputElement>('[data-initiative-search]');
        next?.focus();
        next?.setSelectionRange(caret ?? 0, caret ?? 0);
      });
      host.querySelector<HTMLSelectElement>('[data-initiative-state]')?.addEventListener('change', (event) => {
        state = (event.target as HTMLSelectElement).value;
        render();
      });
      host.querySelector<HTMLInputElement>('[data-initiative-archived]')?.addEventListener('change', (event) => {
        includeArchived = (event.target as HTMLInputElement).checked;
        void api
          .list({ includeArchived })
          .then((all) => {
            items.splice(0, items.length, ...all);
            render();
          })
          .catch(() => undefined);
      });
    };
    render();
  } catch (error) {
    host.innerHTML = `<div class="initiative-empty">计划加载失败：${esc(error instanceof Error ? error.message : error)}</div>`;
  }
}

/** 计划详情：组合进度、关联项目、子计划与归档操作。 */
export async function mountInitiativeDetail(
  host: HTMLElement,
  id: string,
  api = new InitiativesApi(),
): Promise<void> {
  host.classList.add('initiatives-page');
  host.innerHTML = '<div class="initiative-loading">加载计划详情…</div>';
  try {
    const [item, options] = await Promise.all([api.detail(id), loadEditorOptions(api)]);
    const rerender = (): void => void mountInitiativeDetail(host, id, api);
    host.innerHTML = `
      <section class="initiative-page">
        <nav class="initiative-back"><a href="#/initiatives">← 返回计划</a></nav>
        <header class="initiative-head">
          <div><h1>${esc(item.name)}</h1><p>${stateLabel(item.state)} · ${item.visibility === 'teams' ? esc(item.teamIds.join(', ') || '限定团队') : '工作区可见'} · ${dateOnly(item.startAt)} → ${dateOnly(item.targetAt)}</p></div>
          <div class="initiative-head__actions">
            <button type="button" class="initiative-secondary" data-initiative-edit>编辑</button>
            <button type="button" class="initiative-secondary" data-initiative-archive>${item.archivedAt ? '恢复' : '归档'}</button>
          </div>
        </header>
        ${item.description ? `<p class="initiative-description">${esc(item.description)}</p>` : ''}
        <div class="initiative-cards">
          <div class="initiative-card"><span>组合进度</span><strong>${item.progress.progressPercent}%</strong>${progressBar(item.progress.progressPercent, false)}<small>口径 ${esc(item.progress.formula)}</small></div>
          <div class="initiative-card"><span>事项</span><strong>${item.progress.issueCounts.done} / ${item.progress.issueCounts.total}</strong><small>取消 ${item.progress.issueCounts.canceled} 个不计入分母</small></div>
          <div class="initiative-card"><span>项目</span><strong>${item.progress.totalProjectCount}</strong><small>直接 ${item.progress.projectCount} · 完成 ${item.progress.completedProjectCount}</small></div>
        </div>
        <div data-initiative-editor></div>
        <section class="initiative-section">
          <h2>关联项目（${item.projects.length}）</h2>
          ${
            item.projects.length === 0
              ? '<p class="initiative-empty">还没有关联项目。编辑计划可添加项目。</p>'
              : `<div class="initiative-table"><div class="initiative-table__head"><span>项目</span><span>状态</span><span>健康度</span><span>进度</span><span>事项</span><span>团队</span></div><div class="initiative-table__body">
                  ${item.projects
                    .map(
                      (project) => `<a class="initiative-row" href="#/project/${encodeURIComponent(project.id)}">
                        <span class="initiative-row__name"><strong>${esc(project.name)}</strong></span>
                        <span>${stateLabel(project.state)}</span>
                        <span>${esc(project.health)}</span>
                        <span>${progressBar(project.progressPercent)}</span>
                        <span>${project.issueCounts.done}/${project.issueCounts.total}</span>
                        <span>${esc(project.teamIds.join(', ') || '工作区')}</span>
                      </a>`,
                    )
                    .join('')}
                </div></div>`
          }
        </section>
        ${
          item.childIds.length
            ? `<section class="initiative-section"><h2>子计划</h2><div class="initiative-children">${item.childIds
                .map((childId) => {
                  const child = options.initiatives.find((candidate) => candidate.id === childId);
                  return `<a href="#/initiative/${encodeURIComponent(childId)}">${esc(child?.name ?? childId)}</a>`;
                })
                .join('')}</div></section>`
            : ''
        }
        <p class="initiative-formula">负责人：${esc(item.ownerId ?? '未指定')} · 版本 v${item.version} · 更新于 ${esc(item.updatedAt)}</p>
      </section>`;

    host.querySelector('[data-initiative-edit]')?.addEventListener('click', () => {
      const editorHost = host.querySelector<HTMLElement>('[data-initiative-editor]');
      if (!editorHost) return;
      editorHost.innerHTML = editorMarkup({ ...options, api, current: item, onDone: rerender });
      bindEditor(editorHost, { ...options, api, current: item, onDone: rerender });
    });
    host.querySelector('[data-initiative-archive]')?.addEventListener('click', (event) => {
      const button = event.currentTarget as HTMLButtonElement;
      button.disabled = true;
      void api
        .archive(item.id, item.version, !item.archivedAt)
        .then(rerender)
        .catch((reason: unknown) => {
          button.disabled = false;
          button.textContent = reason instanceof Error ? reason.message : '操作失败';
        });
    });
  } catch (error) {
    host.innerHTML = `<div class="initiative-empty">计划详情加载失败：${esc(error instanceof Error ? error.message : error)}</div>`;
  }
}
