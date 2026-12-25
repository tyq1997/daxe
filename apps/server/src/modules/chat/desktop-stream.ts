import { randomUUID } from 'node:crypto';
import type { DbHandle } from '../../db/client.ts';

// Only the interactive desktop send route writes here. Mobile bridge execution,
// background patrols, system messages, attachments and tool traces never enter it.
export type DesktopStream = {
  clientMessageId: string;
  sessionId: string | undefined;
  title?: string;
  model?: string;
  prompt: string;
  startedAt: string;
  text: string;
  end?: 'completed' | 'failed' | 'cancelled';
  binding?: { target: string; session: string; turn: string };
  offset: number;
  index: number;
  pending?: string;
  retryAt: number;
  flushing: boolean;
};

const streams = new WeakMap<DbHandle['sqlite'], Map<string, Set<DesktopStream>>>();

export function desktopStreams(db: DbHandle, agent: string) {
  return streams.get(db.sqlite)?.get(agent);
}

export function startDesktopStream(db: DbHandle, agent: string, sessionId: string | undefined,
  prompt: string, startedAt: string, model?: string) {
  if (!prompt || prompt.length > 40_000) return;
  const agents = streams.get(db.sqlite) ?? new Map<string, Set<DesktopStream>>();
  streams.set(db.sqlite, agents);
  const active = agents.get(agent) ?? new Set<DesktopStream>();
  agents.set(agent, active);
  const turn: DesktopStream = { clientMessageId: 'pc-live-' + randomUUID(), sessionId, prompt,
    startedAt, ...(model ? { model } : {}), text: '', offset: 0, index: 0, retryAt: 0, flushing: false };
  active.add(turn);
  return {
    session(id: string, title: string) { turn.sessionId = id; turn.title = title; },
    update(text: string) { turn.text = text; },
    finish(end: NonNullable<DesktopStream['end']>) {
      turn.end = end;
      // Disconnected or unpaired desktops must not retain transcript buffers.
      if (!turn.sessionId) active.delete(turn);
      else {
        const ref = new WeakRef(turn);
        setTimeout(() => { const item = ref.deref(); if (item) active.delete(item); }, 300_000).unref();
      }
    },
  };
}
