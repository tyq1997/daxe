import { createElement, useEffect, useState, type ReactElement } from 'react';
import { PatrolPanel, type CreatedPatrolFeedback } from './PatrolPanel.tsx';
import { AutomationRunning } from './AutomationRunning.tsx';
import { PatrolTasks } from './PatrolTasks.tsx';

export interface AutomationPanelProps {
  teamId: string;
}

export function AutomationPanel({ teamId }: AutomationPanelProps): ReactElement {
  const [view, setView] = useState<'auto' | 'patrol'>('patrol');
  const [running, setRunning] = useState(false);
  const [createdFeedback, setCreatedFeedback] = useState<{ id: string; message: string } | null>(null);

  useEffect(() => {
    setCreatedFeedback(null);
  }, [teamId]);

  const handleCreated = (created: CreatedPatrolFeedback) => {
    setCreatedFeedback({ id: created.id, message: created.message });
    setRunning(false);
    setView('patrol');
    if (typeof window !== 'undefined' && typeof window.scrollTo === 'function') {
      try { window.scrollTo({ top: 0 }); } catch { /* jsdom 等环境不支持 scrollTo 时忽略 */ }
    }
  };

  return createElement('div', { className: 'lw-page assignment-workspace' },
    createElement('header', { className: 'assignment-workspace__head' },
      createElement('h1', null, '自动化'),
      createElement('nav', { className: 'assignment-workspace__tabs', 'aria-label': '自动化页面' },
        createElement('button', { type: 'button', className: 'lw-secondary', 'aria-pressed': !running, onClick: () => setRunning(false) }, '设置'),
        createElement('button', { type: 'button', className: 'lw-secondary', 'aria-pressed': running, onClick: () => setRunning(true) }, '运行'),
      ),
    ),
    createElement('div', { hidden: running },
      createElement('nav', { className: 'assignment-workspace__tabs auto-settings-switch', 'aria-label': '自动化视图' },
        createElement('button', { type: 'button', className: 'lw-secondary', 'aria-pressed': view === 'patrol',
          onClick: () => setView('patrol') }, '轮巡任务'),
        createElement('button', { type: 'button', className: 'lw-secondary', 'aria-pressed': view === 'auto',
          onClick: () => { setCreatedFeedback(null); setView('auto'); } }, '新建轮巡'),
      ),
    ),
    createElement('div', { hidden: running || view !== 'auto' }, createElement(PatrolPanel, { teamId, key: teamId, onCreated: handleCreated })),
    !running && view === 'patrol' && createElement(PatrolTasks, {
      teamId,
      key: teamId,
      onConfigure: () => { setCreatedFeedback(null); setView('auto'); },
      initialPatrolId: createdFeedback?.id ?? null,
      notice: createdFeedback?.message,
      onDismissNotice: () => setCreatedFeedback(null),
    }),
    running && createElement(AutomationRunning, { teamId, key: teamId }),
  );
}
