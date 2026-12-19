import type { Metrics } from './capacity.ts';

// A stable host for tests of routing, recovery and repository integration.
export const fixtureMetrics: Metrics = (_device, at) => ({ cores: 16, totalMiB: 32768, freeMiB: 24576, busy: 0.1, at });
