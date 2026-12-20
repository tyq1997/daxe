import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  detectAccountFault,
  durationMsFromText,
  resetAtFromError,
  resetAtFromText,
} from './faults.ts';

test('TAN-11214：账号故障严格区分额度/限流与 401/403 熔断，403 不因夹带 rate limit 被归为限流', () => {
  assert.equal(detectAccountFault("You've hit your usage limit. Try again later."), 'quota-exhausted');
  assert.equal(
    detectAccountFault('RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 2h24m51s.'),
    'quota-exhausted',
  );
  assert.equal(detectAccountFault('HTTP 429 Too Many Requests; rate limit exceeded'), 'rate-limited');
  assert.equal(detectAccountFault('HTTP 401 Unauthorized: token expired'), 'credentials-missing');
  assert.equal(
    detectAccountFault('HTTP 403 Forbidden: account disabled due to Terms of Service violation'),
    'permission-denied',
  );
  assert.equal(
    detectAccountFault('403 Forbidden; rate limit exceeded; risk verification required'),
    'permission-denied',
  );
  assert.equal(
    detectAccountFault('Country, region, or territory not supported'),
    'permission-denied',
  );
  // 沙箱的 permission denied 不是账号级风控。
  assert.equal(detectAccountFault('sandbox: read-only file system: permission denied'), undefined);
});

test('TAN-11214：reset_at / retry-after / quotaResetTimeStamp 与 5 小时、周限额重置时间解析', () => {
  const now = new Date('2026-12-20T00:00:00.000Z');
  assert.equal(
    resetAtFromText('{"reset_at":"2026-12-20T08:00:00Z"}', now),
    '2026-12-20T08:00:00.000Z',
  );
  const epochSeconds = Math.floor(Date.parse('2026-12-20T08:00:00Z') / 1_000);
  assert.equal(
    resetAtFromText(`{"resets_at":${epochSeconds}}`, now),
    '2026-12-20T08:00:00.000Z',
  );
  assert.equal(resetAtFromText('Retry-After: 90', now), '2026-12-20T00:01:30.000Z');
  assert.equal(resetAtFromText('retry-after: 1h30m', now), '2026-12-20T01:30:00.000Z');
  assert.equal(
    resetAtFromError(
      Object.assign(new Error('rate limited'), { headers: { 'retry-after': '45' } }),
      now,
    ),
    '2026-12-20T00:00:45.000Z',
  );
  assert.equal(
    resetAtFromText(
      'RESOURCE_EXHAUSTED (code 429): Individual quota reached. Resets in 2h24m51s. ' +
        '{"reason":"QUOTA_EXHAUSTED","quotaResetTimeStamp":"2026-12-20T08:00:00Z"}',
      now,
    ),
    '2026-12-20T08:00:00.000Z',
  );
  assert.equal(
    resetAtFromText('RESOURCE_EXHAUSTED: quota reached. Resets in 2h24m51s.', now),
    '2026-12-20T02:24:51.000Z',
  );
  assert.equal(
    resetAtFromText('Weekly limit reached. Resets in 2d 3h', now),
    '2026-12-22T03:00:00.000Z',
  );
  assert.equal(durationMsFromText('2h24m51s'), 8_691_000);
});

test('TAN-11214：Codex 5 小时限额的本地钟点重置时间（try again at 7:58 PM）按本地时间解析', () => {
  const localNow = new Date(2026, 11, 20, 10, 0, 0, 0);
  const sameDay = new Date(2026, 11, 20, 19, 58, 0, 0).toISOString();
  assert.equal(
    resetAtFromText("You've hit your usage limit. Upgrade or try again at 7:58 PM.", localNow),
    sameDay,
  );
  // 钟点已过时顺延到次日，避免返回过去时间。
  const nextDay = new Date(2026, 11, 21, 9, 15, 0, 0).toISOString();
  assert.equal(resetAtFromText('You have reached the 5-hour limit; resets at 9:15 AM.', localNow), nextDay);
});
