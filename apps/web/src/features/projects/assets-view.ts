import type {
  KbDocumentOptionDto,
  ProjectChecklistItemDto,
  ProjectResourceDto,
  ProjectsApi,
} from './api.ts';
import {
  assetErrorMessage,
  resourceLinkStatusLabel,
  resourceSourceLabel,
  safeResourceHref,
  validateExternalUrl,
} from './assets-model.ts';

/**
 * TAN-11017：项目概览里的「待办清单」与「资源」两块。
 * - 清单项是概览里的轻量条目，不是正式事项；勾选/重排/标题编辑都会落库，刷新后一致。
 * - 资源区分知识库已有文档与外部链接，展示来源和链接状态；移除只删关联，不删源文档。
 * - 所有写操作完成后重新拉取列表，服务端 version 冲突会转成可读提示并自动刷新。
 */
export interface ProjectAssetsInitial {
  checklist?: ProjectChecklistItemDto[];
  resources?: ProjectResourceDto[];
  kbOptions?: KbDocumentOptionDto[];
  canWrite?: boolean;
}

function esc(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function statusClass(status: ProjectResourceDto['linkStatus']): string {
  return status === 'linked' ? 'is-ok' : 'is-warn';
}

export function renderProjectAssets(
  host: HTMLElement,
  projectId: string,
  api: ProjectsApi,
  initial: ProjectAssetsInitial = {},
): void {
  host.innerHTML = `
    <h2 class="project-section-title">待办清单 <small data-checklist-count></small></h2>
    <div class="project-assets" data-checklist-section>
      <p class="project-assets__hint">概览里的轻量条目，不会创建正式事项，也不会占用编号。</p>
      <ul class="project-checklist" data-checklist-list></ul>
      <form class="project-assets__add" data-checklist-form data-checklist-write>
        <input aria-label="新增清单项" placeholder="添加一条待办…" maxlength="300" autocomplete="off" />
        <button type="submit">添加</button>
      </form>
      <p class="project-assets__readonly" data-checklist-readonly hidden>当前身份只有查看权限</p>
      <p class="project-assets__error" role="alert" data-checklist-error></p>
    </div>
    <h2 class="project-section-title">资源 <small data-resource-count></small></h2>
    <div class="project-assets" data-resources-section>
      <p class="project-assets__hint">关联 Daxe 知识库已有文档，或登记外部链接；移除链接不会删除源文档。</p>
      <div class="project-assets__add project-assets__add--resource" data-resource-form data-resource-write>
        <select aria-label="资源类型" data-resource-kind>
          <option value="kb_document">知识库已有文档</option>
          <option value="external_link">外部链接</option>
        </select>
        <select aria-label="选择知识库文档" data-kb-document></select>
        <input type="url" aria-label="外部链接地址" data-resource-url placeholder="https://…" hidden />
        <input aria-label="资源名称" data-resource-title placeholder="显示名称（可选）" maxlength="300" />
        <button type="button" data-resource-add>添加资源</button>
      </div>
      <ul class="project-resource-list" data-resource-list></ul>
      <p class="project-assets__readonly" data-resource-readonly hidden>当前身份只有查看权限</p>
      <p class="project-assets__error" role="alert" data-resource-error></p>
    </div>`;

  let checklist: ProjectChecklistItemDto[] = initial.checklist ?? [];
  let resources: ProjectResourceDto[] = initial.resources ?? [];
  let kbOptions: KbDocumentOptionDto[] | null = initial.kbOptions ?? null;
  let canWrite = initial.canWrite ?? true;
  let editingResourceId: string | null = null;
  let editingChecklistId: string | null = null;

  const checklistList = host.querySelector<HTMLElement>('[data-checklist-list]');
  const resourceList = host.querySelector<HTMLElement>('[data-resource-list]');
  const checklistError = host.querySelector<HTMLElement>('[data-checklist-error]');
  const resourceError = host.querySelector<HTMLElement>('[data-resource-error]');
  const checklistCount = host.querySelector<HTMLElement>('[data-checklist-count]');
  const resourceCount = host.querySelector<HTMLElement>('[data-resource-count]');
  const kindSelect = host.querySelector<HTMLSelectElement>('[data-resource-kind]');
  const kbSelect = host.querySelector<HTMLSelectElement>('[data-kb-document]');
  const urlInput = host.querySelector<HTMLInputElement>('[data-resource-url]');
  const titleInput = host.querySelector<HTMLInputElement>('[data-resource-title]');
  const addResourceButton = host.querySelector<HTMLButtonElement>('[data-resource-add]');

  const showChecklistError = (error: unknown): void => {
    if (checklistError) checklistError.textContent = assetErrorMessage(error);
  };
  const showResourceError = (error: unknown): void => {
    if (resourceError) resourceError.textContent = assetErrorMessage(error);
  };
  const clearChecklistError = (): void => {
    if (checklistError) checklistError.textContent = '';
  };
  const clearResourceError = (): void => {
    if (resourceError) resourceError.textContent = '';
  };

  const applyWriteVisibility = (): void => {
    for (const node of host.querySelectorAll<HTMLElement>(
      '[data-checklist-write], [data-resource-write]',
    )) {
      node.hidden = !canWrite;
    }
    for (const node of host.querySelectorAll<HTMLElement>(
      '[data-checklist-readonly], [data-resource-readonly]',
    )) {
      node.hidden = canWrite;
    }
  };

  const renderKbOptions = (): void => {
    if (!kbSelect) return;
    const options = kbOptions ?? [];
    kbSelect.innerHTML =
      options.length === 0
        ? '<option value="">知识库还没有可关联的文档</option>'
        : options
            .map(
              (option) =>
                `<option value="${esc(option.id)}">${esc(option.title)} · ${esc(option.sourcePath)}</option>`,
            )
            .join('');
  };

  const renderResourceKind = (): void => {
    const isExternal = kindSelect?.value === 'external_link';
    if (kbSelect) kbSelect.hidden = isExternal;
    if (urlInput) urlInput.hidden = !isExternal;
    if (!isExternal && kbOptions === null) void loadKbOptions();
  };

  const loadKbOptions = async (): Promise<void> => {
    try {
      kbOptions = await api.kbDocumentOptions(projectId);
      renderKbOptions();
    } catch (error) {
      showResourceError(error);
    }
  };

  const renderChecklist = (): void => {
    if (!checklistList) return;
    checklistList.innerHTML =
      checklist.length === 0
        ? '<li class="project-assets__empty">还没有清单项，添加第一条待办吧</li>'
        : checklist
            .map(
              (item) => `<li class="project-checklist__item${item.isDone ? ' is-done' : ''}"
                data-id="${esc(item.id)}" data-version="${item.version}">
              <input type="checkbox" data-action="toggle" aria-label="勾选 ${esc(item.title)}"
                ${item.isDone ? 'checked' : ''} ${canWrite ? '' : 'disabled'} />
              <span class="project-checklist__title" data-action="edit" title="点击编辑">${esc(item.title)}</span>
              <input class="project-checklist__edit" data-action="save" aria-label="编辑清单项"
                maxlength="300" value="${esc(item.title)}" ${editingChecklistId === item.id ? '' : 'hidden'} />
              <div class="project-assets__actions" data-checklist-write>
                <button type="button" data-action="up" aria-label="上移">↑</button>
                <button type="button" data-action="down" aria-label="下移">↓</button>
                <button type="button" data-action="remove" aria-label="移除">×</button>
              </div>
            </li>`,
            )
            .join('');
    for (const node of checklistList.querySelectorAll<HTMLElement>('.project-checklist__title')) {
      node.hidden =
        editingChecklistId ===
        (node.closest<HTMLElement>('.project-checklist__item')?.dataset['id'] ?? '');
    }
    const done = checklist.filter((item) => item.isDone).length;
    if (checklistCount) checklistCount.textContent = `${done}/${checklist.length} 已完成`;
    applyWriteVisibility();
    const editingInput = checklistList.querySelector<HTMLInputElement>(
      `.project-checklist__item[data-id="${editingChecklistId ?? ''}"] .project-checklist__edit`,
    );
    if (editingChecklistId && editingInput) {
      editingInput.focus();
      editingInput.setSelectionRange(editingInput.value.length, editingInput.value.length);
    }
  };

  const renderResources = (): void => {
    if (!resourceList) return;
    resourceList.innerHTML =
      resources.length === 0
        ? '<li class="project-assets__empty">还没有资源，添加一份文档或链接吧</li>'
        : resources
            .map((item) => {
              if (editingResourceId === item.id) {
                const urlField =
                  item.kind === 'external_link'
                    ? `<input aria-label="外部链接地址" data-field="url" value="${esc(item.url ?? '')}" />`
                    : '<span class="project-assets__hint">更换文档请先移除后重新添加</span>';
                return `<li class="project-resource__item is-editing" data-id="${esc(item.id)}" data-version="${item.version}">
                <input aria-label="资源名称" data-field="title" value="${esc(item.title)}" maxlength="300" />
                ${urlField}
                <button type="button" data-action="save">保存</button>
                <button type="button" data-action="cancel">取消</button>
              </li>`;
              }
              // 只有「已关联」的资源才可点击；失效/无效链接降级为纯文本，避免误导与注入。
              const href = item.linkStatus === 'linked' ? safeResourceHref(item.url) : null;
              const heading = href
                ? `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">${esc(item.title)}</a>`
                : `<strong>${esc(item.title)}</strong>`;
              const detail =
                item.source === 'kb'
                  ? `来源：${esc(resourceSourceLabel(item))} · ${esc(item.sourcePath ?? '路径未知')}`
                  : `来源：${esc(resourceSourceLabel(item))} · ${esc(item.url ?? '')}`;
              return `<li class="project-resource__item" data-id="${esc(item.id)}" data-version="${item.version}">
              <span class="project-resource__icon">${item.source === 'kb' ? '文' : '链'}</span>
              <div class="project-resource__main">${heading}<small>${detail}</small></div>
              <span class="project-resource__status ${statusClass(item.linkStatus)}">${esc(resourceLinkStatusLabel(item))}</span>
              <div class="project-assets__actions" data-resource-write>
                <button type="button" data-action="edit">编辑</button>
                <button type="button" data-action="up" aria-label="上移">↑</button>
                <button type="button" data-action="down" aria-label="下移">↓</button>
                <button type="button" data-action="remove" aria-label="移除资源">×</button>
              </div>
            </li>`;
            })
            .join('');
    if (resourceCount) resourceCount.textContent = `${resources.length} 项资源`;
    applyWriteVisibility();
  };

  const refreshChecklist = async (): Promise<void> => {
    const view = await api.checklist(projectId);
    checklist = view.items;
    canWrite = view.canWrite;
    editingChecklistId = null;
    renderChecklist();
  };
  const refreshResources = async (): Promise<void> => {
    const view = await api.resources(projectId);
    resources = view.items;
    canWrite = view.canWrite;
    editingResourceId = null;
    renderResources();
  };

  const runChecklistWrite = (task: Promise<unknown>): void => {
    void task
      .then(async () => {
        clearChecklistError();
        await refreshChecklist();
      })
      .catch((error: unknown) => {
        showChecklistError(error);
        void refreshChecklist().catch(() => undefined);
      });
  };
  const runResourceWrite = (task: Promise<unknown>): void => {
    void task
      .then(async () => {
        clearResourceError();
        await refreshResources();
      })
      .catch((error: unknown) => {
        showResourceError(error);
        void refreshResources().catch(() => undefined);
      });
  };

  // ---- 清单项交互 ----
  host
    .querySelector<HTMLFormElement>('[data-checklist-form]')
    ?.addEventListener('submit', (event) => {
      event.preventDefault();
      const form = event.currentTarget as HTMLFormElement;
      const input = form.querySelector<HTMLInputElement>('input');
      const title = input?.value.trim() ?? '';
      if (!title) {
        showChecklistError(new Error('请填写清单项内容'));
        return;
      }
      if (input) input.disabled = true;
      runChecklistWrite(
        api.addChecklistItem(projectId, { title }).finally(() => {
          if (input) {
            input.disabled = false;
            input.value = '';
          }
        }),
      );
    });

  checklistList?.addEventListener('change', (event) => {
    const input = event.target;
    if (!(input instanceof HTMLInputElement) || input.type !== 'checkbox') return;
    const row = input.closest<HTMLElement>('.project-checklist__item');
    const item = checklist.find((candidate) => candidate.id === row?.dataset['id']);
    if (!item) return;
    input.disabled = true;
    runChecklistWrite(
      api.updateChecklistItem(projectId, item.id, { version: item.version, isDone: input.checked }),
    );
  });

  checklistList?.addEventListener('click', (event) => {
    const actionNode = (event.target as HTMLElement).closest<HTMLElement>('[data-action]');
    const row = actionNode?.closest<HTMLElement>('.project-checklist__item');
    const item = checklist.find((candidate) => candidate.id === row?.dataset['id']);
    if (!actionNode || !item) return;
    const action = actionNode.dataset['action'];
    if (action === 'edit') {
      editingChecklistId = item.id;
      renderChecklist();
      return;
    }
    if (action === 'toggle') return; // change 事件处理
    if (action === 'remove') {
      runChecklistWrite(api.removeChecklistItem(projectId, item.id, item.version));
      return;
    }
    if (action === 'up' || action === 'down') {
      const index = checklist.findIndex((candidate) => candidate.id === item.id);
      const target = index + (action === 'up' ? -1 : 1);
      if (target < 0 || target >= checklist.length) return;
      const next = [...checklist];
      const swap = next[index] as ProjectChecklistItemDto;
      next[index] = next[target] as ProjectChecklistItemDto;
      next[target] = swap;
      runChecklistWrite(
        api.reorderChecklist(
          projectId,
          next.map((entry) => ({ id: entry.id, version: entry.version })),
        ),
      );
    }
  });

  checklistList?.addEventListener('keydown', (event) => {
    const input = event.target;
    if (
      !(input instanceof HTMLInputElement) ||
      !input.classList.contains('project-checklist__edit')
    )
      return;
    const row = input.closest<HTMLElement>('.project-checklist__item');
    const item = checklist.find((candidate) => candidate.id === row?.dataset['id']);
    if (!item) return;
    if (event.key === 'Escape') {
      editingChecklistId = null;
      renderChecklist();
      return;
    }
    if (event.key !== 'Enter') return;
    event.preventDefault();
    const title = input.value.trim();
    if (!title) {
      showChecklistError(new Error('清单项内容不能为空'));
      return;
    }
    runChecklistWrite(
      api.updateChecklistItem(projectId, item.id, { version: item.version, title }),
    );
  });

  // ---- 资源交互 ----
  kindSelect?.addEventListener('change', renderResourceKind);
  renderKbOptions();
  renderResourceKind();

  addResourceButton?.addEventListener('click', () => {
    const kind = kindSelect?.value === 'external_link' ? 'external_link' : 'kb_document';
    const title = titleInput?.value.trim() ?? '';
    if (kind === 'external_link') {
      const url = urlInput?.value ?? '';
      const invalid = validateExternalUrl(url);
      if (invalid) {
        showResourceError(new Error(invalid));
        return;
      }
      addResourceButton.disabled = true;
      runResourceWrite(
        api
          .addResource(projectId, { kind, url: url.trim(), ...(title ? { title } : {}) })
          .finally(() => {
            addResourceButton.disabled = false;
          }),
      );
      return;
    }
    const kbDocumentId = kbSelect?.value ?? '';
    if (!kbDocumentId) {
      showResourceError(new Error('请先选择一份知识库文档'));
      return;
    }
    addResourceButton.disabled = true;
    runResourceWrite(
      api
        .addResource(projectId, { kind, kbDocumentId, ...(title ? { title } : {}) })
        .finally(() => {
          addResourceButton.disabled = false;
        }),
    );
  });

  resourceList?.addEventListener('click', (event) => {
    const actionNode = (event.target as HTMLElement).closest<HTMLElement>('[data-action]');
    const row = actionNode?.closest<HTMLElement>('.project-resource__item');
    const item = resources.find((candidate) => candidate.id === row?.dataset['id']);
    if (!actionNode || !item) return;
    const action = actionNode.dataset['action'];
    if (action === 'edit') {
      editingResourceId = item.id;
      renderResources();
      return;
    }
    if (action === 'cancel') {
      editingResourceId = null;
      renderResources();
      return;
    }
    if (action === 'save') {
      const titleNode = row?.querySelector<HTMLInputElement>('[data-field="title"]');
      const urlNode = row?.querySelector<HTMLInputElement>('[data-field="url"]');
      const title = titleNode?.value.trim() ?? '';
      if (!title) {
        showResourceError(new Error('资源名称不能为空'));
        return;
      }
      const patch: { version: number; title: string; url?: string } = {
        version: item.version,
        title,
      };
      if (item.kind === 'external_link') {
        const url = urlNode?.value ?? '';
        const invalid = validateExternalUrl(url);
        if (invalid) {
          showResourceError(new Error(invalid));
          return;
        }
        patch.url = url.trim();
      }
      runResourceWrite(api.updateResource(projectId, item.id, patch));
      return;
    }
    if (action === 'remove') {
      runResourceWrite(api.removeResource(projectId, item.id, item.version));
      return;
    }
    if (action === 'up' || action === 'down') {
      const index = resources.findIndex((candidate) => candidate.id === item.id);
      const target = index + (action === 'up' ? -1 : 1);
      if (target < 0 || target >= resources.length) return;
      const next = [...resources];
      const swap = next[index] as ProjectResourceDto;
      next[index] = next[target] as ProjectResourceDto;
      next[target] = swap;
      runResourceWrite(
        api.reorderResources(
          projectId,
          next.map((entry) => ({ id: entry.id, version: entry.version })),
        ),
      );
    }
  });

  renderChecklist();
  renderResources();
  if (initial.checklist === undefined) void refreshChecklist().catch(showChecklistError);
  if (initial.resources === undefined) void refreshResources().catch(showResourceError);
}
