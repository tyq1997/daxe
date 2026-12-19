import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';

/**
 * 本机默认工作目录（TAN-10041）：首次启动向导写入，run 未指定 repoPath 时使用。
 * 存储：DAEX_WORKSPACE_FILE 或 ~/.daex/workspace.json。
 */

function storePath(): string {
  return process.env['DAEX_WORKSPACE_FILE']?.trim() || join(homedir(), '.daex', 'workspace.json');
}

export function writeDefaultWorkspace(path: string): string {
  const value = path.trim();
  if (!value) throw new Error('工作目录不能为空');
  if (/[\0\r\n]/.test(value)) throw new Error('工作目录包含控制字符');
  if (!isAbsolute(value)) throw new Error('工作目录必须是绝对路径');
  const resolved = resolve(value);
  const file = storePath();
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ path: resolved, updatedAt: new Date().toISOString() }, null, 2), 'utf8');
  return resolved;
}

export function readDefaultWorkspace(): string | null {
  try {
    const parsed = JSON.parse(readFileSync(storePath(), 'utf8')) as { path?: unknown };
    if (typeof parsed.path === 'string' && parsed.path.trim() && isAbsolute(parsed.path)) return parsed.path;
  } catch { /* The first launch has no saved preference. */ }
  if (process.platform !== 'win32') return null;
  return join(existsSync('D:\\') ? 'D:\\' : homedir(), 'Daxe工作目录');
}
