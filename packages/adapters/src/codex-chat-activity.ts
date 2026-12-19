import { open, realpath } from 'node:fs/promises';
import { basename, isAbsolute, relative, sep } from 'node:path';

const MAX_TAIL_BYTES = 2 * 1024 * 1024;
const RECENT_ACTIVITY_MS = 15 * 60_000;

/** Codex instances use separate app servers but write the same turn lifecycle to their rollout. */
export async function hasActiveCodexTurn(file: string, sessionsDir: string, onModified?: (at: number) => void): Promise<boolean> {
  if (!isAbsolute(file) || !/^rollout-.+\.jsonl$/i.test(basename(file))) return false;
  try {
    const [root, path] = await Promise.all([realpath(sessionsDir), realpath(file)]);
    const within = relative(root, path);
    if (!within || within === '..' || within.startsWith('..' + sep) || isAbsolute(within)) return false;
    const handle = await open(path, 'r');
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || !stat.size) return false;
      if (stat.mtimeMs <= Date.now()) onModified?.(stat.mtimeMs);
      if (Date.now() - stat.mtimeMs > RECENT_ACTIVITY_MS) return false;
      const start = Math.max(0, stat.size - MAX_TAIL_BYTES);
      const tail = Buffer.alloc(stat.size - start);
      const { bytesRead } = await handle.read(tail, 0, tail.length, start);
      const lines = tail.subarray(0, bytesRead).toString('utf8').split(/\r?\n/);
      // Skip the first line when the bounded window starts inside a record.
      for (let index = lines.length - 1; index >= (start ? 1 : 0); index--) {
        const line = lines[index]!;
        if (!/"(?:task_started|task_complete|turn_aborted)"/.test(line)) continue;
        try {
          const entry = JSON.parse(line) as { type?: string; payload?: { type?: string; turn_id?: string } };
          if (entry.type !== 'event_msg' || !entry.payload?.turn_id) continue;
          if (entry.payload.type === 'task_started') return true;
          if (entry.payload.type === 'task_complete' || entry.payload.type === 'turn_aborted') return false;
        } catch { /* Ignore a partial line at the end of a running append. */ }
      }
    } finally {
      await handle.close();
    }
  } catch { /* Rollout is inaccessible or was rotated while the list was being refreshed. */ }
  return false;
}
