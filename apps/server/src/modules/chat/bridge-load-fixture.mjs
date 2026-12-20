import { resourceSampler } from './dsh-remote-bridge.mjs';

// Exercise the real ramp and recovery logic without depending on CI host load
// or waiting for the 15s launch interval between simulated ticks.
export function simulatedHost(unhealthyPolls = 0) {
  const sample = resourceSampler();
  let time = 0;
  return (active, cap) => {
    time += 20000;
    return sample(active, cap, {
      cpu: 20, totalMiB: 32768, availableMiB: unhealthyPolls-- > 0 ? 36 : 23000,
      rssMiB: 440, heapPercent: 5,
    }, time);
  };
}
