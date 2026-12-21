import { realpath, stat } from 'node:fs/promises';
import { basename, isAbsolute, relative, sep } from 'node:path';
import { iterateJsonlBackwards, JSONL_TAIL_CHUNK_BYTES } from './session-tail.ts';

const RECENT_ACTIVITY_MS = 15 * 60_000;

async function rollout(file: string, sessionsDir: string) {
  if (!isAbsolute(file) || !/^rollout-.+\.jsonl$/i.test(basename(file))) return;
  const [root, path] = await Promise.all([realpath(sessionsDir), realpath(file)]);
  const within = relative(root, path);
  if (!within || within === '..' || within.startsWith('..' + sep) || isAbsolute(within)) return;
  const info = await stat(path);
  if (!info.isFile() || !info.size) return;
  return { path, info };
}

/** Codex instances use separate app servers but write the same turn lifecycle to their rollout. */
export async function hasActiveCodexTurn(file: string, sessionsDir: string, onModified?: (at: number) => void): Promise<boolean> {
  try {
    const source = await rollout(file, sessionsDir);
    if (!source) return false;
    const { info, path } = source;
    // Windows file timestamps have sub-millisecond precision, Date.now() does not.
    const modified = Math.floor(info.mtimeMs);
    if (modified <= Date.now()) onModified?.(modified);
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

export interface CodexTailTurn {
  id: string;
  startedAt: number;
  messages: { role: 'user' | 'assistant'; text: string }[];
  active: boolean;
  modifiedAt: number;
}

const MAX_TURN_BYTES = 4 * 1024 * 1024;

/** A separate Codex process can report fresh metadata but an older page of turns.
 * Read only public events for the latest turn in the exact authorized rollout.
 * Never reconstruct chat from model inputs, reasoning, or tool output. */
export async function latestCodexTurn(
  file: string, sessionsDir: string, threadId: string, completed?: { id: string; answer: string },
): Promise<CodexTailTurn | undefined> {
  try {
    const source = await rollout(file, sessionsDir);
    if (!source || !threadId || !basename(source.path).endsWith('-' + threadId + '.jsonl')) return;
    const { path, info } = source;
    const messages: CodexTailTurn['messages'] = [];
    let finishedId: string | undefined;
    let final = '';
    for await (const line of iterateJsonlBackwards(path, {
      startOffset: info.size - MAX_TURN_BYTES, endOffset: info.size,
    })) {
      if (!line.text.includes('"event_msg"')) continue;
      let entry;
      try { entry = JSON.parse(line.text); } catch { return; }
      if (entry?.type !== 'event_msg') continue;
      const event = entry.payload;
      if (!event) continue;
      if (event.type === 'thread_rolled_back' || event.type === 'turn_aborted') return;
      if (event.type === 'task_complete') {
        if (finishedId || typeof event.turn_id !== 'string' || !event.turn_id) return;
        finishedId = event.turn_id;
        if (typeof event.last_agent_message === 'string') final = event.last_agent_message;
        if (completed && completed.id === finishedId && completed.answer && (!final || completed.answer.trim() === final.trim())) return;
      } else if (event.type === 'task_started') {
        if (typeof event.turn_id !== 'string' || !event.turn_id || (finishedId && event.turn_id !== finishedId)) return;
        const startedAt = typeof event.started_at === 'number' ? event.started_at * 1000 : Date.parse(entry.timestamp);
        if (!Number.isFinite(startedAt) || startedAt <= 0 || startedAt > Date.now() + 60_000) return;
        messages.reverse();
        if (messages[0]?.role !== 'user') return;
        if (final && (messages.at(-1)?.role !== 'assistant' || messages.at(-1)?.text.trim() !== final.trim())) {
          messages.push({ role: 'assistant', text: final });
        }
        return { id: event.turn_id, startedAt, messages, modifiedAt: Math.floor(info.mtimeMs),
          active: !finishedId && Date.now() - info.mtimeMs <= RECENT_ACTIVITY_MS };
      } else if ((event.type === 'user_message' || event.type === 'agent_message') &&
          typeof event.message === 'string' && event.message.trim()) {
        messages.push({ role: event.type === 'user_message' ? 'user' : 'assistant', text: event.message });
      }
    }
  } catch { /* File rotated or inaccessible. Keep the authorized API page intact. */ }
}
