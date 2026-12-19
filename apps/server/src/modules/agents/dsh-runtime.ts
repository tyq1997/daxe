import { createHash } from 'node:crypto';
import { accessSync, constants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve, win32 } from 'node:path';
import { canLaunchDsh, mergeDshEnv, resolveBinPath, resolveExecutable } from '@daex/adapters';

type DshLauncher = {
  command?: string | null;
  args: string[];
  detectArgs?: string[];
};

const bundledLauncher = /[\\/]DeepSeek Harness[\\/]resources[\\/]runtime[\\/]cli[\\/]bin[\\/]dsh\.cmd$/i;
const DSH_PROBE_TTL_MS = 10_000;
const launcherProbes = new Map<string, { revision: string; available: boolean; expiresAt: number }>();

/** Recover the argv saved by earlier Daxe desktop builds, without changing the agent record. */
export function unwrapDshLauncher(launcher: DshLauncher, platform = process.platform): DshLauncher {
  const target = launcher.args[1];
  if (platform !== 'win32' || !/^cmd(?:\.exe)?$/i.test(win32.basename(launcher.command?.trim() ?? '')) ||
      launcher.args[0]?.toLowerCase() !== '/c' || !target ||
      !win32.isAbsolute(target) || !bundledLauncher.test(target)) return launcher;
  const detectArgs = launcher.detectArgs;
  return {
    command: target,
    args: launcher.args.slice(2),
    detectArgs: detectArgs?.[0]?.toLowerCase() === '/c' && detectArgs[1] &&
      win32.normalize(detectArgs[1]).toLowerCase() === win32.normalize(target).toLowerCase()
      ? detectArgs.slice(2) : detectArgs,
  };
}

function executable(path: string | null): path is string {
  try {
    if (!path || !statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function usableBinary(path: string | null): path is string {
  if (!executable(path)) return false;
  return bundledRuntimeFiles(path).every(executable);
}

function bundledRuntimeFiles(path: string): string[] {
  if (process.platform !== 'win32' || !bundledLauncher.test(path)) return [];
  const resources = resolve(dirname(path), '../../..');
  return [join(resources, '..', 'DeepSeek Harness.exe'), join(resources, 'app.asar')];
}

function dshLauncherRevision(path: string): string | null {
  try {
    return JSON.stringify([path, ...[path, ...bundledRuntimeFiles(path)].map((file) => {
      const stat = statSync(file);
      return [stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs];
    })]);
  } catch {
    return null;
  }
}

/** Status and chat share the same launch check. Write operations bypass cached results. */
export function probeDshLauncher(
  binary: string,
  env: NodeJS.ProcessEnv,
  options: { force?: boolean; lastHeartbeatAt?: string | null } = {},
): boolean {
  const revision = dshLauncherRevision(binary);
  if (!revision) return false;
  const key = createHash('sha256').update(JSON.stringify([binary, env, options.lastHeartbeatAt])).digest('hex');
  const cached = launcherProbes.get(key);
  if (!options.force && cached?.revision === revision && cached.expiresAt > Date.now()) return cached.available;
  const available = canLaunchDsh(binary, env);
  if (!cached && launcherProbes.size >= 256) launcherProbes.delete(launcherProbes.keys().next().value!);
  launcherProbes.set(key, { revision, available, expiresAt: Date.now() + DSH_PROBE_TTL_MS });
  return available;
}

export function resolveLocalDsh(
  launcher: DshLauncher,
  env: NodeJS.ProcessEnv,
  options: { force?: boolean; lastHeartbeatAt?: string | null } = {},
) {
  const resolved = dshLauncherCandidates(launcher, env);
  const binary = resolved.candidates.find((path) => probeDshLauncher(path, env, options)) ?? null;
  return { ...resolved, binary };
}

export function dshLauncherCandidates(launcher: DshLauncher, env: NodeJS.ProcessEnv) {
  const normalized = unwrapDshLauncher(launcher);
  const legacy = normalized !== launcher;
  const configured = normalized.command?.trim();
  const windows = process.platform === 'win32';
  const defaultCommand = legacy || !configured || (windows
    ? /^dsh(?:\.(?:cmd|exe|bat|com))?$/i.test(configured) : configured === 'dsh');
  const override = defaultCommand ? env['DAEX_DSH_BIN']?.trim() : undefined;
  const command = override || configured || 'dsh';
  const candidates: string[] = [];
  const seen = new Set<string>();
  function add(path: string | null) {
    if (!usableBinary(path)) return;
    const absolute = resolve(path);
    const key = windows ? absolute.toLowerCase() : absolute;
    if (seen.has(key)) return;
    candidates.push(absolute);
    seen.add(key);
  }
  if (windows && defaultCommand && !override) {
    // Search the registered environment in PATH/PATHEXT order. The desktop
    // install is a fallback, and a broken shim must not hide a working CLI.
    const exts = (env['PATHEXT'] ?? '.COM;.EXE;.BAT;.CMD').split(';').map(ext => ext.trim()).filter(Boolean);
    const dirs = (env['PATH'] ?? '').split(';').map(entry => entry.trim().replace(/^"|"$/g, '')).filter(Boolean);
    const preferredExt = !legacy && win32.extname(command).toLowerCase();
    if (preferredExt) {
      for (const dir of dirs) add(join(dir, 'dsh' + preferredExt));
    }
    for (const dir of dirs) {
      for (const ext of exts) add(join(dir, 'dsh' + ext));
    }
    if (!exts.some(ext => ext.toLowerCase() === '.cmd')) {
      for (const dir of dirs) add(join(dir, 'dsh.cmd'));
    }
    // Earlier desktop builds filled this path automatically; it must not shadow PATH.
    // Directly configured paths stay pinned in the single-command branch below.
    if (legacy) add(command);
    if (env['LOCALAPPDATA']) {
      const install = join(env['LOCALAPPDATA'], 'Programs', 'DeepSeek Harness');
      add(join(install, 'resources', 'runtime', 'cli', 'bin', 'dsh.cmd'));
    }
  } else if (!(windows && /^cmd(?:\.exe)?$/i.test(win32.basename(command)))) {
    add(windows ? resolveBinPath(command, env) : resolveExecutable(command));
  }
  return { ...normalized, command, candidates };
}

export function dshRuntimeEnv(overrides: NodeJS.ProcessEnv, base = process.env): NodeJS.ProcessEnv {
  const env = mergeDshEnv(overrides, base);
  env['DSH_HOME'] = resolveDshHome(env);
  return env;
}

export function dshProbeEnv(overrides: NodeJS.ProcessEnv = {}, base = process.env): NodeJS.ProcessEnv {
  const env = dshRuntimeEnv(overrides, base);
  // Version and help checks do not need model or Daxe credentials.
  for (const name of Object.keys(env)) {
    if (/token|secret|password|api_?key|credential/i.test(name)) delete env[name];
  }
  return env;
}

/** DSH desktop settings are separate from the Host; the Host uses DSH_HOME or ~/.dsh. */
export function resolveDshHome(env: NodeJS.ProcessEnv): string {
  const home = homedir();
  let value = env['DSH_HOME'];
  if (process.platform === 'win32') {
    const entries = Object.entries(env);
    for (let i = entries.length - 1; i >= 0; i--) {
      const [name, candidate] = entries[i]!;
      if (name.toUpperCase() !== 'DSH_HOME') continue;
      value = candidate;
      break;
    }
  }
  const configured = value?.trim() || '~/.dsh';
  return resolve(configured === '~' ? home : /^~[\\/]/.test(configured) ? join(home, configured.slice(2)) : configured);
}
