/**
 * TAN-11191：桌面启动失败诊断（纯函数，便于单测）。
 *
 * `server-process.ts` 的预检错误携带明确 code/缺失依赖；这里把错误转换成设计稿
 * 1.3 节规定的结构化中文弹窗（打开日志目录 / 重新下载完整包 / 重试启动），
 * 并维护“连续启动失败”计数，避免同一残缺产物被无提示地反复拉起。
 */

export const DOWNLOAD_PAGE_URL = 'https://www.daxe.online/download/';

/** 连续失败的统计窗口：超过 10 分钟视为新的启动尝试。 */
export const STARTUP_FAILURE_WINDOW_MS = 10 * 60 * 1000;

/** 第 2 次连续失败必须切到完整恢复指引，不再给“静默重试”的机会。 */
export const RECOVERY_DIALOG_AFTER_FAILURES = 2;

export interface StartupFailureState {
  count: number;
  lastAt: number;
  code: string | null;
  message: string;
}

export type StartupAction = 'retry' | 'open-logs' | 'download' | 'quit';

export interface StartupDialogPlan {
  title: string;
  message: string;
  detail: string;
  buttons: string[];
  actions: StartupAction[];
  defaultId: number;
  cancelId: number;
  /** 是否使用了「运行依赖不完整」的完整恢复指引。 */
  recovery: boolean;
}

export interface StartupDialogInput {
  code: string | null;
  message: string;
  missingDependencies?: readonly string[];
  serverRoot?: string;
  entry?: string;
  logPath: string;
  consecutiveFailures: number;
}

/** 累加连续失败次数；窗口外的旧失败不参与计数。 */
export function nextStartupFailureState(
  previous: StartupFailureState | null,
  failure: { code?: string | null; message: string },
  now: number = Date.now(),
): StartupFailureState {
  const withinWindow = Boolean(
    previous
    && Number.isFinite(previous.lastAt)
    && now >= previous.lastAt
    && now - previous.lastAt <= STARTUP_FAILURE_WINDOW_MS,
  );
  return {
    count: withinWindow && previous ? previous.count + 1 : 1,
    lastAt: now,
    code: failure.code ?? null,
    message: failure.message.slice(0, 2000),
  };
}

export function parseStartupFailureState(raw: string | null | undefined): StartupFailureState | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<StartupFailureState>;
    if (typeof value.count !== 'number' || !Number.isFinite(value.count) || value.count < 1) return null;
    if (typeof value.lastAt !== 'number' || !Number.isFinite(value.lastAt)) return null;
    return {
      count: Math.floor(value.count),
      lastAt: value.lastAt,
      code: typeof value.code === 'string' ? value.code : null,
      message: typeof value.message === 'string' ? value.message : '',
    };
  } catch {
    return null;
  }
}

function isBundleIntegrityFailure(code: string | null): boolean {
  return Boolean(code && code.startsWith('SERVER_'));
}

/** 设计稿 1.3：依赖/产物缺失，或连续失败达到阈值时展示完整恢复指引。 */
export function startupDialogPlan(input: StartupDialogInput): StartupDialogPlan {
  const recovery = isBundleIntegrityFailure(input.code)
    || input.consecutiveFailures >= RECOVERY_DIALOG_AFTER_FAILURES;
  const logDirectory = input.logPath.replace(/[\\/][^\\/]+$/, '') || input.logPath;

  if (recovery) {
    const missing = input.missingDependencies?.filter(Boolean) ?? [];
    const subject = missing.length > 0
      ? `缺失依赖：${missing.join('、')}（${input.serverRoot ?? '内置服务目录未知'}）`
      : input.code === 'SERVER_ENTRY_MISSING'
        ? `内置服务入口缺失：${input.entry ?? '未知路径'}`
        : input.code === 'SERVER_PACKAGE_JSON_MISSING'
          ? `内置服务依赖清单缺失或损坏（${input.serverRoot ?? '未知目录'}）`
          : input.message;
    return {
      title: 'Daxe 本地服务启动失败（检测到运行依赖不完整）',
      message: subject,
      detail: [
        'Daxe 已停止重复启动内置服务，避免同一错误反复出现。',
        `诊断代码：${input.code ?? 'STARTUP_FAILED_AFTER_RETRIES'}`,
        input.message,
        `日志目录：${logDirectory}`,
        `日志文件：${input.logPath}`,
        '',
        '可恢复操作：',
        '1. 打开日志目录，确认缺失的依赖或文件；',
        '2. 前往官网重新下载完整安装包并覆盖安装（保留本地数据）；',
        '3. 若刚完成更新，可先重试启动一次。',
      ].join('\n'),
      buttons: ['打开日志目录', '前往官网重新下载完整包', '重试启动'],
      actions: ['open-logs', 'download', 'retry'],
      defaultId: 1,
      cancelId: 2,
      recovery: true,
    };
  }

  return {
    title: 'Daxe 本地服务启动失败',
    message: '内置服务未能启动',
    detail: [
      input.message,
      '',
      `日志文件：${input.logPath}`,
      `已连续失败 ${input.consecutiveFailures} 次；再次失败将提示重新下载完整安装包。`,
    ].join('\n'),
    buttons: ['重试启动', '打开日志目录', '退出'],
    actions: ['retry', 'open-logs', 'quit'],
    defaultId: 0,
    cancelId: 2,
    recovery: false,
  };
}
