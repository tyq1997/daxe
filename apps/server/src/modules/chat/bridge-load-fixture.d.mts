import type { WorkBuddyResourceSample } from './workbuddy-remote-bridge.mjs';

export function simulatedHost(unhealthyPolls?: number): (
  active: number,
  configured?: number,
  sample?: Omit<WorkBuddyResourceSample, 'pressure' | 'active' | 'slots' | 'instance'>,
  now?: number,
) => WorkBuddyResourceSample;
