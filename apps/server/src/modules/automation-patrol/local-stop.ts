import { execFile } from 'node:child_process';
import { win32 } from 'node:path';
import { promisify } from 'node:util';
import { worktreeStamp } from './repository.ts';

async function localProcesses() {
  if (process.platform !== 'win32' || !process.env.SystemRoot) return;
  const result = await promisify(execFile)(win32.join(process.env.SystemRoot, 'System32', 'tasklist.exe'),
    ['/fo', 'csv', '/nh'], { windowsHide: true, timeout: 4000 });
  const names = result.stdout.split(/\r?\n/).filter(Boolean).map(row => /^"([^"]+)","[0-9]+",/.exec(row)?.[1]);
  if (!names.length || names.some(name => !name)) return;
  return names as string[];
}

// Never infer an exit just because a CLI session was not persisted.
export async function localAgyStopped(command: string | null | undefined, directory: string, stamp: string,
  list = localProcesses, inspect = worktreeStamp) {
  if (!/^agy(?:\.exe)?$/i.test(win32.basename(command?.trim() || 'agy'))) return false;
  try {
    const names = await list();
    if (!names?.length || names.some(name => /^agy(?:\.exe)?$/i.test(name))) return false;
    return (await inspect(directory))?.key === stamp;
  } catch { return false; }
}
