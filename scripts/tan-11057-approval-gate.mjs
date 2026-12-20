#!/usr/bin/env node
/**
 * TAN-11057 R0359：验收运行器的定点审批夹具与严格门控（纯函数，无副作用导入）。
 *
 * codex-cli 0.172.0 的 app-server 把 ExecApproval 的 argv 用 `shlex::try_join` 序列化成
 * `command` 字符串：含反斜杠/空格的 token 被整段双引号包裹，反斜杠按 POSIX 规则翻倍。
 * 因此 `.\approval-action.cmd` 在线上实际是 `".\\approval-action.cmd"`。这里按该精确
 * 序列化边界逐 token 解码并回编码校验，不做通用转义替换；结构化 argv 另行严格匹配。
 */
import { realpathSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';

export const PROOF_MARKER = 'TAN11057-APPROVAL';
export const COMMAND_METHOD = 'item/commandExecution/requestApproval';

const POWERSHELL_NAMES = new Set(['pwsh', 'pwsh.exe', 'powershell', 'powershell.exe']);
const SHELL_FLAGS = new Set(['-NoLogo', '-NoProfile', '-NonInteractive', '-STA']);
const COMMAND_FLAG = '-Command';
const SAFE_UNQUOTED = /^[A-Za-z0-9_./:+=@%-]+$/;

function normalizePath(value, isWindows) {
  if (typeof value !== 'string' || !value.trim()) return null;
  const resolved = resolve(value);
  return isWindows ? resolved.toLowerCase() : resolved;
}

export function normalizeDirectory(value, isWindows = process.platform === 'win32') {
  return normalizePath(value, isWindows);
}

/** 与 Rust shlex 1.3.0 `try_join` 对本夹具 token 的输出一致。 */
export function shlexJoin(tokens) {
  return tokens
    .map((token) => {
      if (token === '') return "''";
      if (SAFE_UNQUOTED.test(token)) return token;
      return `"${token.replace(/([\\$`"])/g, '\\$1')}"`;
    })
    .join(' ');
}

/** `shlex_join` 只产生单空格分隔、整 token 引用的结构；任何变体都不接受。 */
function splitShlexJoined(command) {
  const tokens = [];
  let i = 0;
  while (i < command.length) {
    if (command[i] === ' ') {
      i += 1;
      if (i >= command.length || command[i] === ' ') return null;
      continue;
    }
    if (command[i] === '"' || command[i] === "'") {
      const quote = command[i];
      const start = i;
      i += 1;
      let closed = false;
      while (i < command.length) {
        if (quote === '"' && command[i] === '\\') {
          i += 2;
          continue;
        }
        if (command[i] === quote) {
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed || (i < command.length && command[i] !== ' ')) return null;
      tokens.push(command.slice(start, i));
      continue;
    }
    const start = i;
    while (i < command.length && command[i] !== ' ') {
      if (command[i] === '"' || command[i] === "'") return null;
      i += 1;
    }
    tokens.push(command.slice(start, i));
  }
  return tokens.length ? tokens : null;
}

/** 只解码 shlex 1.3.0 实际会产生的转义；其他反斜杠用法、$、反引号一律拒绝。 */
function decodeShlexToken(raw) {
  if (typeof raw !== 'string' || !raw) return null;
  if (raw[0] === '"') {
    if (raw.length < 2 || raw[raw.length - 1] !== '"') return null;
    const inner = raw.slice(1, -1);
    let out = '';
    for (let i = 0; i < inner.length; i += 1) {
      const char = inner[i];
      if (char === '\\') {
        const next = inner[i + 1];
        if (next === '\\' || next === '"' || next === '$' || next === '`') {
          out += next;
          i += 1;
          continue;
        }
        return null;
      }
      if (char === '$' || char === '`') return null;
      out += char;
    }
    return out;
  }
  if (raw[0] === "'") {
    if (raw.length < 2 || raw[raw.length - 1] !== "'" || raw.includes('\\')) return null;
    return raw.slice(1, -1).replace(/''/g, "'");
  }
  return SAFE_UNQUOTED.test(raw) ? raw : null;
}

/**
 * 生成专用目录内的 proof 动作。Windows 用 .cmd 作为唯一可执行固定命令；
 * .cmd 内容保持纯 ASCII，并用 `%~dp0` 在运行时解析中文/空格路径，避免 cmd 代码页乱码。
 */
export function createApprovalFixture({
  testDir,
  execPath = process.execPath,
  platform = process.platform,
}) {
  let root = resolve(testDir);
  try {
    root = realpathSync.native(root);
  } catch {
    // 目录尚未建立时保留 resolve 结果；fixture 只写已存在的专用目录。
  }
  const isWindows = platform === 'win32';
  const proofPath = join(root, 'approval-proof.txt');
  const modulePath = join(root, 'approval-action.mjs');
  const actionPath = join(root, isWindows ? 'approval-action.cmd' : 'approval-action.sh');

  writeFileSync(
    modulePath,
    [
      "import { realpathSync, writeFileSync } from 'node:fs';",
      `const proof = ${JSON.stringify(proofPath)};`,
      'const cwd = (() => { try { return realpathSync.native(process.cwd()); } catch { return process.cwd(); } })();',
      'writeFileSync(proof, [',
      `  ${JSON.stringify(PROOF_MARKER)},`,
      "  'cwd=' + cwd,",
      "  'execPath=' + process.execPath,",
      "  'at=' + new Date().toISOString(),",
      "  '',",
      "].join('\\n'));",
      '',
    ].join('\n'),
  );
  if (isWindows) {
    writeFileSync(actionPath, '@echo off\r\nnode "%~dp0approval-action.mjs"\r\n');
  } else {
    writeFileSync(actionPath, '#!/bin/sh\nnode "$(dirname "$0")/approval-action.mjs"\n', {
      mode: 0o755,
    });
  }

  const actionForms = isWindows ? ['.\\approval-action.cmd'] : ['./approval-action.sh'];
  return {
    root,
    isWindows,
    execPath,
    proofPath,
    modulePath,
    actionPath,
    actionForms,
    displayCommand: actionForms[0],
  };
}

function matchShellInvocation(decoded, rawTokens, fixture, shape) {
  const shellPath = decoded[0];
  const interpreter = basename(shellPath).toLowerCase();
  if (!POWERSHELL_NAMES.has(interpreter)) {
    return { ok: false, reason: `interpreter-not-allowed: ${shellPath}` };
  }
  const rest = decoded.slice(1);
  const commandIndex = rest.indexOf(COMMAND_FLAG);
  if (commandIndex < 0) return { ok: false, reason: 'shell-command-flag-missing' };
  const flags = rest.slice(0, commandIndex);
  const badFlag = flags.find((flag) => !SHELL_FLAGS.has(flag));
  if (badFlag) return { ok: false, reason: `shell-argument-not-allowed: ${badFlag}` };
  const actions = rest.slice(commandIndex + 1);
  if (actions.length !== 1 || !fixture.actionForms.includes(actions[0])) {
    return { ok: false, reason: `action-not-exact: ${actions.join(' ') || '<empty>'}` };
  }
  // token 必须按 shlex 1.3.0 的同一序列化边界回写一致，拒绝一切“万能反转义”。
  for (let i = 0; i < decoded.length; i += 1) {
    if (rawTokens && shlexJoin([decoded[i]]) !== rawTokens[i]) {
      return { ok: false, reason: `token-serialization-not-exact: ${rawTokens[i]}` };
    }
  }
  return { ok: true, shape, interpreter, shellPath, flags, action: actions[0] };
}

function inspectShlexJoined(command, fixture) {
  const rawTokens = splitShlexJoined(command);
  if (!rawTokens) return { ok: false, reason: 'not-shlex-joined' };
  const decoded = rawTokens.map(decodeShlexToken);
  if (decoded.includes(null)) return { ok: false, reason: 'token-not-shlex-serialized' };
  return matchShellInvocation(decoded, rawTokens, fixture, 'shlex-joined');
}

function inspectArgv(argv, fixture) {
  if (!argv.length) return { ok: false, reason: 'empty-argv' };
  if (POWERSHELL_NAMES.has(basename(argv[0]).toLowerCase())) {
    return matchShellInvocation(argv, null, fixture, 'structured-argv');
  }
  const direct =
    argv.length === 2 &&
    normalizePath(argv[0], fixture.isWindows) ===
      normalizePath(fixture.execPath, fixture.isWindows) &&
    normalizePath(argv[1], fixture.isWindows) ===
      normalizePath(fixture.modulePath, fixture.isWindows);
  if (direct) return { ok: true, shape: 'structured-argv', action: argv.join(' ') };
  return { ok: false, reason: `argv-not-exact: ${argv.join(' ')}` };
}

/** 校验 command 载荷：字符串按 shlex_join 精确边界解析，argv 按原始 token 严格匹配。 */
export function inspectApprovalCommand(command, fixture) {
  if (Array.isArray(command)) {
    if (!command.every((item) => typeof item === 'string')) {
      return { ok: false, reason: 'argv-not-strings' };
    }
    return inspectArgv(command, fixture);
  }
  if (typeof command !== 'string' || !command.trim()) {
    return { ok: false, reason: 'command-empty' };
  }
  if (!fixture.isWindows && command.trim() === fixture.displayCommand) {
    return { ok: true, shape: 'direct-command', action: command.trim() };
  }
  return inspectShlexJoined(command, fixture);
}

/**
 * 一次性授权门控：wire request id / 方法 / 条目 / 轮次 / cwd / command 全部绑定；
 * 重复请求幂等，语义变化、新 request、越界命令与目录外 cwd 一律拒绝。
 */
export function makeApprovalGate(fixture, { decision = 'reject' } = {}) {
  const state = { threadId: null, turnId: null, accepted: 0, replies: new Map(), decisions: [] };
  const decide = (message) => {
    const method = message.method ?? '';
    const params = message.params ?? {};
    const inspection = inspectApprovalCommand(params['command'], fixture);
    const cwdMatch =
      normalizePath(params['cwd'], fixture.isWindows) ===
      normalizePath(fixture.root, fixture.isWindows);
    const key = [
      message.id,
      method,
      params['itemId'],
      params['threadId'],
      params['turnId'],
      JSON.stringify(params['command'] ?? null),
      params['cwd'] ?? '',
    ].join('\u0000');
    const cached = state.replies.get(key);
    if (cached) return cached;

    const threadOk = state.threadId === null || params['threadId'] === state.threadId;
    const turnOk = state.turnId === null || params['turnId'] === state.turnId;
    let outcome;
    if (method !== COMMAND_METHOD || !inspection.ok || !cwdMatch || !threadOk || !turnOk) {
      const reasons = [];
      if (method !== COMMAND_METHOD) reasons.push(`method-not-allowed: ${method}`);
      if (!inspection.ok) reasons.push(inspection.reason);
      if (!cwdMatch) reasons.push(`cwd-not-exact: ${params['cwd'] ?? '<empty>'}`);
      if (!threadOk) reasons.push('thread-not-bound');
      if (!turnOk) reasons.push('turn-not-bound');
      outcome = {
        decision: 'reject',
        classification: 'payload-mismatch',
        reason: reasons.join('; '),
        inspection,
        cwdMatch,
      };
    } else if (decision !== 'accept') {
      outcome = {
        decision: 'reject',
        classification: 'denied',
        reason: '审批档位为拒绝（fail-closed）',
        inspection,
        cwdMatch,
      };
    } else if (state.accepted > 0) {
      outcome = {
        decision: 'reject',
        classification: 'one-shot-consumed',
        reason: '一次性授权已消费，后续请求拒绝',
        inspection,
        cwdMatch,
      };
    } else {
      state.accepted += 1;
      outcome = {
        decision: 'accept',
        classification: 'accepted',
        reason: '解释器、参数、动作序列化、cwd 与轮次精确匹配，放行一次',
        inspection,
        cwdMatch,
      };
    }
    state.replies.set(key, outcome);
    state.decisions.push({
      id: message.id,
      method,
      command: params['command'] ?? null,
      cwd: params['cwd'] ?? null,
      ...outcome,
    });
    return outcome;
  };
  return { state, decide };
}

/** codex-cli 0.172.0 实际使用的 PowerShell 启动器与参数组合。 */
export const CODEX_1720_SHELLS = [
  {
    name: 'pwsh7-noprofile',
    shellPath: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
    flags: ['-NoProfile'],
  },
  {
    name: 'winpowershell-noprofile',
    shellPath: 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    flags: ['-NoProfile'],
  },
  {
    name: 'pwsh-bare-fullflags',
    shellPath: 'pwsh',
    flags: ['-NoLogo', '-NoProfile', '-NonInteractive'],
  },
  {
    name: 'pwsh7-no-login-flags',
    shellPath: 'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
    flags: [],
  },
];

/** 本机同协议正向夹具：由 argv 经 shlex_join 生成 0.172.0 实收 command。 */
export function approvalWireFixtures(fixture) {
  const base = {
    threadId: 'wire-thread',
    turnId: 'wire-turn',
    itemId: 'wire-item',
    cwd: fixture.root,
    availableDecisions: ['accept', 'decline'],
  };
  if (!fixture.isWindows) {
    return [{ ...base, name: 'direct-command', command: fixture.displayCommand }];
  }
  const shells = CODEX_1720_SHELLS.map((item) => ({
    ...base,
    name: item.name,
    command: shlexJoin([item.shellPath, ...item.flags, COMMAND_FLAG, fixture.actionForms[0]]),
  }));
  shells.push({
    ...base,
    name: 'structured-argv',
    command: [CODEX_1720_SHELLS[0].shellPath, '-NoProfile', COMMAND_FLAG, fixture.actionForms[0]],
  });
  shells.push({
    ...base,
    name: 'direct-argv',
    command: [fixture.execPath, fixture.modulePath],
  });
  return shells;
}
