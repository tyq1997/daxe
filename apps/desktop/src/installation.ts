import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

/** NSIS places the executable before resources/server and resources/web are complete. */
export async function waitForInstallation(directory: string, onWaiting: () => void, timeoutMs = 180_000) {
  const marker = join(directory, '.daxe-installing');
  if (!existsSync(marker)) return;
  onWaiting();
  const deadline = Date.now() + timeoutMs;
  while (existsSync(marker)) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new Error('Daxe 安装程序尚未完成文件复制。请等安装结束后再打开 Daxe。');
    }
    await delay(Math.min(300, remaining));
  }
}
