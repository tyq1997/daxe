/**
 * TAN-11018：项目时间线视图（原生 DOM，与现有项目列表共用筛选状态）。
 *
 * 只消费现有项目 API：列表日期来自 /api/projects，里程碑与依赖来自 /api/projects/:id。
 * TAN-11019 的里程碑编辑/事项联动尚未稳定，这里只做只读展示。
 */
import { ApiError } from "../../lib/api.js";
import { barGeometry, dependencyPairs, filterAndSortProjects, fromDateKey, isOverdueByDate, milestoneGeometry, missingDateReason, normalizeAnchor, positionForKey, rangeSpan, shiftRange, todayKey, toDateKey, } from "./timeline-model.js";
const ROW_HEIGHT = 46;
function esc(value) {
    return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}
function stateLabel(state) {
    return {
        backlog: 'Backlog', planned: '计划中', in_progress: '进行中', completed: '已完成', done: '已完成', canceled: '已取消',
    }[state] ?? state;
}
function dateRangeText(project) {
    const start = toDateKey(project.startAt);
    const target = toDateKey(project.targetAt);
    if (start && target)
        return `${start} → ${target}`;
    if (start)
        return `${start} → 未设目标`;
    if (target)
        return `未设开始 → ${target}`;
    return '未排期';
}
export function createTimelineView(host, options = {}) {
    let projects = [];
    let filters = { query: '', state: 'all', sort: 'name' };
    let range = 'week';
    let anchor = todayKey();
    const detailsById = {};
    let activated = false;
    let loading = false;
    host.innerHTML = `<div class="projects-timeline-toolbar">
    <div class="projects-timeline-nav" role="group" aria-label="时间范围导航">
      <button type="button" data-timeline-nav="-1" aria-label="上一周期">‹</button>
      <span data-timeline-label></span>
      <button type="button" data-timeline-nav="1" aria-label="下一周期">›</button>
      <button type="button" data-timeline-today>今天</button>
    </div>
    <label><span class="sr-only">时间线范围</span><select data-timeline-range aria-label="时间线范围">
      <option value="week">周</option><option value="month">月</option><option value="quarter">季度</option>
    </select></label>
    <label><span class="sr-only">跳转到日期</span><input type="date" data-timeline-jump aria-label="跳转到日期"></label>
    <span class="projects-timeline-legend"><i class="projects-timeline-legend__bar"></i>项目 <i class="projects-timeline-legend__milestone"></i>里程碑 <i class="projects-timeline-legend__link"></i>依赖</span>
  </div>
  <div class="projects-timeline-scroll">
    <div class="projects-timeline-grid">
      <div class="projects-timeline-head"><div class="projects-timeline-head__label">项目 / 里程碑</div><div class="projects-timeline-ticks" data-timeline-ticks></div></div>
      <div class="projects-timeline-body" data-timeline-body></div>
      <svg class="projects-timeline-links" data-timeline-links aria-hidden="true" preserveAspectRatio="none"></svg>
    </div>
  </div>
  <div class="projects-timeline-nodates" data-timeline-nodates></div>
  <p class="projects-timeline-status" data-timeline-status role="status" aria-live="polite"></p>`;
    const body = host.querySelector('[data-timeline-body]');
    const ticksHost = host.querySelector('[data-timeline-ticks]');
    const links = host.querySelector('[data-timeline-links]');
    const nodates = host.querySelector('[data-timeline-nodates]');
    const statusNode = host.querySelector('[data-timeline-status]');
    const labelNode = host.querySelector('[data-timeline-label]');
    const rangeSelect = host.querySelector('[data-timeline-range]');
    const jumpInput = host.querySelector('[data-timeline-jump]');
    function setStatus(text, tone = 'info') {
        statusNode.textContent = text;
        statusNode.dataset['tone'] = tone;
    }
    function paintTrack(row, project) {
        const track = row.querySelector('[data-timeline-track]');
        if (!track)
            return;
        const span = rangeSpan(anchor, range);
        const geometry = barGeometry(project, span);
        const left = geometry ? geometry.left : 0;
        const right = geometry ? left + geometry.width : 0;
        const inRange = Boolean(geometry && left < 100 && right > 0);
        const overdue = isOverdueByDate(project);
        const bar = inRange && geometry
            ? `<div class="projects-timeline-bar${overdue ? ' is-overdue' : ''}" data-testid="timeline-bar" tabindex="${project.canEditDates === false ? '-1' : '0'}" role="${project.canEditDates === false ? 'img' : 'button'}" aria-label="调整${esc(project.name)}的日期" data-project-id="${esc(project.id)}" style="left:${left.toFixed(3)}%;width:${geometry.width.toFixed(3)}%"><span>${esc(dateRangeText(project))}</span></div>`
            : `<span class="projects-timeline-outside" data-testid="timeline-outside">${missingDateReason(project) ?? '本周期外 · ' + dateRangeText(project)}</span>`;
        const detail = detailsById[project.id];
        const milestones = (detail?.milestones ?? [])
            .map((milestone) => {
            const position = milestoneGeometry(milestone.targetAt, span);
            if (position === null || position < 0 || position > 100)
                return '';
            const date = toDateKey(milestone.targetAt) ?? '';
            return `<span class="projects-timeline-milestone${milestone.state === 'done' ? ' is-done' : ''}" data-milestone-id="${esc(milestone.id)}" data-testid="timeline-milestone" style="left:${position.toFixed(3)}%" title="里程碑：${esc(milestone.name)} · ${esc(date)}"></span>`;
        })
            .join('');
        track.innerHTML = bar + milestones;
    }
    function paintDependencies() {
        const span = rangeSpan(anchor, range);
        const visible = filterAndSortProjects(projects, filters);
        const indexById = new Map(visible.map((project, index) => [project.id, index]));
        const pairs = dependencyPairs(visible.map((project) => project.id), detailsById);
        const paths = pairs.map((pair) => {
            const from = visible.find((project) => project.id === pair.fromId);
            const to = visible.find((project) => project.id === pair.toId);
            if (!from || !to)
                return '';
            const fromGeo = barGeometry(from, span);
            const toGeo = barGeometry(to, span);
            const fromLeft = fromGeo ? fromGeo.left + fromGeo.width / 2 : positionForKey(toDateKey(from.targetAt) ?? span.startKey, span);
            const toLeft = toGeo ? toGeo.left + toGeo.width / 2 : positionForKey(toDateKey(to.targetAt) ?? span.startKey, span);
            const x1 = (fromLeft / 100) * 1000;
            const x2 = (toLeft / 100) * 1000;
            const y1 = ((indexById.get(pair.fromId) ?? 0) + 0.5) * ROW_HEIGHT;
            const y2 = ((indexById.get(pair.toId) ?? 0) + 0.5) * ROW_HEIGHT;
            const middle = y1 + (y2 - y1) / 2;
            return `<path data-dependency-pair="${esc(pair.id)}" d="M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${x1.toFixed(1)} ${middle.toFixed(1)}, ${x2.toFixed(1)} ${middle.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}"></path>`;
        }).join('');
        links.setAttribute('viewBox', `0 0 1000 ${Math.max(ROW_HEIGHT, visible.length * ROW_HEIGHT)}`);
        links.innerHTML = paths;
    }
    function render() {
        const span = rangeSpan(anchor, range);
        labelNode.textContent = span.label;
        rangeSelect.value = range;
        jumpInput.value = anchor;
        ticksHost.innerHTML = span.ticks.map((tick) => `<span class="projects-timeline-tick" data-tick="${esc(tick.key)}"><b>${esc(tick.label)}</b><small>${esc(tick.detail)}</small></span>`).join('');
        ticksHost.style.gridTemplateColumns = `repeat(${span.ticks.length}, minmax(64px, 1fr))`;
        const visible = filterAndSortProjects(projects, filters);
        body.innerHTML = '';
        for (const project of visible) {
            const row = document.createElement('div');
            row.className = 'projects-timeline-row';
            row.dataset['projectId'] = project.id;
            row.innerHTML = `<div class="projects-timeline-row__label">
        <a class="projects-timeline-row__name" href="#/project/${encodeURIComponent(project.id)}" title="${esc(project.name)}">${esc(project.name)}</a>
        <span class="projects-timeline-row__meta">${esc(stateLabel(project.state))}${isOverdueByDate(project) ? ' · 已延期' : ''} · ${esc(dateRangeText(project))}</span>
        <button type="button" class="projects-timeline-edit" data-edit-date aria-label="调整${esc(project.name)}的日期"${project.canEditDates === false ? ' disabled title="没有权限调整日期"' : ''}>调整日期</button>
        ${project.canEditDates === false ? '<span class="projects-timeline-readonly" data-edit-hint role="note">只读 · 无日期编辑权限</span>' : ''}
      </div><div class="projects-timeline-row__track" data-timeline-track="${esc(project.id)}"></div>`;
            paintTrack(row, project);
            const bar = row.querySelector('[data-testid="timeline-bar"]');
            bar?.addEventListener('keydown', (event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault();
                    openEditor(row, project);
                }
            });
            bar?.addEventListener('dblclick', () => openEditor(row, project));
            row.querySelector('[data-edit-date]')?.addEventListener('click', () => openEditor(row, project));
            row.querySelector('[data-edit-hint]')?.addEventListener('click', () => {
                setStatus('没有权限调整该项目的日期', 'error');
            });
            body.append(row);
        }
        paintDependencies();
        const unscheduled = visible.filter((project) => missingDateReason(project));
        nodates.innerHTML = unscheduled.length === 0 ? '' : `<div class="projects-timeline-nodates__title">未排期项目（${unscheduled.length}）</div>
      <p class="projects-timeline-nodates__rule">延期规则：目标日期早于今天且项目未完成/取消；无日期项目不参与时间轴定位，但仍可被搜索和按状态筛选。</p>
      <ul>${unscheduled.map((project) => `<li data-project-id="${esc(project.id)}"><a href="#/project/${encodeURIComponent(project.id)}">${esc(project.name)}</a><span>${esc(missingDateReason(project) ?? '')}</span></li>`).join('')}</ul>`;
        if (statusNode.dataset['tone'] !== 'error' && statusNode.dataset['tone'] !== 'success') {
            statusNode.textContent = activated ? '' : '切换到时间线时加载里程碑与依赖…';
        }
    }
    function openEditor(row, project) {
        if (project.canEditDates === false) {
            setStatus('没有权限调整该项目的日期', 'error');
            return;
        }
        row.querySelector('.projects-timeline-editor')?.remove();
        const label = row.querySelector('.projects-timeline-row__label');
        if (!label)
            return;
        const editor = document.createElement('div');
        editor.className = 'projects-timeline-editor';
        editor.setAttribute('role', 'dialog');
        editor.setAttribute('aria-label', `调整${project.name}的日期`);
        const startKey = toDateKey(project.startAt) ?? '';
        const targetKey = toDateKey(project.targetAt) ?? '';
        editor.innerHTML = `<label><span>开始</span><input type="date" data-date-start aria-label="开始日期" value="${startKey}"></label>
      <label><span>目标</span><input type="date" data-date-target aria-label="目标日期" value="${targetKey}"></label>
      <button type="button" data-date-save>保存</button><button type="button" data-date-cancel>取消</button>
      <p class="projects-timeline-editor__error" role="alert"></p>`;
        const error = editor.querySelector('.projects-timeline-editor__error');
        const close = () => editor.remove();
        editor.addEventListener('keydown', (event) => {
            if (event.key === 'Escape') {
                event.preventDefault();
                close();
            }
        });
        editor.querySelector('[data-date-cancel]')?.addEventListener('click', close);
        editor.querySelector('[data-date-save]')?.addEventListener('click', () => {
            const nextStart = editor.querySelector('[data-date-start]')?.value ?? '';
            const nextTarget = editor.querySelector('[data-date-target]')?.value ?? '';
            if (nextStart && nextTarget && nextStart > nextTarget) {
                error.textContent = '开始日期不能晚于目标日期';
                return;
            }
            const original = { startAt: project.startAt, targetAt: project.targetAt, version: project.version };
            // 乐观更新：先移动条带，失败后按原值撤销。
            project.startAt = nextStart ? fromDateKey(nextStart) : null;
            project.targetAt = nextTarget ? fromDateKey(nextTarget) : null;
            paintTrack(row, project);
            const meta = row.querySelector('.projects-timeline-row__meta');
            if (meta)
                meta.textContent = `${stateLabel(project.state)}${isOverdueByDate(project) ? ' · 已延期' : ''} · ${dateRangeText(project)}`;
            const api = options.api;
            if (!api) {
                setStatus('未注入项目 API，日期未保存', 'error');
                project.startAt = original.startAt;
                project.targetAt = original.targetAt;
                paintTrack(row, project);
                return;
            }
            error.textContent = '';
            void api.updateProject(project.id, {
                version: original.version,
                startAt: project.startAt,
                targetAt: project.targetAt,
            }).then((saved) => {
                // 以服务端回读值覆盖本地草稿，保证跨时区/并发修改后展示一致。
                project.startAt = saved.startAt;
                project.targetAt = saved.targetAt;
                project.version = saved.version;
                paintTrack(row, project);
                const savedMeta = row.querySelector('.projects-timeline-row__meta');
                if (savedMeta)
                    savedMeta.textContent = `${stateLabel(project.state)}${isOverdueByDate(project) ? ' · 已延期' : ''} · ${dateRangeText(project)}`;
                options.onProjectUpdated?.(project);
                close();
                setStatus('日期已保存并与服务端回读一致', 'success');
            }).catch((reason) => {
                project.startAt = original.startAt;
                project.targetAt = original.targetAt;
                project.version = original.version;
                paintTrack(row, project);
                if (meta)
                    meta.textContent = `${stateLabel(project.state)}${isOverdueByDate(project) ? ' · 已延期' : ''} · ${dateRangeText(project)}`;
                const apiError = reason instanceof ApiError ? reason : null;
                const message = `${apiError?.code ?? ''} ${apiError?.message ?? String(reason)}`;
                error.textContent = apiError?.status === 403 || /403|FORBIDDEN|权限/.test(message)
                    ? '没有权限调整日期，已恢复原值'
                    : apiError?.status === 409 || /409|CONFLICT|版本冲突/.test(message)
                        ? '日期已被他人修改，请刷新后重试，已恢复原值'
                        : '保存失败，已恢复原日期';
                setStatus(error.textContent, 'error');
            });
        });
        label.append(editor);
        editor.querySelector('[data-date-start]')?.focus();
    }
    host.querySelectorAll('[data-timeline-nav]').forEach((button) => {
        button.addEventListener('click', () => {
            const delta = Number(button.dataset['timelineNav'] ?? 0);
            anchor = shiftRange(anchor, range, delta);
            setStatus('');
            render();
        });
    });
    host.querySelector('[data-timeline-today]')?.addEventListener('click', () => {
        anchor = todayKey();
        setStatus('');
        render();
    });
    rangeSelect.addEventListener('change', () => {
        range = (rangeSelect.value === 'month' || rangeSelect.value === 'quarter') ? rangeSelect.value : 'week';
        anchor = normalizeAnchor(anchor, range);
        setStatus('');
        render();
    });
    jumpInput.addEventListener('change', () => {
        const key = toDateKey(jumpInput.value);
        if (key) {
            anchor = key;
            setStatus('');
            render();
        }
    });
    return {
        apply(next, nextFilters) {
            projects = [...next];
            filters = { ...nextFilters };
            render();
        },
        activate() {
            if (activated || loading)
                return;
            activated = true;
            const loader = options.loadDetails;
            if (!loader || projects.length === 0) {
                render();
                return;
            }
            loading = true;
            setStatus('正在加载里程碑与依赖…');
            void Promise.all(projects.map(async (project) => {
                try {
                    detailsById[project.id] = await loader(project.id);
                }
                catch {
                    detailsById[project.id] = { ...project, milestones: [], dependencies: { items: [], blockedBy: [], blocks: [] } };
                }
            })).then(() => {
                loading = false;
                const failed = Object.values(detailsById).filter((detail) => detail.milestones.length === 0 && detail.dependencies?.items.length === 0).length;
                setStatus(failed > 0 ? `里程碑与依赖已加载，${failed} 个项目无可展示数据` : '里程碑与依赖已加载', 'info');
                render();
            });
        },
        isActive() { return activated; },
    };
}
//# sourceMappingURL=timeline-view.js.map