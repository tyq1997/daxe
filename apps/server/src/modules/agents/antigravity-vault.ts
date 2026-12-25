/**
 * Antigravity（agy CLI）单机多账号快照保险库与手动切换（与 Orca 同模式）。
 *
 * 原理：
 * - Antigravity CLI 与桌面端共用操作系统凭据库中的唯一登录项（Windows Credential Manager
 *   `gemini:antigravity-unified`），因此同一时刻全机仅能激活 1 个 Google 账号。
 * - 本模块通过标准 Windows CredReadW / CredWriteW + DPAPI（CurrentUser 作用域加密）把每个
 *   Profile 的凭据快照安全保存在各自的隔离目录 `antigravity-vault.json` 内；
 * - 用户点击「保存当前登录」或在完成 `agy login` 后自动写入快照；点击「切换为此账号」时
 *   将目标 Profile 的快照写回系统凭据库，新发起的 agy 会话即刻生效。
 */
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { resolveBinPath } from '@daex/adapters';

const execFileAsync = promisify(execFile);
const VAULT_FILE = 'antigravity-vault.json';
const CRED_TARGET = 'gemini:antigravity-unified';

export interface AntigravityVaultMeta {
  email: string;
  savedAt: string;
}

interface StoredVaultRecord extends AntigravityVaultMeta {
  version: 1;
  target: string;
  userName: string;
  /** DPAPI CurrentUser 保护后的密文 Base64，仅当前 Windows 用户可解开。 */
  protectedBlobBase64: string;
}

const PS_CRED_TYPES = `
Add-Type -AssemblyName System.Security
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;

public static class DaxeWinCred {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct CREDENTIAL {
    public uint Flags;
    public uint Type;
    public string TargetName;
    public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public uint CredentialBlobSize;
    public IntPtr CredentialBlob;
    public uint Persist;
    public uint AttributeCount;
    public IntPtr Attributes;
    public string TargetAlias;
    public string UserName;
  }

  [DllImport("advapi32.dll", EntryPoint = "CredReadW", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool CredRead(string target, uint type, uint reservedFlag, out IntPtr credentialPtr);

  [DllImport("advapi32.dll", EntryPoint = "CredWriteW", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern bool CredWrite([In] ref CREDENTIAL userCredential, [In] uint flags);

  [DllImport("advapi32.dll", EntryPoint = "CredFree", SetLastError = true)]
  public static extern void CredFree([In] IntPtr buffer);
}
"@
`;

async function runPowerShellJson(script: string, extraEnv?: Record<string, string>): Promise<Record<string, unknown>> {
  const { stdout } = await execFileAsync(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
    {
      timeout: 10_000,
      windowsHide: true,
      encoding: 'utf8',
      env: { ...process.env, ...extraEnv },
    },
  );
  const trimmed = stdout.trim();
  if (!trimmed) throw new Error('系统凭据操作未返回结果');
  return JSON.parse(trimmed) as Record<string, unknown>;
}

const ACTIVE_EMAIL_TTL_MS = 5 * 60_000;
let activeEmailCache: { value: string | null; expiresAt: number } | null = null;
let activeEmailPending: Promise<string | null> | null = null;

export function clearActiveAntigravityEmailCache(): void {
  activeEmailCache = null;
}

/** 查询当前本机 agy 激活的 Google 账号邮箱（带 5 分钟内存缓存与并发去重）。 */
export async function getActiveAntigravityEmail(options?: { force?: boolean }): Promise<string | null> {
  const force = Boolean(options?.force);
  if (!force && activeEmailCache && activeEmailCache.expiresAt > Date.now()) {
    return activeEmailCache.value;
  }
  if (!force && activeEmailPending) {
    return activeEmailPending;
  }
  const bin = resolveBinPath('agy', process.env);
  let task: Promise<string | null> | undefined;
  task = (async () => {
    try {
      const { stdout, stderr } = await execFileAsync(bin, ['login', '--status'], {
        timeout: 5_000,
        windowsHide: true,
        encoding: 'utf8',
      });
      const out = `${stdout} ${stderr}`;
      const match = /Signed in as\s+([^\s(]+)/i.exec(out);
      const email = match?.[1] ?? null;
      activeEmailCache = { value: email, expiresAt: Date.now() + ACTIVE_EMAIL_TTL_MS };
      return email;
    } catch {
      activeEmailCache = { value: null, expiresAt: Date.now() + 30_000 };
      return null;
    } finally {
      if (activeEmailPending === task) activeEmailPending = null;
    }
  })();
  activeEmailPending = task;
  return task;
}

/** 仅读取当前 Profile 已保存的账号元数据（不碰密文，毫秒级返回）。 */
export function readAntigravityVaultMeta(resolvedDir: string): AntigravityVaultMeta | null {
  const filePath = join(resolvedDir, VAULT_FILE);
  if (!existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<StoredVaultRecord>;
    if (typeof parsed.email === 'string' && parsed.email.trim() && typeof parsed.protectedBlobBase64 === 'string' && parsed.protectedBlobBase64) {
      return {
        email: parsed.email.trim(),
        savedAt: typeof parsed.savedAt === 'string' ? parsed.savedAt : new Date().toISOString(),
      };
    }
  } catch {
    // ignore corrupt file
  }
  return null;
}

/** 将当前系统已登录的 Antigravity 凭据加密快照保存到目标 Profile 目录。 */
export async function snapshotCurrentAntigravityAccount(resolvedDir: string): Promise<AntigravityVaultMeta> {
  if (process.platform !== 'win32') {
    throw new Error('当前仅支持在 Windows 桌面端保存 Antigravity 系统凭据快照');
  }
  const email = await getActiveAntigravityEmail({ force: true });
  if (!email) {
    throw new Error('本机 Antigravity 尚未登录，请先完成网页登录后再保存');
  }
  const script = `
${PS_CRED_TYPES}
$ptr = [IntPtr]::Zero
if (-not [DaxeWinCred]::CredRead('${CRED_TARGET}', 1, 0, [ref]$ptr)) {
  throw "未在 Windows 凭据管理器中找到 Antigravity 登录凭据"
}
try {
  $cred = [System.Runtime.InteropServices.Marshal]::PtrToStructure($ptr, [Type][DaxeWinCred+CREDENTIAL])
  $bytes = New-Object byte[] $cred.CredentialBlobSize
  if ($cred.CredentialBlobSize -gt 0) {
    [System.Runtime.InteropServices.Marshal]::Copy($cred.CredentialBlob, $bytes, 0, [int]$cred.CredentialBlobSize)
  }
  $protected = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
  @{
    userName = [string]$cred.UserName
    protectedBlobBase64 = [Convert]::ToBase64String($protected)
  } | ConvertTo-Json -Compress
} finally {
  [DaxeWinCred]::CredFree($ptr)
}
`;
  const result = await runPowerShellJson(script);
  const protectedBlobBase64 = String(result['protectedBlobBase64'] ?? '').trim();
  if (!protectedBlobBase64) throw new Error('未能读取 Antigravity 凭据内容');
  const savedAt = new Date().toISOString();
  const record: StoredVaultRecord = {
    version: 1,
    target: CRED_TARGET,
    email,
    userName: String(result['userName'] ?? ''),
    protectedBlobBase64,
    savedAt,
  };
  mkdirSync(resolvedDir, { recursive: true });
  writeFileSync(join(resolvedDir, VAULT_FILE), JSON.stringify(record, null, 2), 'utf8');
  activeEmailCache = { value: email, expiresAt: Date.now() + ACTIVE_EMAIL_TTL_MS };
  return { email, savedAt };
}

/** 将目标 Profile 已保存的 Antigravity 凭据写回系统凭据库，完成手动切号。 */
export async function activateAntigravityAccount(resolvedDir: string): Promise<AntigravityVaultMeta> {
  if (process.platform !== 'win32') {
    throw new Error('当前仅支持在 Windows 桌面端切换 Antigravity 系统凭据');
  }
  const filePath = join(resolvedDir, VAULT_FILE);
  if (!existsSync(filePath)) {
    throw new Error('该账号尚未保存登录快照，请先点击「打开网页登录」或「保存当前登录」');
  }
  const record = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<StoredVaultRecord>;
  if (!record.email || !record.protectedBlobBase64) {
    throw new Error('该账号的凭据快照已损坏，请重新登录保存');
  }
  const script = `
${PS_CRED_TYPES}
$protected = [Convert]::FromBase64String($env:DAXE_AGY_BLOB)
$bytes = [System.Security.Cryptography.ProtectedData]::Unprotect($protected, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
$blobPtr = [System.Runtime.InteropServices.Marshal]::AllocHGlobal($bytes.Length)
try {
  if ($bytes.Length -gt 0) {
    [System.Runtime.InteropServices.Marshal]::Copy($bytes, 0, $blobPtr, $bytes.Length)
  }
  $cred = New-Object DaxeWinCred+CREDENTIAL
  $cred.Flags = 0
  $cred.Type = 1
  $cred.TargetName = '${CRED_TARGET}'
  $cred.UserName = $env:DAXE_AGY_USER
  $cred.CredentialBlobSize = [uint32]$bytes.Length
  $cred.CredentialBlob = $blobPtr
  $cred.Persist = 2
  if (-not [DaxeWinCred]::CredWrite([ref]$cred, 0)) {
    $err = [System.Runtime.InteropServices.Marshal]::GetLastWin32Error()
    throw "写入 Windows 凭据管理器失败（Win32=$err）"
  }
  @{ ok = $true } | ConvertTo-Json -Compress
} finally {
  [System.Runtime.InteropServices.Marshal]::FreeHGlobal($blobPtr)
}
`;
  await runPowerShellJson(script, {
    DAXE_AGY_BLOB: record.protectedBlobBase64,
    DAXE_AGY_USER: record.userName ?? '',
  });
  // 确保默认 ~/.gemini/antigravity-unified-session 标记文件存在
  const geminiDir = join(homedir(), '.gemini');
  try {
    mkdirSync(geminiDir, { recursive: true });
    const marker = join(geminiDir, 'antigravity-unified-session');
    if (!existsSync(marker)) writeFileSync(marker, '', 'utf8');
  } catch { /* ignore */ }

  activeEmailCache = { value: record.email, expiresAt: Date.now() + ACTIVE_EMAIL_TTL_MS };
  return { email: record.email, savedAt: record.savedAt ?? new Date().toISOString() };
}
