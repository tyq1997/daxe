/**
 * DSH 安装助手（TAN-9895 / M8-4）：生成安装/健康检查/回滚命令，零依赖、可测试。
 *
 * 产物是纯数据（命令数组 + 说明），由 UI 展示给用户复制执行；
 * `runHealthCheck` 通过注入 exec 调用 `dsh doctor --json` 并解析状态。
 */
const DEFAULT_PACKAGE = '@daex/dsh';
function psQuote(value) {
    return `'${value.replace(/'/g, "''")}'`;
}
function shQuote(value) {
    return `'${value.replace(/'/g, `'\\''`)}'`;
}
/** 生成跨平台安装计划：Node 检查 → 安装 DSH → 注册设备 → 健康检查。 */
export function buildDshInstallPlan(input) {
    const serverUrl = input.serverUrl.trim().replace(/\/+$/, '');
    if (!/^https?:\/\//.test(serverUrl))
        throw new Error('serverUrl 必须是 http(s) 地址');
    if (!input.deviceName.trim())
        throw new Error('deviceName 不能为空');
    const pkg = input.packageSpec ?? DEFAULT_PACKAGE;
    if (input.platform === 'windows') {
        const dir = input.installDir ?? '%USERPROFILE%\\.dsh';
        const commands = [
            `node --version`,
            `npm install -g ${pkg}`,
            `dsh login --server ${psQuote(serverUrl)} --name ${psQuote(input.deviceName)}`,
            `dsh doctor --json`,
        ];
        return {
            platform: 'windows',
            steps: ['确认 Node.js ≥ 22', '安装 DSH', '登录并注册设备', '健康检查'],
            commands,
            healthcheck: 'dsh doctor --json',
            rollback: [
                `npm uninstall -g ${pkg}`,
                `Remove-Item -Recurse -Force ${psQuote(dir)} -ErrorAction SilentlyContinue`,
            ],
            retryHint: '若安装失败：以管理员身份重开 PowerShell，确认 npm 源可访问后重试；回滚后重新执行。',
        };
    }
    const dir = input.installDir ?? '$HOME/.dsh';
    return {
        platform: 'posix',
        steps: ['确认 Node.js ≥ 22', '安装 DSH', '登录并注册设备', '健康检查'],
        commands: [
            'node --version',
            `npm install -g ${pkg}`,
            `dsh login --server ${shQuote(serverUrl)} --name ${shQuote(input.deviceName)}`,
            'dsh doctor --json',
        ],
        healthcheck: 'dsh doctor --json',
        rollback: [`npm uninstall -g ${pkg}`, `rm -rf ${dir}`],
        retryHint: '若权限不足：使用 nvm 或 `npm config set prefix ~/.local` 后重试；回滚后重新执行。',
    };
}
/** 解析 `dsh doctor --json` 输出；非 JSON 时返回 ok=false 并带原始错误。 */
export function parseHealthOutput(stdout) {
    try {
        const parsed = JSON.parse(stdout);
        const agents = Array.isArray(parsed.agents) ? parsed.agents.map(String) : [];
        return { ok: parsed.ok === true, version: typeof parsed.version === 'string' ? parsed.version : null, agents };
    }
    catch {
        return { ok: false, version: null, agents: [], error: '健康检查输出不是合法 JSON' };
    }
}
export async function runHealthCheck(exec, timeoutMs = 5000) {
    let timer;
    try {
        const timeout = new Promise((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error('HEALTH_TIMEOUT')), timeoutMs);
        });
        const result = await Promise.race([exec('dsh', ['doctor', '--json']), timeout]);
        return parseHealthOutput(result.stdout);
    }
    catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
            ok: false,
            version: null,
            agents: [],
            error: message === 'HEALTH_TIMEOUT' ? `健康检查超过 ${timeoutMs}ms` : message,
        };
    }
    finally {
        if (timer)
            clearTimeout(timer);
    }
}
//# sourceMappingURL=index.js.map