import type { RemoteBridgePlatform } from './remote-platforms.ts';
import type { RemoteWorkBuddyCommands } from './remote-bootstrap.ts';

export interface PendingRemoteSetup {
  agentId: string;
  name: string;
  cloud: string | null;
  platform: RemoteBridgePlatform;
  teamId: string;
  promptText: string;
  commands: RemoteWorkBuddyCommands | null;
  codexHome?: string;
  connState: 'idle' | 'checking' | 'connected' | 'failed';
  updatedAt: string;
}

const STORAGE_KEY = 'daxe.agents.pending-remote-setup.v1';

export function readPendingRemoteSetups(): Record<string, PendingRemoteSetup> {
  if (typeof localStorage === 'undefined') return {};
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed as Record<string, PendingRemoteSetup>;
  } catch {
    return {};
  }
}

export function savePendingRemoteSetup(setup: PendingRemoteSetup): void {
  if (typeof localStorage === 'undefined' || !setup.agentId) return;
  try {
    const all = readPendingRemoteSetups();
    all[setup.agentId] = setup;
    localStorage.setItem(STORAGE_KEY, JSON.stringify(all));
  } catch {
    // localStorage 不可用时静默忽略
  }
}

export function clearPendingRemoteSetup(agentId: string): void {
  if (typeof localStorage === 'undefined' || !agentId) return;
  try {
    const all = readPendingRemoteSetups();
    if (!(agentId in all)) return;
    delete all[agentId];
    localStorage.setItem(STORAGE_KEY, JSON.stringify(all));
  } catch {
    // localStorage 不可用时静默忽略
  }
}
