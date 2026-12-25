import type { DbHandle } from '../../db/client.ts';
import type { NativeChatTurn } from '@daex/adapters';

export type LiveSteerFn = Parameters<NonNullable<NativeChatTurn['onSteerReady']>>[1];

export interface PhoneLiveTurn {
  agentId: string;
  sessionId: string;
  cloudTurnId: string;
  steerTurnId?: string;
  userText: string;
  assistantText: string;
  startedAt: string;
  updatedAt: string;
  steer?: LiveSteerFn;
  steers: Array<{ id: string; text: string; createdAt: string }>;
}

export interface DesktopLiveSteer {
  agentId: string;
  sessionId: string;
  turnId: string;
  adapterType: string;
  steer: LiveSteerFn;
}

const phoneTurns = new WeakMap<DbHandle['sqlite'], Map<string, PhoneLiveTurn>>();
const desktopSteers = new WeakMap<DbHandle['sqlite'], Map<string, DesktopLiveSteer>>();

function phoneKey(agentId: string, sessionId: string): string {
  return `${agentId}\0${sessionId}`;
}

export function startPhoneLiveTurn(
  db: DbHandle,
  init: { agentId: string; sessionId: string; cloudTurnId: string; userText: string; startedAt: string },
) {
  let map = phoneTurns.get(db.sqlite);
  if (!map) {
    map = new Map();
    phoneTurns.set(db.sqlite, map);
  }
  const entry: PhoneLiveTurn = {
    agentId: init.agentId,
    sessionId: init.sessionId,
    cloudTurnId: init.cloudTurnId,
    userText: init.userText,
    assistantText: '',
    startedAt: init.startedAt,
    updatedAt: init.startedAt,
    steers: [],
  };
  let currentKey = init.sessionId ? phoneKey(init.agentId, init.sessionId) : '';
  if (currentKey) map.set(currentKey, entry);

  return {
    setSession(sessionId: string) {
      if (!sessionId || sessionId === entry.sessionId) return;
      if (currentKey && map.get(currentKey) === entry) map.delete(currentKey);
      entry.sessionId = sessionId;
      currentKey = phoneKey(entry.agentId, sessionId);
      map.set(currentKey, entry);
    },
    appendDelta(delta: string) {
      entry.assistantText += delta;
      entry.updatedAt = new Date().toISOString();
    },
    setSteer(steerTurnId: string, steer: LiveSteerFn) {
      entry.steerTurnId = steerTurnId;
      entry.steer = steer;
      entry.updatedAt = new Date().toISOString();
    },
    finish() {
      if (currentKey && map.get(currentKey) === entry) map.delete(currentKey);
    },
  };
}

export function getPhoneLiveTurn(db: DbHandle, agentId: string, sessionId: string): PhoneLiveTurn | undefined {
  return phoneTurns.get(db.sqlite)?.get(phoneKey(agentId, sessionId));
}

export function listPhoneLiveSessionIds(db: DbHandle, agentId: string): Set<string> {
  const map = phoneTurns.get(db.sqlite);
  const ids = new Set<string>();
  if (!map) return ids;
  for (const entry of map.values()) {
    if (entry.agentId === agentId && entry.sessionId) ids.add(entry.sessionId);
  }
  return ids;
}

export function findPhoneLiveSteer(
  db: DbHandle,
  agentId: string,
  sessionId: string,
  steerTurnId: string,
): PhoneLiveTurn | undefined {
  const entry = getPhoneLiveTurn(db, agentId, sessionId);
  if (!entry?.steer || entry.steerTurnId !== steerTurnId) return undefined;
  return entry;
}

export function registerDesktopSteer(db: DbHandle, entry: DesktopLiveSteer): () => void {
  let map = desktopSteers.get(db.sqlite);
  if (!map) {
    map = new Map();
    desktopSteers.set(db.sqlite, map);
  }
  map.set(entry.sessionId, entry);
  return () => {
    if (map.get(entry.sessionId) === entry) map.delete(entry.sessionId);
  };
}

export function findDesktopSteer(db: DbHandle, sessionId: string): DesktopLiveSteer | undefined {
  return desktopSteers.get(db.sqlite)?.get(sessionId);
}
