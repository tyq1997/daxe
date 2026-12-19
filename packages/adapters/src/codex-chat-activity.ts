import { realpath, stat } from 'node:fs/promises';
import { basename, isAbsolute, relative, sep } from 'node:path';
import { iterateJsonlBackwards, JSONL_TAIL_CHUNK_BYTES } from './session-tail.ts';

const RECENT_ACTIVITY_MS = 15 * 60_000;

/** Codex instances use separate app servers but write the same turn lifecycle to their rollout. */
export async function hasActiveCodexTurn(file: string, sessionsDir: string, onModified?: (at: number) => void): Promise<boolean> {
  if (!isAbsolute(file) || !/^rollout-.+\.jsonl$/i.test(basename(file))) return false;
  try {
    const [root, path] = await Promise.all([realpath(sessionsDir), realpath(file)]);
    const within = relative(root, path);
    if (!within || within === '..' || within.startsWith('..' + sep) || isAbsolute(within)) return false;
    const info = await stat(path);
    if (!info.isFile() || !info.size) return false;
    if (info.mtimeMs <= Date.now()) onModified?.(info.mtimeMs);
    if (Date.now() - info.mtimeMs > RECENT_ACTIVITY_MS) return false;
    // Read only bounded chunks from the end; expand backwards until the newest
    // turn lifecycle record is found. Complete lines only, so a line split at a
    // chunk boundary is never counted.
    for await (const line of iterateJsonlBackwards(path, { chunkBytes: JSONL_TAIL_CHUNK_BYTES })) {
      if (!/"(?:task_started|task_complete|turn_aborted)"/.test(line.text)) continue;
      try {
        const entry = JSON.parse(line.text) as { type?: string; payload?: { type?: string; turn_id?: string } };
        if (entry.type !== 'event_msg' || !entry.payload?.turn_id) continue;
        if (entry.payload.type === 'task_started') return true;
        if (entry.payload.type === 'task_complete' || entry.payload.type === 'turn_aborted') return false;
      } catch { /* Ignore a partial line at the end of a running append. */ }
    }
  } catch { /* Rollout is inaccessible or was rotated while the list was being refreshed. */ }
  return false;
}
