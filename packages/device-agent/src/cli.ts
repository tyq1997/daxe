/**
 * `daex-device` CLI（TAN-10075）：设备侧登录/健康检查/隧道。
 * - login：生成 ed25519 密钥对，用配对码 + publicKey 换 device token，写入配置文件（600）
 * - doctor：真实探测本机 Agent，输出 JSON（供安装助手健康检查）
 * - tunnel：建立出站 WSS 隧道（心跳/重连）
 */
import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { execFile } from 'node:child_process';
import { probeAgents, type ProbeExec } from './probe.ts';
import { createDeviceDaemon } from './daemon.ts';

export interface DeviceConfig {
  serverUrl: string;
  token: string;
  deviceId: string;
  name: string;
  publicKey?: string;
  privateKey?: string;
}

export interface DeviceKeyPair {
  publicKey: string;
  privateKey: string;
}

/** TAN-11074：设备侧主动向 Daxe 注册 Worker 授权范围。 */
export interface WorkerRegisterInput {
  serverUrl: string;
  /** 只从调用方传入（CLI 从 DAEX_AGENT_TOKEN 读取），不写入配置文件。 */
  workerKey: string;
  deviceId: string;
  deviceToken: string;
  accountRef: string;
  allowedDirs: string[];
  capabilities: string[];
  platformId?: string;
  cwd?: string;
  fetchImpl?: typeof fetch;
}

export interface WorkerRegisterResult {
  id: string;
  deviceId: string;
  status: string;
  presence: string;
  accountRef: string;
  platformId: string;
}

/** 真实 HTTP：POST /api/agent-worker/register；返回值只包含非敏感注册摘要。 */
export async function registerWorker(input: WorkerRegisterInput): Promise<WorkerRegisterResult> {
  const base = input.serverUrl.replace(/\/+$/, '');
  const doFetch = input.fetchImpl ?? fetch;
  const response = await doFetch(`${base}/api/agent-worker/register`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${input.workerKey}`,
      'cache-control': 'no-store',
    },
    body: JSON.stringify({
      deviceId: input.deviceId,
      deviceToken: input.deviceToken,
      accountRef: input.accountRef,
      allowedDirs: input.allowedDirs,
      capabilities: input.capabilities,
      ...(input.platformId ? { platformId: input.platformId } : {}),
      ...(input.cwd ? { cwd: input.cwd } : {}),
    }),
  });
  if (!response.ok) throw new Error(`Worker 注册失败：HTTP ${response.status}`);
  const body = (await response.json()) as WorkerRegisterResult;
  return {
    id: body.id,
    deviceId: body.deviceId,
    status: body.status,
    presence: body.presence,
    accountRef: body.accountRef,
    platformId: body.platformId,
  };
}

const CONFIG_DIR = join(homedir(), '.daex');
const CONFIG_FILE = join(CONFIG_DIR, 'device.json');

/** 生成 ed25519 密钥对（base64url），publicKey ≥32 字节，满足服务端 PairSchema。 */
export function generateDeviceKeypair(): DeviceKeyPair {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  return {
    publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
    privateKey: privateKey.export({ type: 'pkcs8', format: 'der' }).toString('base64url'),
  };
}

export interface PairInput {
  serverUrl: string;
  code: string;
  name: string;
  fetchImpl?: typeof fetch;
}

export interface PairResult {
  token: string;
  deviceId: string;
  deviceName: string;
  keypair: DeviceKeyPair;
}

/** 用配对码 + 公钥换设备 token（真实 HTTP，POST /api/devices/pair）。 */
export async function pairWithCode(input: PairInput): Promise<PairResult> {
  const base = input.serverUrl.replace(/\/+$/, '');
  const keypair = generateDeviceKeypair();
  const doFetch = input.fetchImpl ?? fetch;
  const response = await doFetch(`${base}/api/devices/pair`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      code: input.code,
      name: input.name,
      publicKey: keypair.publicKey,
    }),
  });
  if (!response.ok) {
    throw new Error(`配对失败：HTTP ${response.status} ${await response.text()}`);
  }
  const body = (await response.json()) as { device: { id: string; name: string }; token: string };
  return { token: body.token, deviceId: body.device.id, deviceName: body.device.name, keypair };
}

function saveConfig(config: DeviceConfig, configPath: string): void {
  mkdirSync(dirname(configPath), { recursive: true });
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
}

export function loadConfig(configPath: string = CONFIG_FILE): DeviceConfig {
  return JSON.parse(readFileSync(configPath, 'utf8')) as DeviceConfig;
}

export function configPath(): string {
  return CONFIG_FILE;
}

/** 登录：配对 + 落盘（供 CLI 与测试复用）。 */
export async function loginWithCode(
  input: PairInput & { configPath?: string },
  save: (config: DeviceConfig, path: string) => void = saveConfig,
): Promise<DeviceConfig> {
  const paired = await pairWithCode(input);
  const config: DeviceConfig = {
    serverUrl: input.serverUrl.replace(/\/+$/, ''),
    token: paired.token,
    deviceId: paired.deviceId,
    name: paired.deviceName,
    publicKey: paired.keypair.publicKey,
    privateKey: paired.keypair.privateKey,
  };
  save(config, input.configPath ?? CONFIG_FILE);
  return config;
}

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const exec: ProbeExec = (command, args) =>
  new Promise((resolve, reject) => {
    execFile(command, args, { timeout: 4_500, windowsHide: true }, (error, stdout, stderr) => {
      if (error) reject(Object.assign(error, { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') }));
      else resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
  });

async function doctor(): Promise<number> {
  const agents = await probeAgents(exec, { timeoutMs: 4_500 });
  const ok = agents.some((agent) => agent.status === 'ok');
  console.log(JSON.stringify({ ok, version: '0.1.0', agents }, null, 2));
  return ok ? 0 : 1;
}

async function login(): Promise<number> {
  const server = arg('server');
  const code = arg('code') ?? arg('token');
  const name = arg('name') ?? 'daex-device';
  if (!server || !code) {
    console.error('用法：daex-device login --server <url> --code <配对码> [--name <设备名>]');
    return 2;
  }
  try {
    const config = await loginWithCode({ serverUrl: server, code, name });
    console.log(JSON.stringify({ ok: true, deviceId: config.deviceId, config: CONFIG_FILE }, null, 2));
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

async function workerRegister(): Promise<number> {
  const config = loadConfig();
  const workerKey = process.env['DAEX_AGENT_TOKEN'];
  const accountRef = arg('account');
  const allowedDirs = (arg('dirs') ?? '').split(',').map((item) => item.trim()).filter(Boolean);
  const capabilities = (arg('capabilities') ?? '').split(',').map((item) => item.trim()).filter(Boolean);
  if (!workerKey || !accountRef || !allowedDirs.length || !capabilities.length) {
    console.error(
      '用法：DAEX_AGENT_TOKEN=<worker 密钥> daex-device worker-register --account <账号引用> --dirs <目录,目录> --capabilities <mcp,dispatcher,executor,memory> [--platform <平台>]',
    );
    return 2;
  }
  try {
    const result = await registerWorker({
      serverUrl: config.serverUrl,
      workerKey,
      deviceId: config.deviceId,
      deviceToken: config.token,
      accountRef,
      allowedDirs,
      capabilities,
      ...(arg('platform') ? { platformId: arg('platform') } : {}),
      ...(arg('cwd') ? { cwd: arg('cwd') } : {}),
    });
    console.log(JSON.stringify({ ok: true, registration: result }, null, 2));
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

async function tunnel(): Promise<number> {
  let config: DeviceConfig | undefined;
  try {
    config = loadConfig();
  } catch {
    config = undefined;
  }
  const serverUrl = arg('server') ?? config?.serverUrl;
  const token = arg('token') ?? config?.token;
  if (!serverUrl || !token) {
    console.error('用法：daex-device tunnel [--server <url> --token <token>] [--command codex] [--args JSON]');
    return 2;
  }
  const command = arg('command') ?? process.env['DAEX_DEVICE_COMMAND'] ?? 'codex';
  let args: string[] = [];
  const rawArgs = arg('args');
  if (rawArgs) {
    try {
      const parsed = JSON.parse(rawArgs) as unknown;
      if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== 'string')) {
        throw new Error('args 必须是字符串数组');
      }
      args = parsed as string[];
    } catch {
      console.error('--args 需要 JSON 字符串数组，例如 \'["--model","gpt-5"]\'');
      return 2;
    }
  }
  const daemon = createDeviceDaemon({
    serverUrl,
    token,
    command,
    ...(args.length > 0 ? { args } : {}),
    version: '0.1.0',
    // AND-4：PC 在线时持续上报本机 Agent 能力；掉线/未登录的 Agent 会从快照中消失。
    agentSnapshot: () => probeAgents(exec, { timeoutMs: 4_500 }),
    tunnel: { log: (message) => console.error(message) },
  });
  daemon.start();
  await new Promise<void>((resolve) => {
    const stop = (): void => {
      daemon.stop();
      resolve();
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  });
  return 0;
}

async function main(): Promise<number> {
  const command = process.argv[2] ?? 'doctor';
  if (command === 'login') return login();
  if (command === 'doctor') return doctor();
  if (command === 'worker-register') return workerRegister();
  if (command === 'tunnel') return tunnel();
  if (command === 'version' || command === '--version') {
    console.log('daex-device 0.1.0');
    return 0;
  }
  console.error(`未知命令：${command}（可用：login/doctor/worker-register/tunnel/version）`);
  return 2;
}

// 仅直接执行时跑 main；被测试 import 时保持无副作用
const invokedDirectly =
  process.argv[1]?.replaceAll('\\', '/').endsWith('/cli.ts') ||
  process.argv[1]?.replaceAll('\\', '/').endsWith('/cli.js');
if (invokedDirectly) void main().then((code) => process.exit(code));
