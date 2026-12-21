import { copyFileSync, readFileSync, writeFileSync } from 'node:fs';

copyFileSync(new URL('../src/modules/agent-memory/native-hook.mjs', import.meta.url),
  new URL('../dist/modules/agent-memory/native-hook.mjs', import.meta.url));

// Stamp the downloadable single-file artifact, including its revision in the issued SHA.
const revision = Number(process.env.SOURCE_DATE_EPOCH || Math.floor(Date.now() / 1000));
if (!Number.isSafeInteger(revision) || revision < 1) throw Error('Invalid bridge build timestamp');
for (const platform of ['dsh', 'codex', 'antigravity', 'workbuddy', 'trae']) {
  const file = 'modules/chat/' + platform + '-remote-bridge.mjs';
  const source = readFileSync(new URL('../src/' + file, import.meta.url), 'utf8');
  const prefix = '// Daxe-Bridge: ' + platform + ' ';
  if (!source.startsWith(prefix)) throw Error('Missing bridge header: ' + platform);
  writeFileSync(new URL('../dist/' + file, import.meta.url), prefix + revision + source.slice(source.indexOf('\n')));
}

const source = new URL('../src/db/', import.meta.url);
const output = new URL('../dist/db/', import.meta.url);

for (const name of ['indexes.sql', 'fts.sql']) {
  copyFileSync(new URL(name, source), new URL(name, output));
}
