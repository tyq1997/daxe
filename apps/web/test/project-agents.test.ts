import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ProjectAgentsPanel } from '../src/features/projects/ProjectAgentsPanel.ts';

test('项目智能体面板：默认 agent、继承开关、成员状态与批量预览', () => {
  const html = renderToStaticMarkup(
    createElement(ProjectAgentsPanel, {
      state: {
        agents: [
          { agentId: 'a1', name: 'Hermes', role: 'lead', status: 'busy', enabled: true, activeRuns: 2 },
        ],
        defaultAgentId: 'a1',
        autoAssignNewIssues: true,
      },
      options: [
        { id: 'a1', name: 'Hermes', status: 'busy', enabled: true },
        { id: 'a2', name: 'Codex', status: 'idle', enabled: true },
      ],
      previewCount: 20,
    }),
  );

  assert.match(html, /项目智能体/);
  assert.match(html, /自动继承默认智能体/);
  assert.match(html, /Hermes/);
  assert.match(html, /Codex/);
  assert.match(html, /运行中 2/);
  assert.match(html, /未指派事项：20/);
  assert.match(html, /默认智能体/);
});