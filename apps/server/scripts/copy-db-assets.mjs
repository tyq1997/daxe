import { copyFileSync } from 'node:fs';

copyFileSync(new URL('../src/modules/agent-memory/native-hook.mjs', import.meta.url),
  new URL('../dist/modules/agent-memory/native-hook.mjs', import.meta.url));

for (const platform of ['dsh', 'codex', 'antigravity', 'workbuddy', 'trae']) {
  const file = 'modules/chat/' + platform + '-remote-bridge.mjs';
  copyFileSync(new URL('../src/' + file, import.meta.url), new URL('../dist/' + file, import.meta.url));
}

const source = new URL('../src/db/', import.meta.url);
const output = new URL('../dist/db/', import.meta.url);

for (const name of ['indexes.sql', 'fts.sql']) {
  copyFileSync(new URL(name, source), new URL(name, output));
}
