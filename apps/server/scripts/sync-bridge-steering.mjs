// Downloadable bridges must be standalone files. Keep their common protocol identical.
import { readFileSync, writeFileSync } from 'node:fs';

const root = new URL('../src/modules/chat/', import.meta.url);
const source = readFileSync(new URL('remote-steer-shared.mjs', root), 'utf8').replace(/\r\n/g, '\n');
const questions = readFileSync(new URL('remote-question-shared.mjs', root), 'utf8').replace(/\r\n/g, '\n');
const start = source.indexOf('/** Shared by');
const rpc = source.indexOf('// Line-delimited JSON-RPC channel');
if (start < 0 || rpc < start) throw Error('Missing shared steering source');
const markers = /\/\/ BEGIN REMOTE STEER SHARED[\s\S]*?\/\/ END REMOTE STEER SHARED/;
for (const platform of ['dsh', 'workbuddy', 'codex', 'antigravity']) {
  const file = new URL(platform + '-remote-bridge.mjs', root);
  const original = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
  if (!markers.test(original)) throw Error('Missing steering markers in ' + platform);
  const block = source.slice(start, ['dsh', 'workbuddy'].includes(platform) ? rpc : undefined).trimEnd()
    .replace('export function createLiveRpc', 'function createLiveRpc');
  let updated = original.replace(markers, () => '// BEGIN REMOTE STEER SHARED\n' + block + '\n// END REMOTE STEER SHARED');
  if (platform !== 'dsh') {
    const section = /\/\/ BEGIN REMOTE QUESTIONS[\s\S]*?\/\/ END REMOTE QUESTIONS/;
    if (!section.test(updated)) throw Error('Missing question markers in ' + platform);
    const shared = questions.slice(questions.indexOf('// BEGIN REMOTE QUESTIONS')).trimEnd();
    updated = updated.replace(section, () => shared + '\n// END REMOTE QUESTIONS');
  }
  if (updated !== original) {
    if (process.argv.includes('--check')) throw Error('Stale steering protocol in ' + platform);
    writeFileSync(file, updated);
  }
}
