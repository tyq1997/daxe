import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import type { IssueTemplate, TeamTemplatePolicy } from '@daex/core/issue-templates';

interface TemplateView extends IssueTemplate {
  source: 'team' | 'workspace' | 'inherited';
}

const policy: TeamTemplatePolicy = {
  allowedFields: [
    'title', 'description', 'state', 'priority', 'assigneeType', 'assigneeId',
    'labelIds', 'projectId', 'estimate', 'dueAt',
  ],
  archivedFields: [{ key: 'branch', replacedBy: 'release_branch', reason: '字段改名' }],
};

function template(id: string, name: string, teamId: string | null): TemplateView {
  return {
    id,
    name,
    description: null,
    teamId,
    isActive: true,
    isDefault: false,
    values: { title: '预填标题', description: '预填描述', priority: 'high' },
    customFields: [],
    createdBy: 'local-user',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    version: 1,
    source: teamId ? 'team' : 'workspace',
  };
}

async function setup() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    pretendToBeVisual: true,
    url: 'http://localhost/',
  });
  const g = globalThis as unknown as Record<string, unknown>;
  g['window'] = dom.window;
  g['document'] = dom.window.document;
  g['HTMLElement'] = dom.window.HTMLElement;
  g['HTMLInputElement'] = dom.window.HTMLInputElement;
  g['HTMLTextAreaElement'] = dom.window.HTMLTextAreaElement;
  g['HTMLSelectElement'] = dom.window.HTMLSelectElement;
  g['Event'] = dom.window.Event;
  g['MouseEvent'] = dom.window.MouseEvent;
  g['IS_REACT_ACT_ENVIRONMENT'] = true;
  const { createRoot } = await import('react-dom/client');
  const { act, createElement } = await import('react');
  const { IssueTemplateSettings } = await import(
    pathToFileURL(join(process.cwd(), 'apps/web/src/features/issue-templates/IssueTemplateSettings.ts')).href
  );
  const templates = [template('tpl-team', '团队模板', 'team-a'), template('tpl-workspace', '工作区模板', null)];
  let created: Record<string, unknown> | null = null;
  let deactivated: { id: string; version: number } | null = null;
  let policyUpdated: TeamTemplatePolicy | null = null;
  let archived: { key: string } | null = null;
  let restored: string | null = null;
  const mutation = (view: TemplateView) => ({ template: view, warnings: [] });
  const api = {
    list: async () => templates,
    policy: async () => policy,
    create: async (payload: Record<string, unknown>) => {
      created = payload;
      return mutation(template('tpl-new', String(payload.name ?? '新模板'), 'team-a'));
    },
    update: async () => mutation(templates[0]!),
    copy: async () => mutation(templates[0]!),
    deactivate: async (id: string, version: number) => {
      deactivated = { id, version };
      return mutation({ ...templates[0]!, isActive: false });
    },
    setDefault: async () => mutation({ ...templates[0]!, isDefault: true }),
    apply: async () => { throw new Error('not used'); },
    updatePolicy: async (_teamId: string, next: TeamTemplatePolicy) => {
      policyUpdated = next;
      return next;
    },
    archiveField: async (_teamId: string, key: string) => {
      archived = { key };
      return policy;
    },
    restoreField: async (_teamId: string, key: string) => {
      restored = key;
      return policy;
    },
  };
  const container = dom.window.document.getElementById('root')!;
  const root = createRoot(container);
  await act(async () => {
    root.render(createElement(IssueTemplateSettings, {
      teamId: 'team-a',
      canEdit: true,
      canEditWorkspace: true,
      api: api as never,
    }));
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
  return {
    dom,
    container,
    root,
    act,
    state: () => ({ created, deactivated, policyUpdated, archived, restored }),
  };
}

function setInput(dom: JSDOM, element: Element | null, value: string, eventName = 'input'): void {
  assert.ok(element);
  const prototype = element instanceof dom.window.HTMLInputElement
    ? dom.window.HTMLInputElement.prototype
    : element instanceof dom.window.HTMLTextAreaElement
      ? dom.window.HTMLTextAreaElement.prototype
      : dom.window.HTMLSelectElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, 'value')?.set?.call(element, value);
  element.dispatchEvent(new dom.window.Event(eventName, { bubbles: true }));
}

function click(dom: JSDOM, element: Element | null): void {
  assert.ok(element);
  element.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
}

test('团队模板设置：创建模板、停用、字段策略与归档恢复', async (t) => {
  const { dom, container, root, act, state } = await setup();
  t.after(() => {
    root.unmount();
    dom.window.close();
  });
  assert.equal(container.querySelectorAll('[data-testid="issue-template-select"] option').length, 3);

  const form = container.querySelector('[data-testid="issue-template-form"]')!;
  await act(async () => {
    setInput(dom, form.querySelector('[data-testid="issue-template-name"]'), '新模板');
    setInput(dom, form.querySelector('[data-testid="issue-template-title"]'), '新建预填标题');
    setInput(dom, form.querySelector('[data-testid="issue-template-custom-fields"]'), '[]');
    form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
  assert.equal(state().created?.['name'], '新模板');
  const values = state().created?.['values'] as Record<string, unknown> | undefined;
  assert.equal(values?.['title'], '新建预填标题');

  const select = container.querySelector<HTMLSelectElement>('[data-testid="issue-template-select"]')!;
  await act(async () => {
    setInput(dom, select, 'tpl-team', 'change');
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  await act(async () => {
    click(dom, container.querySelector('[data-testid="issue-template-deactivate"]'));
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
  assert.deepEqual(state().deactivated, { id: 'tpl-team', version: 1 });

  await act(async () => {
    click(dom, container.querySelector('[data-testid="template-policy-save"]'));
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
  assert.ok(state().policyUpdated?.allowedFields.includes('title'));

  await act(async () => {
    setInput(dom, container.querySelector('input[aria-label="归档字段 key"]'), 'legacy_field');
    click(dom, container.querySelector('[data-testid="template-field-archive"]'));
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
  assert.equal(state().archived?.key, 'legacy_field');

  await act(async () => {
    click(dom, container.querySelector('[data-testid="template-field-restore-branch"]'));
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
  assert.equal(state().restored, 'branch');
});
