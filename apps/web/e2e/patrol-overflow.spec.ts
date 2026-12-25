import { test, expect, type Locator } from '@playwright/test';
import { build } from 'esbuild';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const web = fileURLToPath(new URL('../', import.meta.url));

// jsdom cannot measure intrinsic grid widths. Mount the real panels with long
// identifiers, mixed CJK text and an unbroken log token in a Chromium page.
test('轮巡依赖浮层、阻塞详情和归因日志在窄面板内换行', async ({ page }) => {
  const bundle = await build({
    stdin: { resolveDir: web, loader: 'tsx', contents: `
      import { createRoot } from 'react-dom/client';
      import { PatrolDashboard } from './src/features/automation/PatrolDashboard.tsx';
      import { PatrolBlockers } from './src/features/automation/PatrolBlockers.tsx';
      const token = 'packages/studio-core/' + 'LongBuildIdentifier'.repeat(12);
      const title = '[Studio S1] 定义 Studio 核心契约、协议与模板市场清单 Schema ' + token;
      const issue = { issueId: 'wait', identifier: 'TAN-11264', projectId: 'p', projectName: token, title, state: 'todo' };
      const blocked = { ...issue, issueId: 'stop', identifier: 'TAN-11272', phase: 'blocked', repairs: 0,
        blocker: { reason: token, suggestion: token, categoryLabel: token, at: new Date().toISOString(), rootCauseEvidence: [token] } };
      const patrol = { id: 'patrol', enabled: true, tasks: [blocked],
        settings: { projects: ['p'], repositories: [], dispatch: {}, executor: {}, issueRoutes: [] } };
      const signals = { wait: { stage: 'dependency', blockers: [
        { id: 'stop', identifier: blocked.identifier, title, state: 'in_progress' }
      ] } };
      const logs = async () => [{ id: 1, createdAt: new Date().toISOString(), action: token, detail: token }];
      createRoot(document.getElementById('root')).render(<>
        <PatrolDashboard patrol={patrol} issues={[issue, blocked]} agents={{}} name="轮巡" modelLabel={id => id}
          signals={signals} loadTimeline={logs} />
        <PatrolBlockers tasks={[blocked]} submit={async () => {}} loadLog={logs} />
      </>);
    ` },
    bundle: true, write: false, jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' },
  });
  await page.setContent('<style>*{box-sizing:border-box}body{margin:0;--border:#ddd;--panel:white}</style><main id="root"></main>');
  await page.addStyleTag({ path: join(web, 'src/styles/routes/partials/patrol.css') });
  await page.addScriptTag({ content: bundle.outputFiles[0]!.text });

  async function fits(panel: Locator) {
    await expect(panel).toBeVisible();
    const overflow = await panel.evaluate(el => [el, ...el.querySelectorAll('*')]
      .filter(child => child.clientWidth && child.scrollWidth > child.clientWidth + 1)
      .map(child => child.className || child.tagName));
    expect.soft(overflow).toEqual([]);
  }

  const wait = page.locator('[data-issue="TAN-11264"]');
  const stop = page.locator('[data-issue="TAN-11272"]');
  await stop.locator('.pd-row').click();
  await stop.locator('.pd-blocker-raw summary').click();
  await page.locator('.patrol__blocker-details summary').first().click();
  await expect(page.locator('.patrol__blocker-log-event')).toBeVisible();
  for (const width of [714, 360]) {
    // Keep the viewport wide to exercise narrow containers inside the desktop layout.
    await page.locator('#root').evaluate((el, w) => { el.style.width = w + 'px'; }, width);
    for (const row of [wait, stop]) {
      await row.locator('.pd-pill-wrap > .pd-pill').click();
      const popup = row.locator('.pd-timeline');
      await popup.locator('summary').click();
      await fits(popup);
      expect((await popup.boundingBox())!.x).toBeGreaterThanOrEqual(0);
      if (row === wait) await expect(popup.locator('.pd-timeline-deps__name')).toHaveCSS('white-space', 'normal');
      await page.locator('.pd-queue h4').click();
      await expect(popup).toBeHidden();
    }
    await fits(stop.locator('.pd-blocker'));
    await fits(page.locator('.patrol__blocker'));
    await expect(wait.locator('.pd-row > strong')).toHaveCSS('text-overflow', 'ellipsis');
  }
});
