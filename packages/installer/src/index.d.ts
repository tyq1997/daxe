/**
 * DSH 安装助手（TAN-9895 / M8-4）：生成安装/健康检查/回滚命令，零依赖、可测试。
 *
 * 产物是纯数据（命令数组 + 说明），由 UI 展示给用户复制执行；
 * `runHealthCheck` 通过注入 exec 调用 `dsh doctor --json` 并解析状态。
 */
export type InstallPlatform = 'windows' | 'posix';
export interface InstallPlanInput {
    platform: InstallPlatform;
    serverUrl: string;
    deviceName: string;
    /** npm 包名（默认 @daex/dsh）；测试/私有源可覆盖。 */
    packageSpec?: string;
    installDir?: string;
}
export interface InstallPlan {
    platform: InstallPlatform;
    steps: string[];
    commands: string[];
    healthcheck: string;
    rollback: string[];
    /** 失败时优先尝试的恢复动作。 */
    retryHint: string;
}
export interface HealthResult {
    ok: boolean;
    version: string | null;
    agents: string[];
    error?: string;
}
export type HealthExec = (command: string, args: string[]) => Promise<{
    stdout: string;
}>;
/** 生成跨平台安装计划：Node 检查 → 安装 DSH → 注册设备 → 健康检查。 */
export declare function buildDshInstallPlan(input: InstallPlanInput): InstallPlan;
/** 解析 `dsh doctor --json` 输出；非 JSON 时返回 ok=false 并带原始错误。 */
export declare function parseHealthOutput(stdout: string): HealthResult;
export declare function runHealthCheck(exec: HealthExec, timeoutMs?: number): Promise<HealthResult>;
