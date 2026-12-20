// Keep each downloadable file standalone. Edit the DSH implementation, then run this script.
import { readFileSync, writeFileSync } from 'node:fs';
import { resourceSampler } from '../src/modules/chat/dsh-remote-bridge.mjs';

for (const platform of ['workbuddy', 'codex', 'antigravity', 'trae']) {
  const file = new URL('../src/modules/chat/' + platform + '-remote-bridge.mjs', import.meta.url);
  const source = readFileSync(file, 'utf8');
  const start = source.indexOf('// BEGIN generated resourceSampler');
  const end = source.indexOf('// END generated resourceSampler');
  if (start < 0 || end <= start) throw new Error('Missing sampler markers in ' + platform);
  const updated = source.slice(0, source.indexOf('\n', start) + 1)
    + 'export ' + resourceSampler.toString() + '\n' + source.slice(end);
  if (updated !== source) writeFileSync(file, updated);
}
