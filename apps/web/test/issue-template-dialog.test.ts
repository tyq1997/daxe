import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import {
  applyIssueTemplate,
  defaultTeamTemplatePolicy,
  type IssueTemplate,
} from '@daex/core/issue-templates';

interface TemplateView extends IssueTemplate {
  source: 'team' | 'workspace' | 'inherited';
}

const customFields = [
  { key: 'severity', label: '严重程度', type: 'select' as const, required: true, options: ['低', '中', '高'], archived: false },
];

function template(id: string, name: string, title: string): TemplateView {
  return {
    id,
    name,
    description: null,
    teamId: null,
    isActive: true,
    isDefault: id === 'tpl-default',
    values: {
      title,
      description: '模板描述',
      priority: 'high',
      projectId: 'proj-template',
      customFieldValues: { severity: '高' },
    },
    customFields,
    createdBy: 'local-user',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    version: 1,
    source: 'inherited',
  };
}

async function setup() {
  const dom = new JSDOM(`<!doctype html><html><body>
    <div id="overlay">
      <form id="create-form">
        <input name="title" />
        <textarea name="description"></textarea>
        <div class="create-issue-dialog__meta"></div>
        <select name="state"><option value="todo">待办</option></select>
        <select name="priority"><option value="none">无</option><option value="high">高</option><option value="low">低</option></select>
        <select name="assignee"><option value="">未指派</option><option value="agent-1">Agent</option></select>
        <select name="project"><option value="">无项目</option><option value="proj-context">上下文项目</option><option value="proj-template">模板项目</option></select>
      </form>
    </div>
  </body></html>`, { pretendToBeVisual: true, url: 'http://localhost/' });
  const g = globalThis as unknown as Record<string, unknown>;
  g['window'] = dom.window;
  g['document'] = dom.window.document;
  g['HTMLElement'] = dom.window.HTMLElement;
  g['HTMLInputElement'] = dom.window.HTMLInputElement;
  g['HTMLTextAreaElement'] = dom.window.HTMLTextAreaElement;
  g['HTMLSelectElement'] = dom.window.HTMLSelectElement;
  g['Event'] = dom.window.Event;
  g['CustomEvent'] = dom.window.CustomEvent;
  g['Option'] = dom.window.Option;
  const { createIssueTemplateController } = await import(
    pathToFileURL(join(process.cwd(), 'apps/web/src/features/issue-templates/create-dialog.ts')).href
  );
  const templates = [template('tpl-default', '默认缺陷模板', '[缺陷] '), template('tpl-task', '任务模板', '[任务] ')];
  const policy = {
    allowedFields: [...defaultTeamTemplatePolicy().allowedFields, 'severity'],
    archivedFields: [],
  };
  const api = {
    list: async () => templates,
    getDefault: async () => templates[0] ?? null,
    apply: async (id: string, payload: {
      teamId: string;
      projectContext?: Record<string, unknown>;
      current?: Record<string, unknown>;
      editedFields?: string[];
    }) => {
      const selected = templates.find((item) => item.id === id);
      assert.ok(selected);
      return applyIssueTemplate({
        template: selected,
        policy,
        teamId: payload.teamId,
        projectContext: payload.projectContext as never,
        current: payload.current as never,
        editedFields: payload.editedFields ?? [],
      });
    },
  };
  const overlay = dom.window.document.getElementById('overlay')!;
  const form = dom.window.document.getElementById('create-form') as HTMLFormElement;
  const controller = createIssueTemplateController({
    overlay,
    form,
    api: api as never,
    projectContext: { projectId: 'proj-context' },
  });
  return { dom, overlay, form, controller, templates };
}

function setInput(dom: JSDOM, element: Element | null, value: string, eventName = 'input'): void {
  assert.ok(element);
  const setter = Object.getOwnPropertyDescriptor(
    element instanceof dom.window.HTMLInputElement
      ? dom.window.HTMLInputElement.prototype
      : element instanceof dom.window.HTMLTextAreaElement
        ? dom.window.HTMLTextAreaElement.prototype
        : dom.window.HTMLSelectElement.prototype,
    'value',
  )?.set;
  setter?.call(element, value);
  element.dispatchEvent(new dom.window.Event(eventName, { bubbles: true }));
}

test('创建弹窗：默认模板、项目上下文、切换保留用户编辑与自定义表单', async (t) => {
  const { dom, form, controller, templates } = await setup();
  t.after(() => dom.window.close());
  await controller.initialize('team-a');

  const title = form.querySelector<HTMLInputElement>('input[name="title"]')!;
  const project = form.querySelector<HTMLSelectElement>('select[name="project"]')!;
  const customInput = form.querySelector<HTMLSelectElement>('[data-template-field="severity"]')!;
  assert.equal(title.value, '[缺陷] ');
  assert.equal(project.value, 'proj-context');
  assert.equal(customInput.value, '高');
  assert.equal(form.querySelectorAll('[data-template-field]').length, 1);

  setInput(dom, title, '用户保留标题');
  const select = form.querySelector<HTMLSelectElement>('select[name="templateId"]')!;
  setInput(dom, select, templates[1]!.id, 'change');
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(title.value, '用户保留标题', '切换模板不应覆盖用户已编辑字段');

  const first = await controller.prepareSubmission();
  assert.equal(first.ok, true);
  if (!first.ok) return;
  assert.match(first.description, /模板描述/);
  assert.match(first.description, /自定义表单/);
  assert.match(first.description, /严重程度：高/);
  const second = await controller.prepareSubmission();
  assert.equal(second.ok, true);
  if (!second.ok) return;
  assert.equal((second.description.match(/### 自定义表单/g) ?? []).length, 1, '重复提交前校验不应叠加表单段落');

  setInput(dom, select, '', 'change');
  await new Promise((resolve) => setTimeout(resolve, 20));
  const plain = await controller.prepareSubmission();
  assert.equal(plain.ok, true);
  if (plain.ok) assert.doesNotMatch(plain.description, /### 自定义表单/);
});

test('创建弹窗：模板 API 不可用时普通建单仍可提交', async (t) => {
  const { dom, form } = await setup();
  t.after(() => dom.window.close());
  const failing = {
    list: async () => { throw new Error('offline'); },
    getDefault: async () => null,
    apply: async () => { throw new Error('offline'); },
  };
  const overlay = dom.window.document.getElementById('overlay')!;
  const { createIssueTemplateController } = await import(
    pathToFileURL(join(process.cwd(), 'apps/web/src/features/issue-templates/create-dialog.ts')).href
  );
  const plainController = createIssueTemplateController({ overlay, form, api: failing as never });
  await plainController.initialize('team-a');
  const result = await plainController.prepareSubmission();
  assert.equal(result.ok, true);
  assert.equal(form.querySelector<HTMLInputElement>('input[name="title"]')!.value, '');
});
