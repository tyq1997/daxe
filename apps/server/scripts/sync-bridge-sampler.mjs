// Keep each downloadable file standalone. Edit the DSH implementation, then run this script.
import { readFileSync, writeFileSync } from 'node:fs';
import { resourceSampler } from '../src/modules/chat/dsh-remote-bridge.mjs';

const canonical = readFileSync(new URL('../src/modules/chat/dsh-remote-bridge.mjs', import.meta.url), 'utf8');
const supervisor = /\/\/ BEGIN generated superviseBridge[\s\S]*?\/\/ END generated superviseBridge/;
const block = canonical.match(supervisor)?.[0];
if (!block) throw Error('Missing DSH supervisor');

for (const platform of ['workbuddy', 'codex', 'antigravity', 'trae']) {
  const file = new URL('../src/modules/chat/' + platform + '-remote-bridge.mjs', import.meta.url);
  const source = readFileSync(file, 'utf8');
  const start = source.indexOf('// BEGIN generated resourceSampler');
  const end = source.indexOf('// END generated resourceSampler');
  if (start < 0 || end <= start) throw new Error('Missing sampler markers in ' + platform);
  if (!supervisor.test(source)) throw Error('Missing supervisor in ' + platform);
  const updated = source.slice(0, source.indexOf('\n', start) + 1)
    + 'export ' + resourceSampler.toString() + '\n' + source.slice(end).replace(supervisor, () => block);
  if (updated !== source) writeFileSync(file, updated);
}
