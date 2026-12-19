import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import type { WorkflowState } from '../src/features/workflow-states/types.ts';

const states: WorkflowState[] = [
  {
    id: 'ws-1', teamId: 'team-a', key: 'todo', name: '待办', category: 'unstarted',
    position: 1, color: '#6B6B72', isActive: true, isDefault: true, replacesKey: null, version: 1,
  },
  {
    id: 'ws-2', teamId: 'team-a', key: 'done', name: '完成', category: 'completed',
    position: 2, color: '#27AE60', isActive: true, isDefault: false, replacesKey: null, version: 1,
  },
];

async function setup() {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    pretendToBeVisual: true,
    url: 'http://localhost/',
  });
  const g = globalThis as unknown as Record<string, unknown>;
  g['window'] = dom.window;
  g['document'] = dom.window.document;
  g['HTMLElement'] = dom.window.HTMLElement;
  g['Event'] = dom.window.Event;
  g['MouseEvent'] = dom.window.MouseEvent;
  g['IS_REACT_ACT_ENVIRONMENT'] = true;
  const { createRoot } = await import('react-dom/client');
  const { act, createElement } = await import('react');
  const { TeamWorkflowSettings } = await import(
    pathToFileURL(join(process.cwd(), 'apps/web/src/features/teams/TeamWorkflowSettings.ts')).href
  );
  const container = dom.window.document.getElementById('root')!;
  const root = createRoot(container);
  return { dom, container, root, act, createElement, TeamWorkflowSettings };
}

test('团队设置工作流面板：管理员可新增，成员只查看', async (t) => {
  const { dom, container, root, act, createElement, TeamWorkflowSettings } = await setup();
  t.after(() => {
    root.unmount();
    dom.window.close();
  });
  let created: unknown = null;
  const api = {
    list: async () => states,
    create: async (_teamId: string, input: unknown) => {
      created = input;
      return { ...states[0], ...(input as Partial<WorkflowState>), id: 'ws-3' };
    },
    update: async (_id: string, patch: Partial<WorkflowState>) => ({ ...states[0], ...patch }),
    remove: async () => {},
  };

  await act(async () => {
    root.render(createElement(TeamWorkflowSettings, { teamId: 'team-a', canEdit: true, api }));
    await new Promise((resolve) => setTimeout(resolve, 50));
  });
  assert.equal(container.querySelectorAll('[data-testid="workflow-state-row"]').length, 2);
  const form = container.querySelector('[data-testid="workflow-new"]');
  assert.ok(form, '管理员应看到新增表单');
  const inputs = form!.querySelectorAll('input');
  const valueSetter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value')?.set;
  const setInput = (input: Element, value: string) => {
    valueSetter?.call(input, value);
    input.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
  };
  await act(async () => {
    setInput(inputs[0]!, 'triage');
    setInput(inputs[1]!, '分流');
    form!.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
  assert.deepEqual(created, {
    key: 'triage', name: '分流', category: 'unstarted', position: 6, color: '#6B6B72',
  });

  await act(async () => {
    root.render(createElement(TeamWorkflowSettings, { teamId: 'team-a', canEdit: false, api }));
    await new Promise((resolve) => setTimeout(resolve, 30));
  });
  assert.equal(container.querySelector('[data-testid="workflow-new"]'), null, '成员不应看到新增/编辑入口');
  assert.equal(container.querySelectorAll('[data-testid="workflow-state-row"]').length, 2);
});
