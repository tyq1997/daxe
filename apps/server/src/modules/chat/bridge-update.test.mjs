import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { superviseBridge } from './dsh-remote-bridge.mjs';

const sha = source => createHash('sha256').update(source).digest('hex');
const config = { channel: 'test', agentId: 'test', key: 'paired' };
const source = (version, start = '') => '// Daxe-Bridge: codex ' + version +
  '\nexport function launchBridge(options, updates) {\n' +
  '  return options.make(' + version + ', updates, () => { ' + start + ' });\n}\n';

async function fixture(t, changes = {}, timeout = 1000) {
  const dir = mkdtempSync(join(tmpdir(), 'daxe-update-'));
  const file = join(dir, 'bridge.mjs');
  writeFileSync(file, source(1));
  const events = [];
  let poll, trial, checks = 0;
  const send = async (_, method, body) => {
    assert.equal(method, 'bridge/update');
    checks++;
    const next = changes.source ?? source(2);
    return { status: 200, data: JSON.stringify({
      platform: 'codex', revision: 2, sha256: sha(next), source: next, ...changes,
    }) };
  };
  const options = {
    make(version, updates, onStart) {
      return {
        start() {
          events.push('start ' + version);
          trial = () => updates.trial;
          poll = (idle, next) => updates.poll(next, send, idle);
          onStart?.();
        },
        stop() { events.push('stop ' + version); },
      };
    },
  };
  const bridge = superviseBridge(options, pathToFileURL(file), (_, updates) => options.make(1, updates), timeout);
  t.after(async () => {
    await bridge.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  await bridge.start();
  return {
    events, file, checks: () => checks, trial: () => trial(), files: () => readdirSync(dir).sort(),
    async poll(idle = true, next = config) {
      const result = await poll(idle, next);
      await delay(0);
      return result;
    },
  };
}

test('checks in background, waits for idle, commits only after healthy poll and keeps backup', async t => {
  const b = await fixture(t);
  await b.poll(true, { ...config, autoUpdate: false });
  await b.poll(true, { ...config, channel: undefined });
  assert.equal(b.checks(), 0);
  await b.poll(false);
  await b.poll(false);
  assert.equal(b.checks(), 1);
  assert.deepEqual(b.events, ['start 1']);
  assert.equal(await b.poll(), true);
  assert.deepEqual(b.events, ['start 1', 'stop 1', 'start 2']);
  assert.equal(b.trial(), true);
  assert.equal(readFileSync(b.file, 'utf8'), source(1));
  await b.poll();
  assert.equal(b.trial(), false);
  assert.equal(readFileSync(b.file, 'utf8'), source(2));
  assert.equal(readFileSync(b.file + '.bak', 'utf8'), source(1));
  assert.deepEqual(b.files(), ['bridge.mjs', 'bridge.mjs.bak']);
  assert.equal(await b.poll(), false);
  assert.equal(b.checks(), 1);
});

test('ignores invalid, cross-platform, obsolete or unparseable updates and changed pairing', async t => {
  for (const change of [
    { sha256: sha('wrong') }, { platform: 'dsh' }, { revision: 1, source: source(1) },
    { source: source(2).replace('codex', 'dsh') }, { source: source(2) + 'syntax error!' }, {},
  ]) {
    const b = await fixture(t, change);
    await b.poll();
    await b.poll(true, Object.keys(change).length ? config : { ...config, key: 'changed' });
    assert.deepEqual(b.events, ['start 1']);
    assert.deepEqual(b.files(), ['bridge.mjs']);
    assert.equal(readFileSync(b.file, 'utf8'), source(1));
  }
});

test('failed startup, timeout and external replacement retain installed file and resume the old bridge', async t => {
  for (const scenario of ['throw', 'timeout', 'overwrite']) {
    const b = await fixture(t, { source: source(2, scenario === 'throw' ? 'throw Error()' : '') }, 60);
    await b.poll();
    await b.poll();
    if (scenario === 'timeout') await delay(100);
    if (scenario === 'overwrite') {
      writeFileSync(b.file, 'manually installed');
      await b.poll();
    }
    assert.deepEqual(b.events, ['start 1', 'stop 1', 'start 2', 'stop 2', 'start 1']);
    assert.deepEqual(b.files(), ['bridge.mjs']);
    assert.equal(readFileSync(b.file, 'utf8'), scenario === 'overwrite' ? 'manually installed' : source(1));
  }
});

test('all five standalone bundles share the supervisor and load with no process side effects', async () => {
  for (const platform of ['dsh', 'codex', 'antigravity', 'workbuddy', 'trae']) {
    const bridge = await import('./' + platform + '-remote-bridge.mjs');
    assert.equal(bridge.superviseBridge.toString(), superviseBridge.toString());
    assert.equal(typeof bridge.launchBridge, 'function');
  }
});

test('real Codex bridge uses the encrypted channel, busy trial and resumes normal polling', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'daxe-update-real-'));
  const file = join(dir, 'codex-remote-bridge.mjs');
  const source = readFileSync(new URL('./codex-remote-bridge.mjs', import.meta.url), 'utf8');
  const newer = source.replace(/^.*?\n/, '// Daxe-Bridge: codex 99\n');
  writeFileSync(file, source);
  const installed = await import(pathToFileURL(file).href);
  const key = Buffer.alloc(32, 3).toString('base64url');
  const cfg = {
    agentId: 'paired', channel: sha('channel'), key, cloud: 'https://example.test',
    codexBin: join(dir, 'absent-cli'), codexHome: join(dir, 'home'),
  };
  const frames = [];
  const fetchImpl = async (_, init) => {
    const frame = installed.openPacket(key, 'request', JSON.parse(init.body).packet);
    frames.push(frame);
    const data = frame.path === 'bridge/update'
      ? { platform: 'codex', revision: 99, sha256: sha(newer), source: newer }
      : { agentId: cfg.agentId };
    return new Response(installed.seal(key, 'response', {
      id: frame.id, agentId: cfg.agentId, status: 200, data: JSON.stringify(data),
    }));
  };
  const supervisor = installed.superviseBridge({
    config: cfg, fetchImpl, pollIntervalMs: 30, writeManagedConfig: false,
  });
  t.after(async () => {
    await supervisor.stop();
    rmSync(dir, { recursive: true, force: true, maxRetries: 8 });
  });
  await supervisor.start();
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline && !(readFileSync(file, 'utf8') === newer &&
      frames.filter(f => f.path === 'chat/poll').at(-1)?.body.busy === false)) await delay(20);
  assert.equal(sha(readFileSync(file)), sha(newer));
  assert.equal(sha(readFileSync(file + '.bak')), sha(source));
  const checks = frames.filter(f => f.path === 'bridge/update');
  assert.equal(checks.length, 1);
  assert.equal(checks[0].body.sha256, sha(source));
  const busy = frames.findIndex(f => f.path === 'chat/poll' && f.body.busy);
  assert.ok(busy > 0);
  assert.equal(frames.slice(busy + 1).find(f => ['claim', 'chat/poll'].includes(f.path))?.path, 'chat/poll');
});
