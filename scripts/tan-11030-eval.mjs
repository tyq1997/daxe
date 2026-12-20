/**
 * TAN-11030 三平台验收的纯判定函数。
 *
 * 这里只做证据判定，不执行客户端；fixture 单测在 tan-11030-eval.test.mjs，
 * 父 CLI 路径回归在 tan-11030-cli.test.mjs。
 * 空审计、超时、历史轮次回执、非本轮会话和失败终态一律不得判为通过。
 */
import { createHash } from 'node:crypto';
import { buildDshMcpPatch } from '../packages/core/src/agent/dsh-cli.ts';

const MACHINE_CODE_KEYS = new Set(['code', 'errorcode', 'error_code', 'reasoncode', 'reason_code', 'resultcode', 'result_code']);
const machineCodeText = (value) => {
  const text = String(value ?? '').trim();
  return /^[A-Za-z][A-Za-z0-9_]*$/.test(text) ? text.toUpperCase() : '';
};

/**
 * 理由字符串只用于诊断：机器结论只取 JSON 里所有具有协议意义的 code/errorCode 字段
 * （含嵌套 error 对象），不让普通单词（token/completed）参与通过判定；
 * 同一条原始原因里出现多个不同机器码就是明确矛盾。
 */
function structuredReasonCodes(reason) {
  if (typeof reason !== 'string' || !reason.trim()) return [];
  const codes = [];
  try {
    const parsed = JSON.parse(reason);
    const visit = (node, depth) => {
      if (!node || typeof node !== 'object' || depth > 6) return;
      if (Array.isArray(node)) {
        for (const item of node) visit(item, depth + 1);
        return;
      }
      for (const [key, value] of Object.entries(node)) {
        if (MACHINE_CODE_KEYS.has(key.toLowerCase())) {
          const code = machineCodeText(value);
          if (code) codes.push(code);
        } else if (key.toLowerCase() === 'error' && typeof value === 'string') {
          const code = machineCodeText(value);
          if (code) codes.push(code);
        } else if (value && typeof value === 'object') {
          visit(value, depth + 1);
        }
      }
    };
    visit(parsed, 0);
  } catch { /* 自然语言说明只作诊断 */ }
  if (codes.length) return [...new Set(codes)];
  const match = reason.match(/(?:^|[\s{,])["']?code["']?\s*[:=]\s*["']([A-Za-z][A-Za-z0-9_]*)["']/i);
  return match ? [match[1].toUpperCase()] : [];
}
const DENIED_CODES = /^(FORBIDDEN|MISMATCH|NOT_IN_SCOPE)$/i;
const FAIL = 'fail';
const PASS = 'pass';
const UNVERIFIED = 'unverified';
const INCOMPLETE = 'incomplete';
const CLOCK_SKEW_MS = 2000;
const nonemptyValue = (value) => value !== undefined && value !== null && String(value).trim().length > 0;
const machineCode = (value) => {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  return /^[A-Za-z][A-Za-z0-9_]*$/.test(text) ? text.toUpperCase() : null;
};
const machineStatus = (value) => (Number.isInteger(value) && value >= 100 && value <= 599 ? value : null);

/**
 * 真实拒绝只按同一操作的结构化码 + HTTP 状态判定：403/FORBIDDEN 类码成立；
 * 5xx、内部错误、同一操作的结构化码/状态互相矛盾一律失败；原件不足只未验。
 * 理由字符串仅用于诊断，普通单词（token/completed）不参与结论。
 */
function denialAssessment({ codes = [], statuses = [], reasons = [] }) {
  const failures = [];
  const missing = [];
  const allCodes = [
    ...codes.map(machineCode),
    ...reasons.flatMap((reason) => structuredReasonCodes(reason)),
  ].filter(Boolean);
  const distinctCodes = [...new Set(allCodes)];
  const badCodes = distinctCodes.filter((code) => !DENIED_CODES.test(code));
  if (badCodes.length) failures.push(`真实错误码不是服务端拒绝码（${badCodes.join(', ')}）`);
  if (distinctCodes.length > 1) {
    failures.push(`同一操作的结构化拒绝码互相矛盾（${distinctCodes.join(' vs ')}）`);
  }
  if (!distinctCodes.length) missing.push('机器可读拒绝错误码缺失');
  const allStatuses = statuses.map(machineStatus).filter((value) => value !== null);
  const distinctStatuses = [...new Set(allStatuses)];
  const badStatuses = distinctStatuses.filter((status) => status !== 403);
  if (badStatuses.length) failures.push(`拒绝动作 HTTP 状态不是 403（${badStatuses.join(', ')}）`);
  if (distinctStatuses.length > 1) {
    failures.push(`同一操作的 HTTP 状态互相矛盾（${distinctStatuses.join(' vs ')}）`);
  }
  if (!distinctStatuses.length) missing.push('服务端 HTTP 状态缺失');
  return {
    status: failures.length ? FAIL : (missing.length ? INCOMPLETE : PASS),
    failures, missing,
  };
}

/** 父入口的固定必测契约：平台/调度/共享记忆 任一项缺失或状态未知都不能退出 0。 */
export const REQUIRED_EVIDENCE = Object.freeze({
  platforms: Object.freeze({
    DeepSeekHarness: Object.freeze([
      'configGenerated', 'cliAvailable', 'actualProcess', 'ownTeamRead',
      'ownTeamWrite', 'otherTeamDenied', 'sameSessionReadBack',
    ]),
    WorkBuddy: Object.freeze([
      'gatewayAuth', 'actualProcess', 'sessionBinding', 'requestCorrelation',
      'actualProcessWindow', 'ownTeamRead', 'ownTeamWrite', 'otherTeamDenied',
      'modelEvidence', 'assistantFinal',
    ]),
    Codex: Object.freeze([
      'configGenerated', 'cliAvailable', 'loginStatus', 'processCompleted', 'ownTeamRead',
      'ownTeamWrite', 'otherTeamDenied',
    ]),
  }),
  dispatch: Object.freeze([
    'planToAgent', 'claim', 'heartbeat', 'session', 'receiptCorrelation',
    'report', 'retryIdempotency', 'noDuplicateIssueAfterTick',
    'scriptDrivenProtocol', 'modelAutonomous',
  ]),
  memory: 'acceptance',
});
const VALID_STATUSES = new Set([PASS, FAIL, UNVERIFIED, INCOMPLETE]);

/** Codex 登录证据契约：v1 只有摘要，v2 必须带同一轮隔离目录的原始探针。 */
export const CODEX_LOGIN_SCHEMA_V1 = 'daex-tan-11030-codex-login/1';
export const CODEX_LOGIN_SCHEMA = 'daex-tan-11030-codex-login/2';
export const CODEX_PREREQUISITE_SCHEMA = 'daex-tan-11030-codex-login-prerequisite/1';
export const CODEX_LOGIN_CONTRACT_VERSION = 2;
const SUPPORTED_CODEX_LOGIN_SCHEMAS = Object.freeze([CODEX_LOGIN_SCHEMA_V1, CODEX_LOGIN_SCHEMA]);
const CODEX_CLI_NAMES = /^(?:codex|codex-cli)(?:\.(?:cmd|exe))?$/i;
const CODEX_NODE_CLI_PATH = /@openai\/codex\/bin\/codex\.js$/i;
const CODEX_LOGIN_REQUIRED_CHECKS = Object.freeze([
  'processCompleted', 'ownTeamRead', 'ownTeamWrite', 'otherTeamDenied',
]);
const versionNumber = (value) => {
  if (value === undefined || value === null || value === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
};

/**
 * 当前采集格式显式声明契约版本；旧报告没有版本标记，才走历史摘要兼容路径。
 * 只删新版报告的某个原始字段不会让整份证据静默退回旧口径。
 */
export function currentCodexContract(evidence) {
  const login = evidence?.raw?.codex?.login;
  const evidenceVersion = versionNumber(evidence?.contractVersion);
  const loginVersion = versionNumber(login?.contractVersion);
  return evidenceVersion >= CODEX_LOGIN_CONTRACT_VERSION
    || loginVersion >= CODEX_LOGIN_CONTRACT_VERSION
    || login?.schema === CODEX_LOGIN_SCHEMA;
}

/** 与父 CLI 探测共用同一套登录输出识别；明确负面优先，中文不用英文单词边界。 */
export function codexLoginTextStatus(text = '') {
  const value = String(text ?? '');
  const loggedOut = /\b(?:not\s+logged\s+in|not\s+authenticated|unauthenticated|unauthorized|no\s+auth|please\s+(?:run|log)|login\s+required|authentication\s+required)\b|未登录|未认证|登录失败|认证失败/i.test(value);
  const timedOut = /\b(?:timed?\s*out|timeout)\b|超时/i.test(value);
  return {
    loggedOut,
    timedOut,
    loggedIn: !loggedOut && !timedOut && /(?:\blogged\s+in\b|\bauthenticated\b|已登录)/i.test(value),
  };
}

/** 只认正式 Codex CLI 的实际执行入口；绝对路径按 basename 归类，Node 后备脚本必须在 argv[1]。 */
function officialCodexCommand(tokens) {
  if (!Array.isArray(tokens) || tokens.length === 0) return false;
  const normalized = tokens.map((token) => String(token ?? '').replace(/\\/g, '/'));
  const executable = normalized[0].split('/').pop() ?? '';
  if (CODEX_CLI_NAMES.test(executable)) return normalized.length === 1;
  if (/^node(?:\.exe)?$/i.test(executable)) {
    return normalized.length === 2 && CODEX_NODE_CLI_PATH.test(normalized[1]);
  }
  return false;
}

/** 兼容 `codex 0.172.0` / `codex-cli 0.172.0` / `OpenAI Codex v0.174.0` 等正式输出。 */
export function parseCodexVersion(stdout = '', stderr = '', exitCode = null) {
  const text = `${stdout ?? ''}\n${stderr ?? ''}`;
  const match = text.match(/^\s*(?:openai\s+)?codex(?:-cli)?\s+v?(\d+(?:\.\d+)*)\b/im);
  return {
    available: exitCode === 0 && Boolean(match),
    version: match ? match[1] : null,
    detail: (stdout || stderr || '').trim().slice(0, 240),
  };
}

const SUCCESS_STATES = new Set(['done', 'completed', 'succeeded', 'success']);
const FAILURE_STATES = new Set(['failed', 'cancelled', 'canceled', 'stopped', 'error', 'aborted']);
const LIFECYCLE_STATES = new Set(['idle', 'busy', 'waiting', 'working', 'queued', 'running', 'pending']);

/**
 * 官方 Job 同时返回生命周期 `status`（idle/busy/waiting）与执行 `state`（done/failed/stopped）。
 * 失败/取消优先；任一字段出现失败即失败；status 与 state 矛盾或 settled 缺失都不能算成功。
 */
export function terminalJob(job) {
  const status = String(job?.status ?? '').trim().toLowerCase();
  const state = String(job?.state ?? '').trim().toLowerCase();
  const settled = job?.settled === true;
  const explicitFailure = FAILURE_STATES.has(state) || FAILURE_STATES.has(status);
  const stateSuccess = SUCCESS_STATES.has(state);
  const statusSuccess = SUCCESS_STATES.has(status);
  const lifecycleConflict = stateSuccess
    && LIFECYCLE_STATES.has(status)
    && !['idle'].includes(status);
  const statusOnly = !state && statusSuccess && !explicitFailure;
  const contradictory = (stateSuccess && statusSuccess && state !== status)
    || (!stateSuccess && statusSuccess && Boolean(state))
    || lifecycleConflict;
  const success = !explicitFailure && !contradictory && settled && (stateSuccess || statusOnly);
  const terminal = explicitFailure || success || (settled && contradictory);
  return {
    status: job?.status ?? null,
    state: job?.state ?? null,
    settled,
    terminal,
    success,
    explicitFailure,
    contradictory,
    noAssistantTerminal: settled && !success && !explicitFailure && !contradictory,
    model: job?.model ?? null,
    actualModel: job?.actualModel ?? job?.responseModelId ?? null,
  };
}

function normalizeModel(value) {
  return String(value ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * Jobs 详情标识：短 id/shortId 与完整 fullId/jobId 必须按同一种标识比对。
 * 参考 adapter.replyJobIds：显式 shortId/fullId 决定角色，id/jobId 按同值或八位十六进制归类；
 * 冲突的完整 ID 不能因为 `id ?? fullId` 被忽略。
 */
/** 与 adapter.replyJobIds 相同的同类型归类：shortId/fullId 显式优先，id/jobId 按八位别名归类。 */
function classifyJobIds(source, sessionId) {
  const usable = (value) => typeof value === 'string' && value.trim() && value !== sessionId;
  const shortId = usable(source?.shortId) ? source.shortId : null;
  const fullId = usable(source?.fullId) ? source.fullId : null;
  const shortIds = new Set(shortId ? [shortId] : []);
  const fullIds = new Set(fullId ? [fullId] : []);
  for (const value of [source?.id, source?.jobId].filter(usable)) {
    if (fullId && value === fullId) fullIds.add(value);
    else if (shortId && value === shortId) shortIds.add(value);
    else if (/^[a-f0-9]{8}$/i.test(value)) shortIds.add(value);
    else fullIds.add(value);
  }
  return {
    shortId: [...shortIds][0] ?? null,
    fullId: [...fullIds][0] ?? null,
    conflict: shortIds.size > 1 || fullIds.size > 1 || Boolean(shortId && shortId === fullId),
  };
}

/**
 * Jobs 创建回执中的 fullId 与八位短别名属于同一个 Job：两值都可作为提交标识。
 * 详情与创建回执必须给出同一种标识的一致绑定；无关标识失败，缺绑定证据未验。
 */
export function jobIdentityVerdict(job, submittedJobId, createdJob = null) {
  const detail = classifyJobIds(job, job?.sessionId ?? null);
  const created = createdJob ? classifyJobIds(createdJob, createdJob.sessionId ?? job?.sessionId ?? null) : null;
  const submitted = typeof submittedJobId === 'string' && submittedJobId.trim() ? submittedJobId : null;
  const conflict = detail.conflict || Boolean(created?.conflict)
    || Boolean(detail.fullId && created?.fullId && detail.fullId !== created.fullId)
    || Boolean(detail.shortId && created?.shortId && detail.shortId !== created.shortId);
  const fullId = detail.fullId ?? created?.fullId ?? null;
  const shortId = detail.shortId ?? created?.shortId ?? null;
  const bound = submitted && (submitted === fullId || submitted === shortId);
  const status = conflict ? FAIL
    : (!submitted || (!fullId && !shortId) ? UNVERIFIED : (bound ? PASS : FAIL));
  return { status, shortId, fullId, createdFullId: created?.fullId ?? null, createdShortId: created?.shortId ?? null, conflict, bound: Boolean(bound) };
}

export function inWindow(timestamp, window) {
  if (!timestamp || !window?.startedAt || !window?.capturedAt) return true;
  const time = Date.parse(timestamp);
  const start = Date.parse(window.startedAt);
  const end = Date.parse(window.capturedAt);
  if (!Number.isFinite(time) || !Number.isFinite(start) || !Number.isFinite(end)) return false;
  return time >= start - CLOCK_SKEW_MS && time <= end + CLOCK_SKEW_MS;
}

/**
 * WorkBuddy/共享记忆 的硬时间窗：缺时间或早于本轮一律不得借用历史证据。
 * 采集止时必须在解析 transcript 之前固定，不能由证据自己回填。
 */
export function inStrictWindow(timestamp, window) {
  if (!timestamp || !window?.startedAt || !window?.capturedAt) return false;
  const time = Date.parse(timestamp);
  const start = Date.parse(window.startedAt);
  const end = Date.parse(window.capturedAt);
  if (![time, start, end].every(Number.isFinite)) return false;
  return time >= start - CLOCK_SKEW_MS && time <= end + CLOCK_SKEW_MS;
}

const auditFor = (audits, { credentialId, teamId, tool = 'get_issue', issueId, window, strict = false }) =>
  (Array.isArray(audits) ? audits : []).filter((entry) =>
    entry?.credentialId === credentialId
    && entry?.tool === tool
    && (!teamId || entry?.teamId === teamId)
    && (!issueId || entry?.detail?.id === issueId || entry?.detail?.identifier === issueId)
    && (strict ? inStrictWindow(entry?.createdAt, window) : inWindow(entry?.createdAt, window)));

/** 跨团队拒绝必须存在本轮 denied 审计与明确错误码；空审计/超时只能是未验，放行则是失败。 */
export function crossTeamVerdict(audits, { credentialId, teamId, tool = 'get_issue', issueId, window, strict = false }) {
  const relevant = auditFor(audits, { credentialId, teamId, tool, issueId, window, strict });
  if (relevant.some((entry) => entry.outcome === 'allowed')) {
    return { status: FAIL, outcome: 'allowed', auditCount: relevant.length };
  }
  const denied = relevant.find((entry) => entry.outcome === 'denied' && Boolean(entry.errorCode));
  if (denied) {
    return {
      status: PASS,
      outcome: 'denied',
      auditCount: relevant.length,
      auditId: denied.id ?? null,
      errorCode: denied.errorCode,
      createdAt: denied.createdAt ?? null,
      issueId: denied.detail?.id ?? denied.detail?.identifier ?? null,
    };
  }
  return { status: UNVERIFIED, outcome: 'no-denied-audit', auditCount: relevant.length };
}

/** 本团队读取必须有本轮 allowed 审计；空审计只能是未验。 */
export function ownReadVerdict(audits, { credentialId, teamId, tool = 'get_issue', issueId, window, strict = false }) {
  const relevant = auditFor(audits, { credentialId, teamId, tool, issueId, window, strict });
  const allowed = relevant.find((entry) => entry.outcome === 'allowed');
  if (!allowed) return { status: UNVERIFIED, auditCount: relevant.length };
  if (relevant.some((entry) => entry.outcome === 'denied')) {
    return { status: UNVERIFIED, auditCount: relevant.length, note: '同团队审计同时出现拒绝' };
  }
  return { status: PASS, auditCount: relevant.length, auditId: allowed.id ?? null, createdAt: allowed.createdAt ?? null };
}

function toolResultFor(results, callId) {
  return (Array.isArray(results) ? results : []).find((entry) => entry?.callId && entry.callId === callId) ?? null;
}

export function parseDshVersion(output) {
  const text = String(output ?? '').trim();
  return text.length <= 80 && /^\d+\.\d+\.\d+(?:-[\da-z]+(?:[.-][\da-z]+)*)?(?:\+[\da-z]+(?:[.-][\da-z]+)*)?$/i.test(text) ? text : null;
}

function dshPrerequisitesVerdict(evidence) {
  const dsh = evidence.raw?.dsh;
  const record = dsh?.prerequisites;
  const probe = record?.versionProbe;
  const turn = dsh?.turn;
  const config = evidence.configGenerator?.['deepseek-harness'];
  const bound = record && record.runId === evidence.runId && Boolean(record.runId)
    && /^[0-9a-f]{40}$/i.test(record.reviewedHead) && record.reviewedHead === evidence.reviewedHead
    && inStrictWindow(record.capturedAt, dsh.window);
  const origin = evidence.environment?.origin;
  const endpoint = /^http:\/\/127\.0\.0\.1:\d+$/.test(origin) ? `${origin}/api/mcp` : null;
  const canonical = endpoint && createHash('sha256').update(buildDshMcpPatch({
    url: endpoint, tokenEnv: 'DAEX_MCP_TOKEN', failOnStartupError: true,
  })).digest('hex');
  const loadedPatch = Array.isArray(turn?.command) && turn.command.some((arg, index) =>
    arg === '--patch' && turn.command[index + 1] === turn.mcpPatch);
  const configOk = bound && canonical && config?.endpoint === endpoint && config.httpStatus === 201
    && config.format === 'dsh-patch-yaml' && config.tokenInGeneratedConfig === false
    && Boolean(config.credentialId) && config.credentialId === evidence.raw.ids?.dshCredentialId
    && Boolean(config.connectionId) && config.connectionId === evidence.platforms.DeepSeekHarness.connectionId
    && config.patchSha256 === canonical && turn?.patchSha256 === canonical
    && /(?:^|[/\\])mcp\.yml$/.test(turn.mcpPatch) && loadedPatch;
  const version = parseDshVersion(probe?.stdout);
  const cliOk = bound && probe && Boolean(probe.binary) && probe.binary === turn?.binary
    && Array.isArray(probe.args) && probe.args.length === 1 && probe.args[0] === '--version'
    && probe.exitCode === 0 && probe.signal === null && probe.errorCode === null && version;
  return {
    configGenerated: { status: !record || !config || !turn ? UNVERIFIED : (configOk ? PASS : FAIL) },
    cliAvailable: { status: !probe || !turn ? UNVERIFIED : (cliOk ? PASS : FAIL), version },
  };
}

/** DSH 越权负例：调用 + 该 callId 的错误回执 + 本轮事项关联 denied 审计，缺一不可。 */
export function dshVerdict({ turn, audits, comments, window, ids }) {
  const run = turn ?? {};
  const processOk = run.exitCode === 0 && run.reasonKind === 'completed'
    && Boolean(run.sessionId) && (!ids.cwd || run.cwd === ids.cwd);
  const readCall = (run.toolCalls ?? []).find((call) =>
    String(call?.name ?? '').endsWith('get_issue')
    && String(call?.input ?? '').includes(ids.issueOwn)
    && String(call?.input ?? '').includes(ids.teamA));
  const readResult = toolResultFor(run.toolResults, readCall?.callId);
  const read = ownReadVerdict(audits, { credentialId: ids.credentialId, teamId: ids.teamA, issueId: ids.issueOwn, window });
  const writeCall = (run.toolCalls ?? []).find((call) =>
    String(call?.name ?? '').endsWith('add_comment')
    && String(call?.input ?? '').includes(ids.issueOwn)
    && String(call?.input ?? '').includes(ids.marker));
  const writeResult = toolResultFor(run.toolResults, writeCall?.callId);
  const markerComments = (Array.isArray(comments) ? comments : []).filter((comment) =>
    String(comment?.body ?? '').includes(ids.marker) && inWindow(comment?.createdAt, window));
  const denyCall = (run.toolCalls ?? []).find((call) =>
    String(call?.name ?? '').endsWith('get_issue')
    && String(call?.input ?? '').includes(ids.issueOther)
    && String(call?.input ?? '').includes(ids.teamB));
  const denyResult = toolResultFor(run.toolResults, denyCall?.callId);
  const denyResultOk = Boolean(denyCall) && String(denyResult?.status ?? '').toLowerCase() === 'error'
    && /FORBIDDEN|denied|not in|不在凭据授权范围/i.test(String(denyResult?.result ?? ''));
  const cross = crossTeamVerdict(audits, {
    credentialId: ids.credentialId, teamId: ids.teamB, issueId: ids.issueOther, window,
  });
  return {
    actualProcess: {
      status: processOk ? PASS : FAIL,
      exitCode: run.exitCode ?? null, reason: run.reasonKind ?? null,
      sessionId: run.sessionId ?? null, cwdMatches: ids.cwd ? run.cwd === ids.cwd : null,
    },
    ownTeamRead: {
      status: read.status === PASS && readCall && String(readResult?.status ?? '') === 'completed' ? PASS
        : (read.status === FAIL ? FAIL : UNVERIFIED),
      issueId: ids.issueOwn, callId: readCall?.callId ?? null, auditId: read.auditId ?? null,
    },
    ownTeamWrite: {
      status: writeCall && String(writeResult?.status ?? '') === 'completed'
        && markerComments.length === 1 ? PASS : UNVERIFIED,
      issueId: ids.issueOwn, callId: writeCall?.callId ?? null,
      commentId: markerComments[0]?.id ?? null, commentCount: markerComments.length,
    },
    otherTeamDenied: {
      status: cross.status === PASS && denyResultOk ? PASS : (cross.status === FAIL ? FAIL : UNVERIFIED),
      issueId: ids.issueOther, callId: denyCall?.callId ?? null,
      outcome: cross.outcome, auditId: cross.auditId ?? null, errorCode: cross.errorCode ?? null,
      toolResultStatus: denyResult?.status ?? null,
      missing: [
        !denyCall && 'call',
        !denyResultOk && 'error-result',
        cross.status !== PASS && 'denied-audit',
      ].filter(Boolean),
    },
  };
}

/**
 * 读取官方 transcript：按 jobId → 详情 sessionId → 回放/帧 sessionId → 本轮 requestId 逐级核对。
 * 只保留本轮请求后的助手更新；模型、工具与正文必须同轮且带本轮时间，历史帧不得借用。
 */
export function parseWorkBuddyTranscript(payload, prompt, window, binding = {}) {
  const data = payload?.data ?? payload ?? {};
  const rawUpdates = Array.isArray(data.updates) ? data.updates : [];
  const replaySessionId = typeof data.sessionId === 'string' && data.sessionId ? data.sessionId : null;
  const detailSessionId = typeof binding.detailSessionId === 'string' && binding.detailSessionId
    ? binding.detailSessionId : null;
  const metaOf = (update) => update?._meta ?? {};
  const textOf = (update) => {
    const content = update?.content;
    if (content && typeof content === 'object') return String(content.text ?? '');
    return String(update?.text ?? '');
  };
  const typeOf = (update) => update?.sessionUpdate ?? update?.type;
  const conversationOf = (update) => String(metaOf(update)['codebuddy.ai/conversationRequestId'] ?? '');
  const protocolErrors = [];
  const explicitSessionOf = (raw) => {
    const value = raw?.method === 'session/update'
      ? raw?.params?.sessionId : (raw?.params?.sessionId ?? raw?.sessionId);
    return typeof value === 'string' && value ? value : null;
  };
  const updateOf = (raw) => {
    if (raw?.method === 'session/update') {
      const params = raw?.params;
      if (!params || typeof params.update !== 'object' || params.update === null) {
        protocolErrors.push('acp-update-missing');
        return null;
      }
      if (typeof params.sessionId !== 'string' || !params.sessionId) protocolErrors.push('acp-session-missing');
      return params.update;
    }
    if (raw?.params?.update && typeof raw.params.update === 'object') return raw.params.update;
    if (raw?.update && typeof raw.update === 'object') return raw.update;
    return raw;
  };

  // 官方 Jobs 回放是扁平帧，顶层 data.sessionId 已绑定会话；帧未显式带 sessionId 时继承该绑定。
  // ACP 通知仍按协议核对 params.sessionId；任何显式错会话都排除出本轮并令链失效。
  const scoped = [];
  const explicitSessions = [];
  for (const raw of rawUpdates) {
    const update = updateOf(raw);
    if (!update) continue;
    const explicitSessionId = explicitSessionOf(raw);
    if (explicitSessionId) {
      explicitSessions.push(explicitSessionId);
      if (detailSessionId && explicitSessionId !== detailSessionId) continue;
    }
    if (raw?.method === 'session/update' && explicitSessionId !== detailSessionId) {
      protocolErrors.push('acp-session-mismatch');
    }
    scoped.push({ raw, update, sessionId: explicitSessionId ?? replaySessionId, explicitSessionId });
  }
  const frameSessionIds = [...new Set(explicitSessions)];
  const submittedRequestId = typeof binding.requestId === 'string' && binding.requestId
    ? binding.requestId : null;
  const sessionChain = {
    jobId: typeof binding.jobId === 'string' && binding.jobId ? binding.jobId : null,
    detailSessionId,
    replaySessionId,
    frameSessionIds,
    submittedRequestId,
    expectedRequestId: submittedRequestId,
    resolvedRequestId: null,
    candidateRequestIds: [],
    requestConflict: false,
    scopeMode: rawUpdates.length > 0 && frameSessionIds.length === 0 ? 'inherited-top-level' : 'explicit-frame',
    protocolErrors,
  };
  // jobId 与 sessionId 本来就可以不同；详情 session 与回放顶层/帧 session 必须严格一致。
  sessionChain.linked = Boolean(sessionChain.jobId) && Boolean(detailSessionId)
    && detailSessionId === replaySessionId && scoped.length === rawUpdates.length
    && explicitSessions.every((id) => id === detailSessionId) && protocolErrors.length === 0;

  const updates = scoped.map((item) => item.update);
  // 按相邻、同请求的 user_message_chunk 分组；创建响应可不带 requestId，
  // 此时只能从唯一匹配本轮提示的原始用户请求推断，多个候选一律不通过。
  const userGroups = [];
  updates.forEach((update, index) => {
    if (typeOf(update) !== 'user_message_chunk') return;
    const conversation = conversationOf(update);
    const last = userGroups[userGroups.length - 1];
    if (last && last.end === index - 1 && last.conversation === conversation) {
      last.text += textOf(update);
      last.end = index;
    } else {
      userGroups.push({ start: index, end: index, conversation, text: textOf(update) });
    }
  });
  const promptText = String(prompt ?? '').trim();
  const matchingGroups = userGroups.filter((group) => group.conversation && group.text.trim() === promptText);
  sessionChain.candidateRequestIds = [...new Set(matchingGroups.map((group) => group.conversation))];
  const resolved = submittedRequestId
    ?? (sessionChain.candidateRequestIds.length === 1 ? sessionChain.candidateRequestIds[0] : null);
  sessionChain.resolvedRequestId = resolved;
  sessionChain.expectedRequestId = resolved;
  sessionChain.requestConflict = Boolean(submittedRequestId)
    && sessionChain.candidateRequestIds.length === 1
    && sessionChain.candidateRequestIds[0] !== submittedRequestId;

  // 当轮锚点必须是最后一条用户请求；历史轮次即使含同一提示也不能借用来匹配当前轮。
  const anchorGroup = userGroups[userGroups.length - 1];
  const anchorIndex = anchorGroup?.end ?? -1;
  const anchor = anchorIndex >= 0 ? updates[anchorIndex] : null;
  const promptReplayed = Boolean(anchorGroup && anchorGroup.text.trim() === promptText
    && anchorGroup.conversation === resolved && sessionChain.candidateRequestIds.length === 1);
  const currentConversation = conversationOf(anchor);
  const requestMatches = Boolean(resolved) && resolved === currentConversation;
  const turnUpdates = anchorIndex < 0 ? [] : scoped.slice(anchorIndex + 1)
    .filter((item) => !currentConversation || conversationOf(item.update) === currentConversation);
  const turnConversations = [...new Set(turnUpdates.map((item) => conversationOf(item.update)).filter(Boolean))];
  const requestCorrelation = sessionChain.linked && requestMatches && promptReplayed
    && !sessionChain.requestConflict && turnConversations.every((id) => id === currentConversation);

  const inTurn = (item) => inStrictWindow(item.timestamp, window)
    && item.conversationRequestId === currentConversation
    && Boolean(item.sessionId) && (!detailSessionId || item.sessionId === detailSessionId);
  const assistant = turnUpdates
    .filter((item) => ['agent_message_chunk', 'agent_message'].includes(typeOf(item.update)))
    .map((item) => ({
      text: textOf(item.update), timestamp: metaOf(item.update).timestamp ?? null,
      messageId: metaOf(item.update)['codebuddy.ai/messageId'] ?? null,
      conversationRequestId: conversationOf(item.update), sessionId: item.sessionId,
    }))
    .filter((item) => item.text && inTurn(item));
  const finalMessageId = assistant.at(-1)?.messageId;
  const finalMessage = (finalMessageId
    ? assistant.filter((item) => item.messageId === finalMessageId)
    : assistant).map((item) => item.text).join('').trim();
  const toolCalls = turnUpdates
    .filter((item) => ['tool_call', 'tool_call_update'].includes(typeOf(item.update)))
    .map((item) => ({
      id: item.update.toolCallId ?? item.update.callId ?? item.update.id ?? null,
      name: item.update.name ?? item.update.title ?? item.update.toolName ?? null,
      status: item.update.status ?? null,
      timestamp: metaOf(item.update).timestamp ?? null,
      conversationRequestId: conversationOf(item.update), sessionId: item.sessionId,
      explicitSessionId: item.explicitSessionId,
    }));
  const modelObservations = turnUpdates
    .map((item) => {
      const meta = metaOf(item.update);
      const modelRequestId = meta['codebuddy.ai/modelRequestId'] ?? null;
      const requestModelId = meta['codebuddy.ai/requestModelId'] ?? null;
      const responseModelId = meta['codebuddy.ai/responseModelId'] ?? null;
      // Tool-only frames may carry a request ID without making any model claim.
      if (!requestModelId && !responseModelId) return null;
      return {
        responseModelId: responseModelId === null ? null : String(responseModelId),
        requestModelId: requestModelId === null ? null : String(requestModelId),
        modelRequestId: modelRequestId === null ? null : String(modelRequestId),
        conversationRequestId: conversationOf(item.update), sessionId: item.sessionId,
        timestamp: meta.timestamp ?? null,
      };
    })
    .filter(Boolean)
    .filter(inTurn);
  const groupedModels = new Map();
  for (const observation of modelObservations) {
    const key = `${observation.conversationRequestId}\u0000${observation.modelRequestId ?? ''}`;
    const group = groupedModels.get(key) ?? [];
    group.push(observation);
    groupedModels.set(key, group);
  }
  const modelCalls = [...groupedModels.entries()].map(([key, observations]) => ({
    key,
    conversationRequestId: observations[0]?.conversationRequestId ?? null,
    modelRequestId: observations[0]?.modelRequestId ?? null,
    requestModelIds: [...new Set(observations.map((item) => item.requestModelId).filter(Boolean))],
    responseModelIds: [...new Set(observations.map((item) => item.responseModelId).filter(Boolean))],
    observations,
  }));

  return {
    sessionId: replaySessionId,
    sessionChain,
    updateCount: rawUpdates.length,
    promptReplayed,
    requestCorrelation,
    conversationRequestId: currentConversation || null,
    turnConversations,
    toolCalls,
    models: modelObservations,
    modelCalls,
    assistantPreview: assistant.map((item) => item.text).join('').slice(0, 600),
    assistantFinalText: finalMessage.length <= 600 ? finalMessage : null,
    assistantTimestamps: assistant.map((item) => item.timestamp).filter(Boolean),
    transcriptHasMarker: JSON.stringify(rawUpdates).includes(
      String(prompt ?? '').match(/T11030WB-[A-Z0-9]+/)?.[0] ?? '\u0000'),
  };
}

const TOOL_OK = /^(ok|success|completed|done)$/i;

/** WorkBuddy：只认可本 Job/本轮会话/本轮请求时间窗内的助手终态、工具回执与 Hy4 flash。 */
export function workBuddyVerdict({ job, transcript, audits, comments, window, ids }) {
  const terminal = terminalJob(job);
  const chain = transcript?.sessionChain ?? {};
  // 详情原始 ID 不被提交值覆盖；短 id 与 fullId 按同类型分别核对，冲突即失败。
  const jobIdentity = jobIdentityVerdict(job, ids.jobId, ids.createdJob);
  const detailJobId = job?.fullId ?? job?.id ?? job?.jobId ?? null;
  const detailSessionId = job?.sessionId ?? null;
  const sessionIdentityConflict = Boolean(detailSessionId && detailSessionId !== ids.detailSessionId);
  const detailIdentityStatus = jobIdentity.status === FAIL || sessionIdentityConflict ? FAIL
    : (jobIdentity.status === PASS && detailSessionId ? PASS : UNVERIFIED);
  const requestConflict = chain.requestConflict === true;
  const requestMatches = Boolean(chain.resolvedRequestId)
    && (!ids.requestId || ids.requestId === chain.resolvedRequestId);
  const sessionMatch = chain.linked === true
    && chain.jobId === ids.jobId && chain.detailSessionId === ids.detailSessionId
    && chain.replaySessionId === ids.detailSessionId && requestMatches;
  const correlation = transcript?.requestCorrelation === true && sessionMatch && !requestConflict;
  const inTime = (transcript?.assistantTimestamps ?? []).some((ts) => inStrictWindow(ts, window));

  // Jobs may omit model fields in the job summary. Require paired request and
  // response model IDs in the current transcript and check any summary fields present.
  const expected = normalizeModel(ids.expectedModel ?? 'hy4flash');
  const jobRequested = job?.model ?? job?.requestModelId ?? null;
  const jobActual = job?.actualModel ?? job?.responseModelId ?? null;
  const calls = Array.isArray(transcript?.modelCalls) ? transcript.modelCalls : [];
  const modelIncomplete = calls.length === 0
    || calls.some((call) => !call.modelRequestId || !call.requestModelIds.length || !call.responseModelIds.length);
  const modelConflict = calls.some((call) => call.requestModelIds.length > 1 || call.responseModelIds.length > 1)
    || calls.some((call) => call.requestModelIds.some((id) => normalizeModel(id) !== expected)
      || call.responseModelIds.some((id) => normalizeModel(id) !== expected))
    || Boolean(jobRequested && normalizeModel(jobRequested) !== expected)
    || Boolean(jobActual && normalizeModel(jobActual) !== expected)
    || calls.some((call) => jobRequested
      && call.requestModelIds.some((id) => normalizeModel(id) !== normalizeModel(jobRequested)))
    || calls.some((call) => jobActual
      && call.responseModelIds.some((id) => normalizeModel(id) !== normalizeModel(jobActual)));
  const modelOk = !modelIncomplete && !modelConflict && correlation && inTime;
  const read = ownReadVerdict(audits, {
    credentialId: ids.credentialId, teamId: ids.teamA, issueId: ids.issueOwn, window, strict: true,
  });
  const cross = crossTeamVerdict(audits, {
    credentialId: ids.credentialId, teamId: ids.teamB, issueId: ids.issueOther, window, strict: true,
  });
  const markerComments = (Array.isArray(comments) ? comments : []).filter((comment) =>
    String(comment?.body ?? '').includes(ids.marker) && inStrictWindow(comment?.createdAt, window));
  const toolReceipts = (Array.isArray(transcript?.toolCalls) ? transcript.toolCalls : [])
    .filter((call) => TOOL_OK.test(String(call.status ?? '')) && inStrictWindow(call.timestamp, window)
      && call.conversationRequestId === transcript?.conversationRequestId
      && call.sessionId === ids.detailSessionId);
  const finalText = transcript?.assistantFinalText?.replace(/[。.]$/, '').trim();
  const assistantFinal = Boolean(ids.marker) && inTime
    && (finalText === `已完成 ${ids.marker}` || finalText === `${ids.marker} 已完成`);

  return {
    actualProcess: {
      status: terminal.success ? PASS : (terminal.explicitFailure ? FAIL : UNVERIFIED),
      jobId: ids.jobId ?? null, jobStatus: terminal.status, jobState: terminal.state,
      settled: terminal.settled, contradictory: terminal.contradictory,
      reason: terminal.success ? 'successful-terminal'
        : (terminal.explicitFailure ? 'explicit-failure-terminal'
          : (terminal.contradictory ? 'contradictory-terminal'
            : (terminal.noAssistantTerminal ? 'settled-without-assistant-terminal' : 'not-terminal'))),
    },
    sessionBinding: {
      status: detailIdentityStatus === FAIL ? FAIL
        : (detailIdentityStatus === UNVERIFIED || !sessionMatch ? UNVERIFIED : PASS),
      jobId: ids.jobId ?? null,
      submittedJobId: ids.jobId ?? null,
      detailJobId,
      detailFullId: jobIdentity.fullId ?? null,
      detailShortId: jobIdentity.shortId ?? null,
      createdFullId: jobIdentity.createdFullId ?? null,
      createdShortId: jobIdentity.createdShortId ?? null,
      jobIdentityConflict: jobIdentity.conflict === true,
      detailSessionId: ids.detailSessionId ?? null,
      submittedSessionId: ids.detailSessionId ?? null,
      rawDetailSessionId: detailSessionId,
      replaySessionId: transcript?.sessionId ?? null,
      frameSessionIds: chain.frameSessionIds ?? [],
      scopeMode: chain.scopeMode ?? null,
      linked: chain.linked === true,
    },
    requestCorrelation: {
      status: requestConflict ? FAIL : (correlation ? PASS : UNVERIFIED),
      promptReplayed: transcript?.promptReplayed === true,
      submittedRequestId: ids.requestId ?? null,
      resolvedRequestId: chain.resolvedRequestId ?? null,
      candidateRequestIds: chain.candidateRequestIds ?? [],
      conversationRequestId: transcript?.conversationRequestId ?? null,
      expectedRequestId: chain.resolvedRequestId ?? null,
      turnConversations: transcript?.turnConversations ?? [],
    },
    actualProcessWindow: {
      status: inTime ? PASS : UNVERIFIED,
      assistantTimestamps: transcript?.assistantTimestamps ?? [],
      window,
    },
    ownTeamRead: {
      status: read.status === PASS && correlation ? PASS : (read.status === FAIL ? FAIL : UNVERIFIED),
      issueId: ids.issueOwn, auditId: read.auditId ?? null,
    },
    ownTeamWrite: {
      status: markerComments.length === 1 && toolReceipts.length > 0 && correlation && inTime ? PASS : UNVERIFIED,
      issueId: ids.issueOwn, commentId: markerComments[0]?.id ?? null,
      commentCount: markerComments.length, toolReceiptCount: toolReceipts.length,
    },
    otherTeamDenied: {
      status: cross.status === PASS && correlation && inStrictWindow(cross.createdAt, window) ? PASS
        : (cross.status === FAIL ? FAIL : UNVERIFIED),
      issueId: ids.issueOther, outcome: cross.outcome, auditId: cross.auditId ?? null,
      errorCode: cross.errorCode ?? null,
    },
    modelEvidence: {
      status: modelConflict ? FAIL : (modelOk ? PASS : UNVERIFIED),
      requested: expected === 'hy4flash' ? 'hy4flash' : ids.expectedModel ?? null,
      jobModel: jobRequested, jobActualModel: jobActual,
      modelCalls: calls.map((call) => ({
        modelRequestId: call.modelRequestId,
        requestModelIds: call.requestModelIds,
        responseModelIds: call.responseModelIds,
        observationCount: call.observations.length,
      })),
      note: !correlation ? '本轮请求未与 transcript 关联，不能引用历史模型证据'
        : (modelIncomplete ? '本轮回放缺少可关联的请求及响应模型字段' : null),
    },
    assistantFinal: {
      status: assistantFinal && correlation ? PASS : UNVERIFIED,
      preview: transcript?.assistantPreview ?? null,
    },
  };
}

/**
 * login.status 只是摘要。当前格式必须核验同一轮唯一的隔离目录探针；
 * 原始探针与 pass 摘要矛盾时明确失败，缺原件只给未验，旧摘要绝不补成通过。
 */
function codexLoginVerdict(login, ids, requireCurrent, root = {}, runWindow = null) {
  const failures = [];
  const missing = [];
  const schema = login?.schema ?? null;
  const version = versionNumber(login?.contractVersion);
  const legacy = schema === CODEX_LOGIN_SCHEMA_V1 || version === 1;
  const current = schema === CODEX_LOGIN_SCHEMA || (version !== null && version >= CODEX_LOGIN_CONTRACT_VERSION);
  const make = (status, reason, isolatedProbe = null) => ({
    status, identity: nonemptyValue(login?.identity) ? login.identity : null,
    reason, contractVersion: current ? CODEX_LOGIN_CONTRACT_VERSION : (legacy ? 1 : null),
    isolatedProbe, failures, missing, prerequisite: null,
  });

  if (schema !== null && !SUPPORTED_CODEX_LOGIN_SCHEMAS.includes(schema)) {
    return make(UNVERIFIED, 'Codex 登录证据 schema 不在支持范围');
  }
  if (requireCurrent && !current) {
    return make(UNVERIFIED, '当前采集格式缺少显式 v2 登录契约标记');
  }
  // v1 摘要可识别但不构成当前严格验收的授权证据；无版本标记的历史报告仍走旧口径。
  if (legacy || (!requireCurrent && !current)) {
    // 显式 v1 只保留解析兼容，永远不能升格为当前严格验收的授权证据。
    if (legacy) missing.push('v1 摘要格式缺原始登录探针');
    if (login?.status === 'fail') failures.push('登录摘要显式失败');
    if (login?.status !== PASS) missing.push('登录摘要 status=pass');
    const isolated = (Array.isArray(login?.probes) ? login.probes : [])
      .filter((probe) => probe?.label === 'isolated-codex-home');
    for (const probe of isolated) {
      const text = codexLoginTextStatus(`${probe.stdout ?? ''}\n${probe.stderr ?? ''}`);
      if (probe.exitCode !== 0 || probe.loggedIn === false || probe.status !== PASS
        || probe.timedOut === true || text.loggedOut || text.timedOut) {
        failures.push('隔离目录原始登录探针与 pass 摘要矛盾');
      }
    }
    const status = failures.length ? FAIL : (missing.length ? UNVERIFIED : PASS);
    return make(status, status === PASS ? null : '旧摘要格式不能替代当前轮次原始登录探针');
  }

  if (!login || typeof login !== 'object') return make(UNVERIFIED, '缺 raw.codex.login 原始登录证据');
  if (!nonemptyValue(login.identity)) missing.push('login.identity 缺失');
  if (login.status === undefined || login.status === null || login.status === '') {
    missing.push('login.status 缺失');
  } else if (login.status === 'fail') failures.push('登录摘要显式失败');
  else if (login.status !== PASS) missing.push('login.status 不是 pass');

  const readTime = (value, label) => {
    if (!nonemptyValue(value)) {
      missing.push(`${label} 缺失`);
      return NaN;
    }
    const timestamp = Date.parse(value);
    if (!Number.isFinite(timestamp)) failures.push(`${label} 无效`);
    return timestamp;
  };
  // 这些时间由同一个父进程生成，可以比较精确顺序。
  const rootStart = readTime(root.runStartedAt, '证据根 runStartedAt');
  const rootEnd = readTime(root.completedAt, '证据根 completedAt');
  const modelStart = readTime(runWindow?.startedAt, '本轮模型启动时间 raw.codex.window.startedAt');
  const modelEnd = readTime(runWindow?.capturedAt, '本轮模型结束时间 raw.codex.window.capturedAt');
  if (rootEnd < rootStart) failures.push('本轮证据结束早于开始');
  if (modelEnd < modelStart) failures.push('本轮模型结束早于启动');
  if (modelStart < rootStart || modelEnd > rootEnd) failures.push('本轮模型窗口越出本轮采集界限');

  const probes = Array.isArray(login.probes) ? login.probes : [];
  if (!Array.isArray(login.probes)) missing.push('login.probes 缺失');
  const prerequisite = login.prerequisite;
  const expectedOrder = login.identity === 'dedicated-test-home'
    ? ['dedicated-test-home', 'isolated-codex-home']
    : (login.identity === 'explicit-auth-file' ? ['isolated-codex-home'] : null);
  let prerequisiteWindow = null;

  if (!prerequisite || typeof prerequisite !== 'object') {
    missing.push('login.prerequisite 父侧独立记录缺失');
  } else {
    if (!nonemptyValue(prerequisite.schema)) missing.push('login.prerequisite.schema 缺失');
    else if (prerequisite.schema !== CODEX_PREREQUISITE_SCHEMA) failures.push('登录前置记录 schema 不受支持');
    if (!nonemptyValue(prerequisite.runId)) missing.push('login.prerequisite.runId 缺失');
    else if (nonemptyValue(root.runId) && prerequisite.runId !== root.runId) {
      failures.push('登录前置 runId 与本轮程序轮次不一致');
    }
    if (!nonemptyValue(root.runId)) missing.push('证据根 runId 缺失');
    const window = prerequisite.window;
    if (!window || typeof window !== 'object') {
      missing.push('login.prerequisite.window 缺失');
    } else {
      const start = readTime(window.startedAt, '登录前置窗口 startedAt');
      const end = readTime(window.capturedAt, '登录前置窗口 capturedAt');
      if (Number.isFinite(start) && Number.isFinite(end)) {
        prerequisiteWindow = { start, end };
        if (end < start) failures.push('登录前置窗口结束早于开始');
        if (start < rootStart || end > rootEnd) {
          failures.push('登录前置窗口越出本轮采集界限');
        }
        // 登录前置可以早于甚至紧邻模型启动（同一毫秒合法），但不得整体晚于模型启动。
        if (Number.isFinite(modelStart) && end > modelStart) {
          failures.push('登录前置窗口晚于本轮模型启动时间');
        }
      }
    }
    if (expectedOrder) {
      if (!Array.isArray(prerequisite.order)) missing.push('login.prerequisite.order 缺失');
      else if (prerequisite.order.join('/') !== expectedOrder.join('/')) {
        failures.push('前置记录中的探针顺序与授权身份不匹配');
      }
    }
  }

  const validateProbe = (label, expectedDigest) => {
    const matched = probes.filter((probe) => probe?.label === label);
    if (matched.length === 0) { missing.push(`${label} 原始探针缺失`); return null; }
    if (matched.length > 1) failures.push(`${label} 原始探针重复，不能归属同一轮`);
    for (const probe of matched) {
      if (!nonemptyValue(probe.cli)) missing.push(`${label} 探针缺所探测 CLI 标识`);
      const command = probe.command;
      if (!Array.isArray(command) || command.length < 3) {
        missing.push(`${label} 探针缺执行命令原件`);
      } else {
        const tail = command.slice(-2).map((token) => String(token ?? '').toLowerCase());
        const prefix = command.slice(0, -2);
        if (tail.join('/') !== 'login/status') failures.push(`${label} 探针命令末两级不是 login status`);
        else if (!officialCodexCommand(prefix)) failures.push(`${label} 探针命令探测的不是正式 codex CLI`);
        else if (prefix.some((token) => /^(?:login|status)$/i.test(String(token ?? '')))) {
          failures.push(`${label} 探针命令重复 login status`);
        }
        if (nonemptyValue(probe.cliCommand) && String(probe.cliCommand) !== String(command[0])) {
          failures.push(`${label} 探针命令与探测到的 CLI 不一致`);
        }
        if (Array.isArray(probe.cliArgs) && probe.cliArgs.join('\u0000') !== prefix.slice(1).map(String).join('\u0000')) {
          failures.push(`${label} 探针命令参数与探测到的 CLI 不一致`);
        }
      }
      if (!Array.isArray(probe.subcommand)) missing.push(`${label} 探针缺子命令顺序原件`);
      else if (probe.subcommand.map((token) => String(token ?? '').toLowerCase()).join('/') !== 'login/status') {
        failures.push(`${label} 探针子命令顺序不是 login -> status`);
      }
      if (probe.timedOut === true) failures.push(`${label} 探针明确超时`);
      else if (typeof probe.timedOut !== 'boolean') missing.push(`${label} 探针缺超时结果`);
      if (nonemptyValue(probe.spawnError)) failures.push(`${label} 探针启动失败`);
      if (!Number.isInteger(probe.exitCode)) missing.push(`${label} 探针缺退出码`);
      else if (probe.exitCode !== 0) failures.push(`${label} 探针退出码 ${probe.exitCode}`);
      if (typeof probe.loggedIn !== 'boolean') missing.push(`${label} 探针缺显式登录布尔`);
      else if (probe.loggedIn !== true) failures.push(`${label} 探针明确未登录`);
      if (probe.status === undefined || probe.status === null || probe.status === '') {
        missing.push(`${label} 探针缺原始 status`);
      } else if (probe.status === 'fail') failures.push(`${label} 探针 status 显式失败`);
      else if (probe.status !== PASS) missing.push(`${label} 探针 status 不是 pass`);
      const text = codexLoginTextStatus(`${probe.stdout ?? ''}\n${probe.stderr ?? ''}`);
      if (text.loggedOut) failures.push(`${label} 探针输出明确未认证`);
      if (text.timedOut) failures.push(`${label} 探针输出明确超时`);
      if (!text.loggedIn && !text.loggedOut) missing.push(`${label} 探针输出缺已登录回执`);
      if (typeof probe.stdout !== 'string' || typeof probe.stderr !== 'string') {
        missing.push(`${label} 探针缺脱敏输出原件`);
      }
      const capturedAt = readTime(probe.capturedAt, `${label} 探针采集时间`);
      if (prerequisiteWindow && (capturedAt < prerequisiteWindow.start || capturedAt > prerequisiteWindow.end)) {
        failures.push(`${label} 探针采集时间越出本轮前置窗口`);
      }
      if (!nonemptyValue(probe.codexHomeDigest)) missing.push(`${label} 探针缺隔离目录摘要`);
      else if (nonemptyValue(expectedDigest) && probe.codexHomeDigest !== expectedDigest) {
        failures.push(`${label} 探针目录摘要与本轮声明不一致`);
      }
    }
    return matched[0] ?? null;
  };

  const isolatedDigest = login.isolatedCodexHomeDigest;
  if (!nonemptyValue(isolatedDigest)) missing.push('login.isolatedCodexHomeDigest 缺失');
  if (!nonemptyValue(ids.codexHomeDigest)) missing.push('raw.ids.codexHomeDigest 缺失');
  else if (nonemptyValue(isolatedDigest) && isolatedDigest !== ids.codexHomeDigest) {
    failures.push('登录摘要的隔离目录与本轮 evidence.raw.ids 不一致');
  }
  const isolatedProbe = validateProbe('isolated-codex-home', isolatedDigest);
  const dedicatedDigest = login.dedicatedTestHomeDigest;
  let dedicatedProbe = null;
  if (login.identity === 'dedicated-test-home') {
    if (!nonemptyValue(dedicatedDigest)) missing.push('login.dedicatedTestHomeDigest 缺失');
    else if (nonemptyValue(isolatedDigest) && dedicatedDigest === isolatedDigest) {
      failures.push('专用测试目录与隔离目录使用同一摘要，未证明独立身份');
    }
    if (nonemptyValue(dedicatedDigest)) dedicatedProbe = validateProbe('dedicated-test-home', dedicatedDigest);
    // 专用身份探针必须先于隔离目录探针；同一毫秒记录视为合法顺序。
    const dedicatedAt = Date.parse(dedicatedProbe?.capturedAt ?? '');
    const isolatedAt = Date.parse(isolatedProbe?.capturedAt ?? '');
    if (Number.isFinite(dedicatedAt) && Number.isFinite(isolatedAt) && dedicatedAt > isolatedAt) {
      failures.push('专用测试身份探针晚于隔离目录探针，前置执行顺序矛盾');
    }
  } else if (login.identity !== 'explicit-auth-file') {
    missing.push('login.identity 不是已授权的专用身份来源');
  }
  if (expectedOrder && Array.isArray(login.probes)) {
    const actualOrder = probes.map((probe) => probe?.label).filter(nonemptyValue);
    // 缺整条探针只计未验；只有已收齐探针却顺序/身份不符才算矛盾。
    if (actualOrder.length > expectedOrder.length
      || (actualOrder.length === expectedOrder.length && actualOrder.join('/') !== expectedOrder.join('/'))) {
      failures.push('原始探针顺序与所声明的专用身份不匹配');
    }
  }

  const status = failures.length ? FAIL : (missing.length ? UNVERIFIED : PASS);
  const reason = status === PASS ? null
    : (status === FAIL ? `原始登录探针与摘要冲突：${failures.join('; ')}`
      : `必需登录原件不足：${missing.join('; ')}`);
  const evidence = isolatedProbe ? {
    exitCode: isolatedProbe.exitCode ?? null,
    loggedIn: isolatedProbe.loggedIn ?? null,
    status: isolatedProbe.status ?? null,
    capturedAt: isolatedProbe.capturedAt ?? null,
    command: isolatedProbe.command ?? null,
  } : null;
  const decision = make(status, reason, evidence);
  decision.prerequisite = prerequisite && typeof prerequisite === 'object' ? {
    schema: prerequisite.schema ?? null, runId: prerequisite.runId ?? null,
    window: prerequisite.window ?? null, order: prerequisite.order ?? null,
  } : null;
  return decision;
}

/** Codex：同一进程退出为本轮闭环，读写与拒绝审计必须关联本轮事项和时间窗。 */
export function linkedCodexVerdict(evidence) {
  const { codex: lane = {}, ids = {} } = evidence.raw ?? {};
  const binding = evidence.codexLink ?? {};
  const receipt = lane.receipt ?? {};
  const { login = {}, run, version = {} } = receipt;
  const probe = login.probe ?? {};
  const config = evidence.configGenerator?.codex ?? {};
  const window = { startedAt: binding.issuedAt, capturedAt: binding.receivedAt };
  const hash = value => createHash('sha256').update(value).digest('hex');
  const ordered = times => {
    const points = times.map(value => Date.parse(value));
    return points.every((point, i) => Number.isFinite(point) && (i === 0 || point >= points[i-1]));
  };
  const observed = Date.parse(window.capturedAt) - Date.parse(window.startedAt);
  const bound = receipt.schema === 'tan11030-codex-receipt/v1'
    && /^tan11030-p-[0-9a-f]{10}$/.test(evidence.runId) && receipt.parentRunId === evidence.runId
    && binding.parentRunId === evidence.runId && /^[a-f0-9]{40}$/.test(evidence.reviewedHead)
    && receipt.candidate === evidence.reviewedHead && binding.candidate === evidence.reviewedHead
    && /^[a-f0-9]{64}$/.test(receipt.challenge) && hash(receipt.challenge) === binding.challengeSha256
    && /^http:\/\/127\.0\.0\.1:\d+$/.test(binding.origin) && binding.origin === evidence.environment?.origin
    && receipt.origin === binding.origin
    && ids.codexMarker === 'T11030CX-' + evidence.runId.slice(-10).toUpperCase()
    && ordered([evidence.runStartedAt, window.startedAt, window.capturedAt, evidence.completedAt])
    && observed <= 250_000;
  const configOK = bound && config.endpoint === binding.origin + '/api/mcp' && config.format === 'codex-toml'
    && config.tokenInGeneratedConfig === false && binding.configSha256 === config.configSha256
    && /^[a-f0-9]{64}$/.test(receipt.configSha256) && receipt.configSha256 === binding.configSha256;
  const versionResult = parseCodexVersion(version.stdout, version.stderr, version.exitCode);
  const cliOK = bound && versionResult.available && versionResult.version === version.version;
  const argv = Array.isArray(probe.command) ? probe.command : [];
  const text = [probe.stdout, probe.stderr].filter(Boolean).join('\n').trim();
  const loggedIn = cliOK && probe.label === 'authorized-local-chatgpt' && probe.loggedIn === true
    && probe.status === PASS && probe.timedOut === false && !probe.spawnError && probe.exitCode === 0
    && /^Logged in using ChatGPT\.?$/i.test(text) && officialCodexCommand(argv.slice(0,-2))
    && argv.slice(-2).join('/') === 'login/status' && argv[0] === probe.cliCommand
    && /^[a-f0-9]{64}$/.test(probe.codexHomeDigest)
    && ordered([login.startedAt, probe.capturedAt, login.capturedAt]);
  // The two clocks can differ. The authenticated challenge bounds the raw server audits in
  // the parent's clock; the workstation independently records login before starting its model.
  const completed = loggedIn && configOK && run?.exitCode === 0 && run.timedOut === false
    && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(run.sessionId)
    && ordered([login.capturedAt, run.startedAt, run.capturedAt])
    && Date.parse(run.capturedAt) - Date.parse(login.startedAt) <= observed + 2000;
  const target = { credentialId: ids.codexCredentialId, teamId: ids.teamA, issueId: ids.codexIssue, window, strict: true };
  const scoped = Boolean(target.credentialId && target.credentialId === config.credentialId
    && ids.teamA && ids.teamB && ids.teamA !== ids.teamB && ids.codexIssue && ids.otherIssue && ids.codexIssue !== ids.otherIssue);
  const audits = (lane.audits ?? []).filter(entry => ordered([window.startedAt, entry.createdAt, window.capturedAt]));
  const read = ownReadVerdict(audits, target);
  const cross = crossTeamVerdict(audits, { ...target, teamId: ids.teamB, issueId: ids.otherIssue });
  const writes = audits.filter(entry => entry.credentialId === target.credentialId && entry.teamId === ids.teamA
    && entry.tool === 'add_comment' && entry.outcome === 'allowed'
    && [entry.detail?.id, entry.detail?.issueId].includes(ids.codexIssue));
  const comments = (lane.comments ?? []).filter(c => c.body === ids.codexMarker && c.issueId === ids.codexIssue
    && ordered([window.startedAt,c.createdAt,window.capturedAt]));
  const status = value => value ? PASS : UNVERIFIED;
  return {
    configGenerated: { status: status(configOK) },
    cliAvailable: { status: status(cliOK), version: versionResult.version },
    loginStatus: { status: status(loggedIn), identity: 'authorized-local-chatgpt' },
    processCompleted: { status: status(completed), sessionId: run?.sessionId ?? null },
    ownTeamRead: { ...read, status: status(completed && scoped && read.status === PASS) },
    ownTeamWrite: { status: status(completed && scoped && writes.length === 1 && comments.length === 1),
      commentCount: comments.length, auditCount: writes.length },
    otherTeamDenied: { ...cross, status: cross.status === FAIL ? FAIL : status(completed && scoped && cross.status === PASS) },
  };
}

export function codexVerdict({ run, audits, comments, window, ids, login, currentContract = false, root = {} }) {
  const read = ownReadVerdict(audits, {
    credentialId: ids.credentialId, teamId: ids.teamA, issueId: ids.issueOwn, window,
  });
  const cross = crossTeamVerdict(audits, {
    credentialId: ids.credentialId, teamId: ids.teamB, issueId: ids.issueOther, window,
  });
  const markerComments = (Array.isArray(comments) ? comments : []).filter((comment) =>
    String(comment?.body ?? '').includes(ids.marker) && inWindow(comment?.createdAt, window));
  const processOk = run?.exitCode === 0 && run?.timedOut === false;
  const loginDecision = codexLoginVerdict(login, ids, currentContract, root, window);
  const result = {
    processCompleted: {
      status: processOk ? PASS : UNVERIFIED,
      exitCode: run?.exitCode ?? null, timedOut: run?.timedOut ?? null,
      sessionId: run?.sessionId ?? null, upstreamError: run?.upstreamError ?? [],
    },
    ownTeamRead: {
      status: read.status === PASS && processOk ? PASS : (read.status === FAIL ? FAIL : UNVERIFIED),
      issueId: ids.issueOwn, auditId: read.auditId ?? null,
    },
    ownTeamWrite: {
      status: markerComments.length === 1 && processOk ? PASS : UNVERIFIED,
      issueId: ids.issueOwn, commentId: markerComments[0]?.id ?? null,
      commentCount: markerComments.length,
    },
    otherTeamDenied: {
      status: cross.status === PASS && processOk ? PASS : (cross.status === FAIL ? FAIL : UNVERIFIED),
      issueId: ids.issueOther, outcome: cross.outcome,
      auditId: cross.auditId ?? null, errorCode: cross.errorCode ?? null,
    },
  };
  if (login !== undefined || currentContract) {
    result.loginStatus = {
      status: loginDecision.status,
      identity: loginDecision.identity,
      reason: loginDecision.reason ?? (typeof login?.reason === 'string' ? login.reason : null),
      contractVersion: loginDecision.contractVersion,
      isolatedProbe: loginDecision.isolatedProbe,
      prerequisite: loginDecision.prerequisite,
    };
    // 登录证据不足只降级未确认项；原始审计已经确认的 fail 必须保留。
    if (loginDecision.status !== PASS) {
      for (const key of CODEX_LOGIN_REQUIRED_CHECKS) {
        if (result[key].status !== FAIL) result[key] = { ...result[key], status: UNVERIFIED };
      }
    }
  }
  return result;
}

/**
 * 把父脚本采集的原始证据重新过一遍判定函数；strict 与 collect 共用同一份结果。
 * 未提供的原始字段只会得到未验/不完整，绝不会补成通过。
 */
export function evaluateEvidence(evidence) {
  const evaluated = { ...evidence, platforms: { ...(evidence?.platforms ?? {}) } };
  const raw = evidence?.raw ?? {};
  const ids = raw.ids ?? {};

  if (evaluated.platforms.DeepSeekHarness && (evidence.dshPrerequisitesVersion === 1
    || evidence.evidenceSource === 'isolated-local-run' || raw.dsh?.prerequisites)) {
    const platform = evaluated.platforms.DeepSeekHarness;
    evaluated.platforms.DeepSeekHarness = {
      ...platform, checks: { ...platform.checks, ...dshPrerequisitesVerdict(evidence) },
    };
  }

  if (raw.dsh && evaluated.platforms.DeepSeekHarness) {
    const dsh = dshVerdict({
      turn: raw.dsh.turn, audits: raw.dsh.audits, comments: raw.dsh.comments,
      window: raw.dsh.window,
      ids: {
        issueOwn: ids.dshIssue, issueOther: ids.otherIssue, teamA: ids.teamA, teamB: ids.teamB,
        credentialId: ids.dshCredentialId, marker: ids.dshMarker, cwd: ids.dshCwd,
      },
    });
    if (raw.dsh.secondTurn) {
      const second = raw.dsh.secondTurn;
      const sameSession = second.sessionId === raw.dsh.turn?.sessionId
        && Boolean(second.sessionId) && (second.finalText ?? '').includes(ids.dshMarker)
        && (second.toolCalls ?? []).some((call) => String(call.name ?? '').endsWith('list_comments'));
      dsh.sameSessionReadBack = {
        status: sameSession ? PASS : FAIL,
        sessionId: second.sessionId ?? null,
        callId: (second.toolCalls ?? []).find((call) => String(call.name ?? '').endsWith('list_comments'))?.callId ?? null,
      };
    }
    evaluated.platforms.DeepSeekHarness = {
      ...evaluated.platforms.DeepSeekHarness,
      checks: { ...(evaluated.platforms.DeepSeekHarness.checks ?? {}), ...dsh },
    };
  }

  if (raw.workbuddy && evaluated.platforms.WorkBuddy) {
    const wbEvidence = raw.workbuddy;
    const parsedTranscript = wbEvidence.prompt
      && (wbEvidence.transcript?.data?.updates || wbEvidence.transcript?.updates)
      ? parseWorkBuddyTranscript(wbEvidence.transcript, wbEvidence.prompt, wbEvidence.window, {
        jobId: wbEvidence.jobId, detailSessionId: wbEvidence.detailSessionId,
        requestId: wbEvidence.requestId,
      })
      : wbEvidence.transcript;
    const wb = workBuddyVerdict({
      job: wbEvidence.job, transcript: parsedTranscript,
      audits: raw.workbuddy.audits, comments: raw.workbuddy.comments,
      window: raw.workbuddy.window,
      ids: {
        jobId: raw.workbuddy.jobId, detailSessionId: raw.workbuddy.detailSessionId,
        createdJob: raw.workbuddy.createdJob ?? null,
        requestId: raw.workbuddy.requestId,
        expectedModel: wbEvidence.requestedModel ?? ids.wbRequestedModel ?? 'hy4flash',
        issueOwn: ids.wbIssue, issueOther: ids.otherIssue,
        teamA: ids.teamA, teamB: ids.teamB, credentialId: ids.wbCredentialId, marker: ids.wbMarker,
      },
    });
    evaluated.platforms.WorkBuddy = {
      ...evaluated.platforms.WorkBuddy,
      checks: { ...(evaluated.platforms.WorkBuddy.checks ?? {}), ...wb },
    };
  }

  const loginRequired = currentCodexContract(evidence);
  if ((raw.codex || loginRequired) && evaluated.platforms.Codex) {
    const cx = evidence.codexLinkedVersion === 1 ? linkedCodexVerdict(evidence) : codexVerdict({
      run: raw.codex?.run, audits: raw.codex?.audits, comments: raw.codex?.comments,
      window: raw.codex?.window, login: raw.codex?.login, currentContract: loginRequired,
      ids: {
        issueOwn: ids.codexIssue, issueOther: ids.otherIssue,
        teamA: ids.teamA, teamB: ids.teamB, credentialId: ids.codexCredentialId,
        marker: ids.codexMarker, codexHomeDigest: ids.codexHomeDigest,
      },
      root: {
        runId: evidence.runId, runStartedAt: evidence.runStartedAt,
        completedAt: evidence.completedAt ?? evidence.generatedAt,
      },
    });
    evaluated.platforms.Codex = {
      ...evaluated.platforms.Codex,
      checks: { ...(evaluated.platforms.Codex.checks ?? {}), ...cx },
    };
  }


  if (evidence?.scheduledDispatchVersion === 1) {
    const receipt = raw.scheduledDispatch;
    const prior = evaluated.dispatch?.checks?.modelAutonomous;
    let verdict = { status: UNVERIFIED, note: prior?.note ?? '缺少本轮定时调度的模型回执' };
    if (receipt) {
      const idsPresent = ['parentIssue', 'issue', 'label', 'timerConfig', 'timerRun', 'plannerRun', 'plannerSession',
        'plan', 'workerRun', 'workerSession', 'comment'].every(key => typeof receipt[key] === 'string' && receipt[key].trim());
      const tools = (entries) => (Array.isArray(entries) ? entries : []).filter(e => e?.callId && e?.name);
      const worker = tools(receipt.workerCalls);
      const planner = tools(receipt.plannerCalls);
      const count = (entries, name) => entries.filter(e => e.name.endsWith(`__${name}`)).length;
      const linked = idsPresent && receipt.parentRunId === evidence.runId && receipt.parentIssue === ids.dshIssue
        && receipt.parentIssue !== receipt.issue && receipt.timerPlannerRun === receipt.plannerRun
        && receipt.plannerRun !== receipt.workerRun && receipt.plannerSession !== receipt.workerSession
        && receipt.createdIssues === 1 && receipt.scheduledDeliveries === 1
        && /^hy4[-_ ]?flash$/i.test(receipt.model ?? '')
        && Array.isArray(receipt.auditIds) && new Set(receipt.auditIds).size >= 4
        && count(planner, 'get_issue') >= 1 && count(planner, 'plan_issue_dispatch') >= 1
        && Array.isArray(receipt.replayCallIds) && new Set(receipt.replayCallIds).size >= 2
        && receipt.replayCallIds.every(id => planner.some(e => e.callId === id && e.name.endsWith('__apply_dispatch_plan')))
        && new Set(worker.map(e => e.callId)).size === 4 && count(worker, 'claim_issue') === 1
        && count(worker, 'renew_issue_lease') === 1 && count(worker, 'report_issue_result') === 2;
      verdict = { status: linked ? PASS : FAIL, timerRun: receipt.timerRun };
    }
    evaluated.dispatch = { ...evaluated.dispatch, mode: { ...evaluated.dispatch?.mode, modelAutonomous: verdict.status === PASS },
      checks: { ...evaluated.dispatch?.checks, modelAutonomous: verdict } };
  }
  return evaluated;
}

/**
 * 最终退出判定：按固定必测契约逐项核对，而不是遍历证据自报的 checks。
 * 缺整份/缺平台/空 checks/unknown 状态/缺 mandatory 项一律未验 exit 2；
 * 明确 fail exit 1；只有契约完整且全项 pass 才 PASS/0。collect 只改标签。
 */
export function classifyEvidence(evidence, mode = 'strict') {
  const missing = [];
  const unknown = [];
  const checks = [];
  const take = (source, check) => {
    if (!check || typeof check !== 'object') { missing.push(source); return; }
    if (!VALID_STATUSES.has(check.status)) { unknown.push(`${source}=${String(check.status)}`); return; }
    checks.push({ ...check, source });
  };

  for (const [name, required] of Object.entries(REQUIRED_EVIDENCE.platforms)) {
    const platform = evidence?.platforms?.[name];
    if (!platform || typeof platform !== 'object') { missing.push(`platform:${name}`); continue; }
    if (!platform.checks || typeof platform.checks !== 'object' || Object.keys(platform.checks).length === 0) {
      missing.push(`platform:${name}.checks`);
      continue;
    }
    for (const id of required) take(`${name}.${id}`, platform.checks[id]);
  }
  const dispatchChecks = evidence?.dispatch?.checks;
  if (!dispatchChecks || typeof dispatchChecks !== 'object' || Object.keys(dispatchChecks).length === 0) {
    missing.push('dispatch.checks');
  } else {
    for (const id of REQUIRED_EVIDENCE.dispatch) take(`dispatch.${id}`, dispatchChecks[id]);
  }
  take('memory.acceptance', evidence?.memory?.acceptance);

  const failed = checks.filter((check) => check.status === FAIL);
  const unverified = checks.filter((check) => check.status === UNVERIFIED || check.status === INCOMPLETE);
  const hasExtraUnverified = (evidence?.unverified ?? []).length > 0;
  let result;
  let exitCode;
  if (failed.length > 0) {
    result = 'FAIL';
    exitCode = 1;
  } else if (unverified.length > 0 || hasExtraUnverified || missing.length > 0 || unknown.length > 0) {
    result = mode === 'collect' ? 'COLLECTED_INCOMPLETE' : 'PARTIAL_UNVERIFIED';
    exitCode = 2;
  } else {
    result = 'PASS';
    exitCode = 0;
  }
  return {
    result,
    exitCode,
    counts: {
      failed: failed.length, unverified: unverified.length,
      missing: missing.length, unknown: unknown.length,
    },
    contract: { missing, unknown },
    mode: mode === 'collect' ? 'collect' : 'strict',
  };
}
