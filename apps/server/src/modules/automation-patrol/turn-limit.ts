// Every patrol turn gets 90 minutes by default. The ACP idle watchdog is independent of this budget.
export const DEFAULT_PATROL_MINUTES = 90;
/** 超过上限后，只要仍有有效进展就按该步长续期；上限只是“检查点”，不是“死刑”。 */
export const PATROL_EXTENSION_MINUTES = 30;

const parseMinutes = (value: string | undefined) => {
  const minutes = Number(value);
  return Number.isInteger(minutes) && minutes >= 30 && minutes <= 720 ? minutes : DEFAULT_PATROL_MINUTES;
};

export function patrolTurnLimit(value = process.env['DAXE_PATROL_MAX_MINUTES']) {
  return parseMinutes(value) * 60_000;
}

/**
 * 到点后是否续期：只有“接收后已有首个响应、且最近一次有效进展（工具/文件/提交/验证）在续期窗口内”
 * 才继续原会话；仅心跳、重复回执或无首响应一律不续期。
 * 用户要求：按时限到时仍在正常干活就让它继续，不重开新一轮。
 */
export function patrolKeepGoing(trace: { firstResponseAt?: string; lastProgressAt?: string } | undefined,
  now: number, silenceMs = PATROL_EXTENSION_MINUTES * 60_000) {
  const first = trace?.firstResponseAt ? Date.parse(trace.firstResponseAt) : Number.NaN;
  if (!Number.isFinite(first)) return false;
  const progress = trace?.lastProgressAt ? Date.parse(trace.lastProgressAt) : first;
  return Number.isFinite(progress) && progress <= now && now - Math.max(progress, first) < silenceMs;
}
