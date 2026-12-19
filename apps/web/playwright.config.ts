import { defineConfig, devices } from '@playwright/test';

/**
 * Playwright E2E（TAN-9867 / M5-1）。
 *
 * - webServer 由 `scripts/e2e.mjs --serve` 启动：临时 DB + 构建好的 web 静态托管；
 * - 默认用系统 Chrome（channel: chrome），沙箱/CI 没有 Playwright 浏览器时也能跑；
 * - 失败保留 trace / video / screenshot，便于定位。
 */
const PORT = Number(process.env.E2E_PORT ?? 5288);
const baseURL = process.env.E2E_BASE_URL ?? `http://127.0.0.1:${PORT}`;

export default defineConfig({
  testDir: './e2e',
  // 三条主路径串行，共享同一个 server 进程，避免并发写同一个临时 DB。
  workers: 1,
  fullyParallel: false,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  retries: 0,
  reporter: [['list'], ['html', { open: 'never', outputFolder: 'e2e-report' }]],
  outputDir: 'e2e-results',
  use: {
    baseURL,
    trace: 'retain-on-failure',
    video: 'retain-on-failure',
    screenshot: 'only-on-failure',
    actionTimeout: 10_000,
    navigationTimeout: 20_000,
  },
  projects: [
    {
      name: 'chromium',
      use: {
        ...devices['Desktop Chrome'],
        // 优先用 E2E_CHROME_PATH（Linux 上 /usr/bin/google-chrome 不一定是 Playwright 认的 channel），
        // 否则用 channel=chrome（本机/CI 安装的系统 Chrome）。
        ...(process.env.E2E_CHROME_PATH
          ? { launchOptions: { executablePath: process.env.E2E_CHROME_PATH } }
          : { channel: process.env.PLAYWRIGHT_CHANNEL ?? 'chrome' }),
        launchOptions: {
          ...(process.env.E2E_CHROME_PATH ? { executablePath: process.env.E2E_CHROME_PATH } : {}),
          args: ['--no-sandbox', '--disable-dev-shm-usage'],
        },
      },
    },
  ],
  webServer: process.env.E2E_NO_SERVER
    ? undefined
    : {
        command: `node ../../scripts/e2e.mjs --serve --port ${PORT}`,
        url: `${baseURL}/health`,
        reuseExistingServer: false,
        timeout: 120_000,
        stdout: 'ignore',
        stderr: 'ignore',
      },
});