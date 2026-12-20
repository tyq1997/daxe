/**
 * TAN-11030 采集侧与回归共用的 Codex login status 原件格式化函数。
 * 只保留命令、退出码、超时与脱敏输出；实际 argv 由调用方照录，不在此重拼。
 */
import { createHash } from 'node:crypto';
import { codexLoginTextStatus } from './tan-11030-eval.mjs';

const defaultSafeText = (value, limit = 400) => String(value ?? '').slice(0, limit);
const defaultDigestHome = (value) => createHash('sha256').update(String(value)).digest('hex');

export function planChildLaunch(command, args, platform = process.platform) {
  if (platform !== 'win32' || !/\.(cmd|bat)$/i.test(command)) {
    return { command, args, windowsVerbatimArguments: false };
  }
  // Use one cmd.exe command line with literal quoting. Model prompts go through stdin.
  const tokens = [command, ...args];
  if (tokens.some((token) => /["%\r\n\0]/.test(token))) {
    throw new Error('Windows 批处理路径或参数含不受支持的字符，请指定原生 CLI');
  }
  const line = tokens.map((token) => `"${token}"`).join(' ');
  return {
    command: process.env.ComSpec ?? 'cmd.exe',
    args: ['/d', '/v:off', '/s', '/c', `"${line}"`],
    windowsVerbatimArguments: true,
  };
}

export function parseCodexLogin(probe, label, home, detected, options = {}) {
  const safeText = options.safeText ?? defaultSafeText;
  const digestHome = options.digestHome ?? defaultDigestHome;
  const stdout = safeText(probe.stdout, 240);
  const stderr = safeText(probe.stderr, 240);
  const textStatus = codexLoginTextStatus(`${stdout}\n${stderr}`);
  const status = !textStatus.loggedOut && !textStatus.timedOut && !probe.timedOut
    && probe.exitCode === 0 && textStatus.loggedIn ? 'pass' : 'unverified';
  // runChild 返回的 args 已含 login/status，直接照录实际命令，避免回执里出现重复的两级子命令。
  const command = [probe.command, ...probe.args];
  return {
    label,
    status,
    loggedIn: status === 'pass' ? true : (textStatus.loggedOut ? false : null),
    cli: detected.label,
    cliCommand: detected.command,
    cliArgs: [...detected.args],
    command,
    subcommand: ['login', 'status'],
    timedOut: probe.timedOut,
    spawnError: probe.spawnError,
    exitCode: probe.exitCode,
    stdout,
    stderr,
    capturedAt: new Date().toISOString(),
    codexHomeDigest: digestHome(home),
  };
}
