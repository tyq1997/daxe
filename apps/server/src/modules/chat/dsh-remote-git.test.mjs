import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, renameSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { prepareRemoteWorktree, transferGit } from './dsh-remote-bridge.mjs';

test('DSH reuses the pinned commit offline, preserves edits and refuses a missing base', async t => {
  const root = mkdtempSync(join(tmpdir(), 'daxe-remote-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const remoteUrl = join(root, 'origin');
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'dev', remoteUrl);
  git('-C', remoteUrl, '-c', 'user.email=test@example.org', '-c', 'user.name=test', 'commit', '--allow-empty', '-qm', 'base');
  const base = git('-C', remoteUrl, 'rev-parse', 'HEAD');
  const work = (branch, sha = base) => prepareRemoteWorktree({ remoteUrl, branch, base: sha }, { root });
  const dir = await work('patrol/one');
  writeFileSync(join(dir, 'draft'), 'keep');
  renameSync(remoteUrl, remoteUrl + '-offline');
  assert.equal(git('-C', await work('patrol/two'), 'rev-parse', 'HEAD'), base);
  assert.equal(readFileSync(join(await work('patrol/one'), 'draft'), 'utf8'), 'keep');
  await assert.rejects(work('patrol/three', 'a'.repeat(40)));
  await assert.rejects(work('patrol/four', 'dev'), /基线/);
});

test('DSH retries transient transport errors locally, never auth or certificate failures', async () => {
  const calls = [], delays = [];
  const git = async args => {
    calls.push(args);
    if (calls.length < 3) throw Error('TLS connect error: unexpected eof while reading');
    return 'ok';
  };
  assert.equal(await transferGit(['fetch'], {}, git, ms => delays.push(ms)), 'ok');
  assert.deepEqual(calls[1], ['-c', 'http.version=HTTP/1.1', 'fetch']);
  assert.deepEqual(delays, [1000, 3000]);
  for (const msg of ['TLS connect error: certificate expired', 'Authentication failed', 'connection was reset']) {
    let tries = 0;
    await assert.rejects(transferGit(['fetch'], {}, async () => { tries++; throw Error(msg); }, () => {}));
    assert.equal(tries, msg.includes('reset') ? 3 : 1);
  }
});
