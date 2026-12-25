import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { clearProfileUsageCache, markProfileUsageStale, probeProfileUsage } from './account-usage.ts';

function makeRoot(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'daxe-usage-cache-'));
  t.after(() => {
    clearProfileUsageCache(undefined, dir);
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  return dir;
}

test('probeProfileUsage uses persistent disk cache until forceRefresh or markProfileUsageStale', async (t) => {
  const root = makeRoot(t);
  const profileDir = 'codex-cache-test';
  mkdirSync(join(root, profileDir), { recursive: true });
  writeFileSync(
    join(root, profileDir, 'auth.json'),
    JSON.stringify({ tokens: { access_token: 'fake-token-for-cache-test' } }),
  );

  let fetchCalls = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    fetchCalls += 1;
    return Response.json({
      plan_type: 'pro',
      rate_limit: { primary_window: { used_percent: 20 + fetchCalls, limit_window_seconds: 18_000 } },
    });
  });

  const profile = {
    id: 'prof-cache-1',
    provider: 'codex' as const,
    billingType: 'subscription' as const,
    profileDir,
  };

  // 1. Cold miss hits upstream once and writes disk cache
  const first = await probeProfileUsage(root, profile, 'codex');
  assert.equal(fetchCalls, 1);
  assert.equal(first.loggedIn, true);
  assert.equal(first.primary?.usedPercent, 21);
  assert.ok(existsSync(join(root, '.usage-cache.json')));

  // 2. Subsequent normal reads reuse cache even well beyond 60s
  const realNow = Date.now();
  t.mock.method(Date, 'now', () => realNow + 10 * 60_000);
  const second = await probeProfileUsage(root, profile, 'codex');
  assert.equal(fetchCalls, 1);
  assert.equal(second.primary?.usedPercent, 21);

  // 3. markProfileUsageStale marks dirty without calling upstream immediately; next read refreshes
  markProfileUsageStale(profile.id, root);
  assert.equal(fetchCalls, 1);
  const third = await probeProfileUsage(root, profile, 'codex');
  assert.equal(fetchCalls, 2);
  assert.equal(third.primary?.usedPercent, 22);

  // 4. forceRefresh always refreshes upstream
  const fourth = await probeProfileUsage(root, profile, 'codex', { forceRefresh: true });
  assert.equal(fetchCalls, 3);
  assert.equal(fourth.primary?.usedPercent, 23);

  // 5. Deleting local auth.json and clearing cache reports logged out
  unlinkSync(join(root, profileDir, 'auth.json'));
  clearProfileUsageCache(profile.id, root);
  const loggedOut = await probeProfileUsage(root, profile, 'codex');
  assert.equal(loggedOut.loggedIn, false);
  assert.equal(fetchCalls, 3);
});
