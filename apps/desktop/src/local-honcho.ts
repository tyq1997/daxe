import { execFile, spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const run = promisify(execFile);
const baseUrl = 'http://127.0.0.1:38742';
const runtime = '/opt/daxe-honcho/bootstrap.sh';

async function healthy(): Promise<boolean> {
  try {
    const response = await fetch(baseUrl + '/health', { signal: AbortSignal.timeout(3500) });
    return response.ok && (await response.json() as { status?: string }).status === 'ok';
  } catch { return false; }
}

export type LocalMemoryStatusKind =
  | 'ready'
  | 'installing'
  | 'needs-reboot'
  | 'restart-required'
  | 'failed'
  | 'disabled';

export interface LocalMemoryInstallState {
  status: LocalMemoryStatusKind;
  percent: number;
  message: string;
  error: string | null;
}

const IGNORED_WSL_DISTROS = new Set(['docker-desktop', 'docker-desktop-data']);

/**
 * TAN-11226：默认启动不再拉起/安装 WSL2 Honcho。
 * 只有用户在设置页显式切换为本地 Honcho（优选项标记 optedIn=true）时才在下次启动拉起；
 * 全新安装（optedIn=false）、非 Windows、显式禁用或已配置外置 Honcho URL 时一律返回 false。
 */
export function shouldAutoStartLocalHoncho(input: {
  platform?: NodeJS.Platform;
  testMode?: boolean;
  envBaseUrl?: string;
  optedIn?: boolean;
  disabled?: boolean;
}): boolean {
  if ((input.platform ?? process.platform) !== 'win32') return false;
  if (input.testMode) return false;
  if (input.envBaseUrl?.trim()) return false;
  if (input.disabled) return false;
  return input.optedIn === true;
}

/** 迁移完成后的可选动作：停止 WSL，释放旧本机 Honcho 占用的 Vmmem 内存。 */
export async function shutdownWslMemory(): Promise<{ ok: boolean; message: string }> {
  if (process.platform !== 'win32') {
    return { ok: false, message: '仅 Windows 支持 WSL 内存释放' };
  }
  const wsl = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'wsl.exe');
  if (!existsSync(wsl)) {
    return { ok: false, message: '未找到 wsl.exe' };
  }
  try {
    await run(wsl, ['--shutdown'], { timeout: 30_000, windowsHide: true });
    return { ok: true, message: '已执行 wsl --shutdown，旧本机 Honcho 占用的 Vmmem 内存已释放' };
  } catch (error) {
    return { ok: false, message: `停止 WSL 失败：${error instanceof Error ? error.message : String(error)}` };
  }
}

/** 选择用于本机 Honcho 记忆的 WSL 发行版：优先显式覆盖与标准 Ubuntu，其次匹配其他 Ubuntu / 非 Docker 发行版。 */
export function selectWslDistro(installed: readonly string[], override?: string): string | undefined {
  const candidates = installed
    .map(name => name.trim())
    .filter(name => name.length > 0 && !IGNORED_WSL_DISTROS.has(name.toLowerCase()));
  if (override?.trim()) {
    const exact = candidates.find(name => name.toLowerCase() === override.trim().toLowerCase());
    if (exact) return exact;
  }
  for (const preferred of ['Ubuntu-24.04', 'Ubuntu']) {
    const match = candidates.find(name => name.toLowerCase() === preferred.toLowerCase());
    if (match) return match;
  }
  return candidates.find(name => /^ubuntu/i.test(name)) ?? candidates[0];
}

export async function localHonchoEnvironment(options: {
  packaged: boolean;
  installedAt: string;
  scriptsDir: string;
  distroOverride?: string;
  log?: (message: string) => void;
  onStop?: (stop: () => void) => void;
}): Promise<NodeJS.ProcessEnv> {
  if (process.platform !== 'win32' || process.env.DAEX_HONCHO_BASE_URL ||
      existsSync(join(options.installedAt, 'daxe-local-memory.disabled'))) return {};
  if (!options.packaged && !options.distroOverride) return {};
  const wsl = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'wsl.exe');
  const script = join(options.scriptsDir, 'bootstrap.sh');
  if (!existsSync(wsl)) throw new Error('本机记忆需要 Windows 的 WSL 组件');
  const result = await run(wsl, ['--list', '--quiet'], { timeout: 30_000, windowsHide: true });
  // eslint-disable-next-line no-control-regex -- WSL UTF-16 output contains NUL bytes
  const installed = result.stdout.replace(/\u0000/g, '').split(/\r?\n/).map(line => line.trim());
  const distro = selectWslDistro(installed, options.distroOverride);
  if (!distro) throw new Error('未找到本机记忆使用的 WSL 发行版，请检查 Daxe 的本地记忆安装');
  const args = ['-d', distro, '-u', 'root', '--exec'];
  const exec = (argv: string[], timeout: number) => run(wsl, [...args, ...argv], { timeout, windowsHide: true });

  let keeper: ReturnType<typeof spawn> | null = null;
  let timer: ReturnType<typeof setInterval> | undefined;
  let stopped = false;
  let recovering = false;
  const keepAwake = () => {
    if (stopped || keeper) return;
    // Systemd units alone do not keep WSL alive. Hold the pipe throughout cold startup.
    const child = spawn(wsl, [...args, 'cat'], { windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] });
    keeper = child;
    const released = () => { if (keeper === child) keeper = null; };
    child.once('close', released);
    child.once('error', released);
    child.stdin.on('error', () => {});
    child.unref();
  };
  const stop = () => {
    stopped = true;
    clearInterval(timer);
    keeper?.stdin?.destroy();
    process.removeListener('exit', stop);
  };
  options.onStop?.(stop);
  process.once('exit', stop);

  async function startService() {
    keepAwake();
    await exec(['bash', runtime, 'start'], 150_000);
    // The Linux API can be ready before Windows starts forwarding its localhost port.
    for (let attempt = 0; !stopped && attempt < 20; attempt++) {
      if (await healthy()) return;
      await delay(750);
    }
    throw new Error('Honcho 在 Windows 上的本机健康检查未通过');
  }
  try {
    keepAwake();
    const marker = await exec(['sh', '-c', 'if test -f /opt/daxe-honcho/installed; then echo ready; else echo missing; fi'], 90_000);
    if (marker.stdout.trim() === 'missing') {
      if (!options.packaged || !existsSync(script)) throw new Error('本机 Honcho 尚未完成安装');
      await new Promise<void>((resolve, reject) => {
        const child = spawn(wsl, [...args, 'bash', '-c',
          'install -d -m 755 /opt/daxe-honcho && cat > /opt/daxe-honcho/bootstrap.sh && chmod 700 /opt/daxe-honcho/bootstrap.sh && exec bash /opt/daxe-honcho/bootstrap.sh provision'],
          { windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] });
        child.once('error', reject);
        child.stdin.on('error', reject);
        child.once('close', code => code === 0 ? resolve() : reject(new Error('本机 Honcho 安装未完成')));
        child.stdin.end(readFileSync(script, 'utf8').replace(/\r\n/g, '\n'));
      });
    } else if (marker.stdout.trim() !== 'ready') throw new Error('无法确认本机 Honcho 安装状态');
    else if (existsSync(script)) {
      // Keep bootstrap.sh in sync and heal any script corrupted by older installers.
      await new Promise<void>((resolve, reject) => {
        const child = spawn(wsl, [...args, 'bash', '-c',
          'install -d -m 755 /opt/daxe-honcho && cat > /opt/daxe-honcho/bootstrap.sh && chmod 700 /opt/daxe-honcho/bootstrap.sh'],
          { windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] });
        child.once('error', reject);
        child.stdin.on('error', reject);
        child.once('close', code => code === 0 ? resolve() : reject(new Error('无法更新本机 Honcho 启动脚本')));
        child.stdin.end(readFileSync(script, 'utf8').replace(/\r\n/g, '\n'));
      });
    }
    await startService();
    const { stdout } = await exec(['bash', runtime, 'token'], 30_000);
    const token = stdout.trim();
    if (!/^[\w-]+\.[\w-]+\.[\w-]+$/.test(token)) throw new Error('本机 Honcho 未能提供连接凭据');
    if (stopped) throw new Error('桌面应用正在退出');
    options.log?.('本机 Honcho 已就绪');
    timer = setInterval(async () => {
      if (recovering || stopped) return;
      recovering = true;
      try {
        keepAwake();
        if (!await healthy() && !stopped) {
          await startService();
          options.log?.('本机 Honcho 已恢复');
        }
      } catch { if (!stopped) options.log?.('本机 Honcho 暂时不可用，将自动重试'); }
      finally { recovering = false; }
    }, 15_000);
    timer.unref();
    return { DAEX_HONCHO_BASE_URL: baseUrl, DAEX_HONCHO_API_KEY: token,
      DAEX_HONCHO_WORKSPACE_PREFIX: process.env.DAEX_HONCHO_WORKSPACE_PREFIX ?? 'daxe-local', DAEX_HONCHO_TIMEOUT_MS: '10000' };
  } catch (cause) {
    stop();
    const stage = cause instanceof Error && !('cmd' in cause) ? cause.message : 'WSL 或记忆服务的启动程序未就绪';
    options.log?.(`本机 Honcho 启动失败：${stage}`);
    throw new Error(`本机记忆启动失败：${stage}`);
  }
}

/** 后台断点续传安装/修复 Honcho：已有 Ubuntu 时静默续传 provision，缺少 WSL/Ubuntu 时按需提权安装。 */
export async function repairLocalHonchoInBackground(options: {
  installedAt: string;
  scriptsDir: string;
  distroOverride?: string;
  allowElevation?: boolean;
  onProgress: (state: LocalMemoryInstallState) => void;
  log?: (message: string) => void;
}): Promise<LocalMemoryInstallState> {
  if (process.platform !== 'win32') {
    const state: LocalMemoryInstallState = { status: 'disabled', percent: 0, message: '仅 Windows 桌面端需要本机 WSL 安装', error: null };
    options.onProgress(state);
    return state;
  }
  const wsl = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'wsl.exe');
  const script = join(options.scriptsDir, 'bootstrap.sh');
  const setupScript = join(options.scriptsDir, 'setup.ps1');
  if (!existsSync(wsl)) {
    const state: LocalMemoryInstallState = {
      status: 'failed',
      percent: 0,
      message: '未检测到 Windows WSL 组件',
      error: '请启用“适用于 Linux 的 Windows 子系统”或配置远程 Honcho',
    };
    options.onProgress(state);
    return state;
  }

  const push = (state: LocalMemoryInstallState) => {
    options.log?.(`[memory-install] ${state.percent}% ${state.message}${state.error ? ` (${state.error})` : ''}`);
    options.onProgress(state);
    return state;
  };

  try {
    push({ status: 'installing', percent: 15, message: '正在检测本机 WSL 与 Ubuntu 环境…', error: null });
    const listRes = await run(wsl, ['--list', '--quiet'], { timeout: 30_000, windowsHide: true }).catch(() => ({ stdout: '' }));
    // eslint-disable-next-line no-control-regex -- WSL UTF-16 output contains NUL bytes
    const installed = listRes.stdout.replace(/\u0000/g, '').split(/\r?\n/).map(line => line.trim());
    const distro = selectWslDistro(installed, options.distroOverride);

    if (!distro) {
      if (!options.allowElevation) {
        return push({
          status: 'failed',
          percent: 15,
          message: '需要管理员权限启用 WSL 并安装 Ubuntu（支持断点续传）',
          error: '请点击右侧「授权安装」开始自动部署',
        });
      }
      if (!existsSync(setupScript)) {
        return push({ status: 'failed', percent: 15, message: '缺少安装脚本 setup.ps1', error: '请重新安装 Daxe' });
      }
      push({ status: 'installing', percent: 30, message: '正在启用 WSL 并安装 Ubuntu-24.04（需授予管理员权限）…', error: null });
      const ps = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const code = await new Promise<number>((resolve) => {
        const child = spawn(ps, ['-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', setupScript], { windowsHide: false });
        child.once('error', () => resolve(1));
        child.once('close', (c) => resolve(c ?? 1));
      });
      if (code === 3010) {
        return push({
          status: 'needs-reboot',
          percent: 45,
          message: 'WSL 组件已启用，需要重启电脑后自动继续安装',
          error: null,
        });
      }
      if (code !== 0) {
        return push({
          status: 'failed',
          percent: 30,
          message: 'WSL / Ubuntu 安装未完成',
          error: `安装脚本返回码 ${code}，可点击重试（支持断点续传）`,
        });
      }
      return push({
        status: 'restart-required',
        percent: 100,
        message: '本机共享记忆（Honcho）已安装就绪，重启 Daxe 即可启用',
        error: null,
      });
    }

    if (!existsSync(script)) {
      return push({ status: 'failed', percent: 25, message: '缺少 Honcho 部署脚本', error: '请重新安装 Daxe' });
    }

    push({ status: 'installing', percent: 45, message: `正在 ${distro} 中断点续传部署 Honcho 运行时与向量库…`, error: null });
    const exitCode = await new Promise<number>((resolve) => {
      const child = spawn(
        wsl,
        [
          '-d', distro!, '-u', 'root', '--exec', 'bash', '-c',
          'install -d -m 755 /opt/daxe-honcho && cat > /opt/daxe-honcho/bootstrap.sh && chmod 700 /opt/daxe-honcho/bootstrap.sh && exec bash /opt/daxe-honcho/bootstrap.sh provision',
        ],
        { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] },
      );
      let pct = 45;
      const bump = (chunk: Buffer) => {
        const text = chunk.toString('utf8');
        if (/apt-get|postgresql/i.test(text) && pct < 60) {
          pct = 60;
          push({ status: 'installing', percent: pct, message: '正在配置 PostgreSQL 向量数据库…', error: null });
        } else if (/llama|embedding|curl|tar/i.test(text) && pct < 75) {
          pct = 75;
          push({ status: 'installing', percent: pct, message: '正在下载/校验嵌入模型与运行时（支持断点续传）…', error: null });
        } else if (/alembic|uvicorn|systemd/i.test(text) && pct < 90) {
          pct = 90;
          push({ status: 'installing', percent: pct, message: '正在初始化 Honcho 服务…', error: null });
        }
      };
      child.stdout?.on('data', bump);
      child.stderr?.on('data', bump);
      child.once('error', () => resolve(1));
      child.stdin.on('error', () => {});
      child.once('close', (c) => resolve(c ?? 1));
      child.stdin.end(readFileSync(script, 'utf8').replace(/\r\n/g, '\n'));
    });

    if (exitCode !== 0) {
      return push({
        status: 'failed',
        percent: 50,
        message: 'Honcho 后台部署中断，已保留已下载部分',
        error: `退出码 ${exitCode}，点击重试可从断点继续`,
      });
    }

    return push({
      status: 'restart-required',
      percent: 100,
      message: '本机共享记忆（Honcho）已安装就绪，点击立即启用',
      error: null,
    });
  } catch (err) {
    return push({
      status: 'failed',
      percent: 0,
      message: '后台安装本机记忆时发生异常',
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
