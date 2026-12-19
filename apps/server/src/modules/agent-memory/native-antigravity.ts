import { open, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

async function readTurn(path: string, prompt: string) {
  // Don't follow a client-supplied transcript path, symlink or directory junction.
  if (await realpath(path) !== path) return;
  const file = await open(path, 'r');
  try {
    const { size } = await file.stat();
    const buffer = Buffer.alloc(Math.min(size, 2 * 1024 * 1024));
    await file.read(buffer, 0, buffer.length, size - buffer.length);
    let answer = '';
    for (const line of buffer.toString().trimEnd().split('\n').reverse()) {
      const row = JSON.parse(line);
      if (row.type === 'USER_INPUT') {
        if (row.source !== 'USER_EXPLICIT' || typeof row.content !== 'string') return;
        const text = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/.exec(row.content)?.[1] ?? row.content;
        return text.trim() === prompt.trim() ? answer : undefined;
      }
      if (!answer && row.type === 'PLANNER_RESPONSE' && row.status === 'DONE' && row.source === 'MODEL'
        && typeof row.content === 'string' && !row.tool_calls?.length) answer = row.content;
    }
  } finally { await file.close(); }
}

export async function antigravityReply(home: string, id: string, prompt: string, allowed: () => boolean) {
  if (!/^[a-f0-9-]{36}$/i.test(id)) return '';
  const base = await realpath(home);
  for (const ms of [100, 300, 800, 1500, 2500]) {
    await delay(ms);
    if (!allowed()) return '';
    for (const folder of ['antigravity', 'antigravity-cli']) {
      const path = join(base, '.gemini', folder, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
      const answer = await readTurn(path, prompt).catch(() => undefined);
      if (answer) return answer;
    }
  }
  return '';
}
