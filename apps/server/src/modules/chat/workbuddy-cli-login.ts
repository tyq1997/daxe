import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync } from 'node:fs';
import { mkdir, mkdtemp, rename, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { promisify } from 'node:util';
import { workBuddyCliAuth, workBuddyAcpSession } from '@daex/adapters';

const execute = promisify(execFile);
const version = '2.190.0';
const entryPath = 'node_modules/@tencent-ai/codebuddy-code/bin/codebuddy';
const registry = 'https://registry.npmjs.org';
type InstallProgress = {
  stage: 'preparing' | 'downloading' | 'installing';
  received?: number;
  total?: number;
};

async function downloadArchive(url: string, file: string, digest: string,
  update?: (received: number, total?: number) => void) {
  const response = await fetch(url, { signal: AbortSignal.timeout(180_000) });
  if (!response.ok || !response.body) throw new Error('Package download failed');
  const length = Number(response.headers.get('content-length'));
  const total = length > 0 && !response.headers.get('content-encoding') ? length : undefined;
  const hash = createHash('sha512');
  let received = 0;
  update?.(received, total);
  await pipeline(Readable.fromWeb(response.body), new Transform({
    transform(chunk: Buffer, _encoding, done) {
      hash.update(chunk);
      received += chunk.length;
      update?.(received, total);
      done(null, chunk);
    },
  }), createWriteStream(file));
  if (hash.digest('base64') !== digest) throw new Error('Package integrity mismatch');
}

export function officialWorkBuddyCli(env: NodeJS.ProcessEnv) {
  const base = join(env['LOCALAPPDATA']!, 'Daxe', 'bridges', 'workbuddy');
  const managed = join(base, 'cli-' + version, entryPath);
  const legacy = join(base, 'official-cli', entryPath);
  const configDir = join(homedir(), '.workbuddy');
  return { node: env['DAEX_DESKTOP_NODE_PATH'] || process.execPath,
    entry: existsSync(legacy) ? legacy : managed, cwd: tmpdir(),
    env: { ...env, CODEBUDDY_CONFIG_DIR: configDir, WORKBUDDY_CONFIG_DIR: configDir } };
}

// Packaged Electron includes Node but may run on a machine without npm.
async function npmEntry(node: string, staging: string, env: NodeJS.ProcessEnv) {
  const installed = join(dirname(node), 'node_modules/npm/bin/npm-cli.js');
  if (existsSync(installed)) return installed;
  const digest = '7iKzNfy8lWYs3zq4oFPa8EXZz5xt9gQNKJZau3B1ErLBb6bF7sBJ00x09485DOvRT2l5Gerbl3VlZNT57MxJVA==';
  const file = join(staging, 'npm.tgz');
  await downloadArchive(registry + '/npm/-/npm-11.6.2.tgz', file, digest);
  await execute(join(env['SystemRoot']!, 'System32/tar.exe'), ['-xzf', file, '-C', staging], { windowsHide: true, timeout: 30_000 });
  return join(staging, 'package/bin/npm-cli.js');
}

export async function installWorkBuddyCli(env: NodeJS.ProcessEnv, progress: (value: InstallProgress) => void) {
  const cli = officialWorkBuddyCli(env);
  if (existsSync(cli.entry)) return;
  const destination = join(env['LOCALAPPDATA']!, 'Daxe/bridges/workbuddy/cli-' + version);
  await mkdir(dirname(destination), { recursive: true });
  const staging = await mkdtemp(join(dirname(destination), '.install-'));
  try {
    const archive = join(staging, 'workbuddy.tgz');
    progress({ stage: 'downloading' });
    await downloadArchive(registry + '/@tencent-ai/codebuddy-code/-/codebuddy-code-' + version + '.tgz', archive,
      'LwdkbqcHKvNdYO48/PnsodRCNwWLizYAq6HtBQYctQaOIXia926OVCCV9VctZzl6k7gCwYybnvWbqNC7ijXh8Q==',
      (received, total) => progress({ stage: 'downloading', received, ...(total ? { total } : {}) }));
    progress({ stage: 'installing' });
    const npm = await npmEntry(cli.node, staging, env);
    const prefix = join(staging, 'runtime');
    await mkdir(prefix);
    await execute(cli.node, [npm, 'install', '--prefix', prefix, '--registry', registry, '--no-audit', '--no-fund',
      '--ignore-scripts', '--no-package-lock', '--prefer-offline', '--fetch-retries=1', '--fetch-timeout=90000',
      archive],
    { env, cwd: staging, windowsHide: true, timeout: 420_000 });
    if (!existsSync(join(prefix, entryPath))) throw new Error('CLI entry missing');
    try { await rename(prefix, destination); } catch (error) {
      if (!existsSync(cli.entry)) throw error;
    }
  } finally {
    await rm(staging, { recursive: true, force: true, maxRetries: 3 }).catch(() => {});
  }
}

type State = 'session-failed' | 'missing' | 'signed-in' | 'signed-out' | 'installing' | 'manual' | 'install-failed' | 'unknown';

// One local Windows account and CLI are shared by the form and registered agent cards.
export class WorkBuddyLogin {
  private active?: Promise<void>;
  private state?: State;
  private progress?: InstallProgress;
  private checking?: Promise<State>;
  private signedInUntil = 0;
  private probeSession?: string;
  private terminalUntil = 0;
  private readonly env: NodeJS.ProcessEnv;
  constructor(env: NodeJS.ProcessEnv) { this.env = env; }

  async snapshot() {
    const state = await this.status();
    return { state, ...(state === 'installing' ? { progress: this.progress } : {}) };
  }

  async status(force = false): Promise<State> {
    if (this.state === 'installing' || this.state === 'manual') return this.state;
    const cli = officialWorkBuddyCli(this.env);
    if (!existsSync(cli.entry)) return this.state === 'install-failed' ? this.state : 'missing';
    if (!force && Date.now() < this.signedInUntil) return 'signed-in';
    this.checking ??= this.checkSession(cli).finally(() => { this.checking = undefined; });
    return this.checking;
  }

  private async checkSession(cli: ReturnType<typeof officialWorkBuddyCli>): Promise<State> {
    this.signedInUntil = 0;
    const signal = AbortSignal.timeout(45_000);
    const login = await workBuddyCliAuth(cli, undefined, signal).catch(() => 'unknown' as const);
    if (login !== 'signed-in') { this.probeSession = undefined; return login; }
    // Verify the same create/load cycle used by the first chat turn. Never send a prompt.
    try {
      const cwd = join(this.env['LOCALAPPDATA']!, 'Daxe', 'bridges', 'workbuddy', 'probe');
      await mkdir(cwd, { recursive: true });
      const options = { ...cli, cwd, signal };
      this.probeSession ??= (await workBuddyAcpSession(options)).id;
      const loaded = await workBuddyAcpSession({ ...options, sessionId: this.probeSession });
      if (!loaded.settings.models.length && !loaded.settings.currentModel) return 'session-failed';
      this.signedInUntil = Date.now() + 60_000;
      return 'signed-in';
    } catch {
      this.probeSession = undefined;
      return 'session-failed';
    }
  }

  start() {
    if (!this.active && !existsSync(officialWorkBuddyCli(this.env).entry)) {
      this.state = 'installing';
      this.progress = { stage: 'preparing' };
      this.active = this.install().finally(() => { this.active = undefined; });
    }
    return this.snapshot();
  }

  private async install() {
    try {
      await installWorkBuddyCli(this.env, progress => { this.progress = progress; });
      this.state = 'manual';
    } catch {
      this.state = 'install-failed';
    }
  }

  async openTerminal() {
    if (this.active || Date.now() < this.terminalUntil) return;
    const cli = officialWorkBuddyCli(this.env);
    if (!existsSync(cli.entry)) throw new Error('请先安装 WorkBuddy CLI');
    this.terminalUntil = Date.now() + 10_000;
    // Start a visible interactive console. Paths are environment values, never PowerShell source.
    const script = 'Set-Location -LiteralPath $env:DAXE_LOGIN_CWD; & $env:DAXE_LOGIN_NODE $env:DAXE_LOGIN_ENTRY';
    const launch = Buffer.from(script, 'utf16le').toString('base64');
    const command = `Start-Process -ErrorAction Stop -WindowStyle Normal -FilePath $env:DAXE_LOGIN_SHELL -ArgumentList '-NoLogo','-NoProfile','-NoExit','-EncodedCommand','${launch}'`;
    try {
      await this.startWindowsProcess(command, {
        ...cli.env, DAXE_LOGIN_NODE: cli.node, DAXE_LOGIN_ENTRY: cli.entry, DAXE_LOGIN_CWD: cli.cwd,
      });
      this.state = 'signed-out';
    } catch { this.terminalUntil = 0; throw new Error('无法打开 WorkBuddy CLI 终端'); }
  }

  private async startWindowsProcess(command: string, overrides: NodeJS.ProcessEnv) {
    const sysRoot = this.env['SystemRoot'] || this.env['SYSTEMROOT'] || 'C:\\Windows';
    const powershell = join(sysRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe');
    await execute(powershell, ['-NoProfile', '-NonInteractive', '-Command', command], {
      windowsHide: true, cwd: tmpdir(), timeout: 10_000,
      env: { ...this.env, ...overrides, DAXE_LOGIN_SHELL: powershell },
    });
  }
}
