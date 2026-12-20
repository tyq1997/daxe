import assert from 'node:assert/strict';
import test from 'node:test';
import { resourceSampler } from './dsh-remote-bridge.mjs';
import { RemoteLoad } from './remote-load.ts';

// The installer delivers a single file. Detect an outdated embedded copy even
// when the platform-specific integration tests use a simulated host.
for (const platform of ['workbuddy', 'codex', 'antigravity', 'trae']) {
  test(platform + ' uses the current DSH sampler and reports a valid host snapshot', async () => {
    const bridge = await import('./' + platform + '-remote-bridge.mjs');
    assert.equal(bridge.resourceSampler.toString(), resourceSampler.toString(),
      'Run node apps/server/scripts/sync-bridge-sampler.mjs after updating resourceSampler');
    const sample = bridge.resourceSampler();
    const first = RemoteLoad.parse(sample(0));
    const second = RemoteLoad.parse(sample(2, 2));
    assert.equal(second.instance, first.instance);
    assert.equal(second.slots, 0);
    assert.notEqual(bridge.resourceSampler()(0).instance, first.instance);
  });
}
