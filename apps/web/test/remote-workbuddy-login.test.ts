import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isTrustedRemoteWorkBuddyAuthUrl,
  openRemoteWorkBuddyAuthUrl,
  remoteWorkBuddyNeedsLogin,
} from '../src/features/agents/remote-workbuddy-login.ts';

test('WorkBuddy authUrl 白名单：仅 https://copilot.tencent.com/login', () => {
  assert.equal(isTrustedRemoteWorkBuddyAuthUrl('https://copilot.tencent.com/login'), true);
  assert.equal(isTrustedRemoteWorkBuddyAuthUrl('https://copilot.tencent.com/login?state=abc&from=wb'), true);
  assert.equal(isTrustedRemoteWorkBuddyAuthUrl('http://copilot.tencent.com/login'), false);
  assert.equal(isTrustedRemoteWorkBuddyAuthUrl('https://copilot.tencent.com.evil.example/login'), false);
  assert.equal(isTrustedRemoteWorkBuddyAuthUrl('https://evil.copilot.tencent.com/login'), false);
  assert.equal(isTrustedRemoteWorkBuddyAuthUrl('https://copilot.tencent.com/'), false);
  assert.equal(isTrustedRemoteWorkBuddyAuthUrl('https://copilot.tencent.com/login/extra'), false);
  assert.equal(isTrustedRemoteWorkBuddyAuthUrl('https://user:pass@copilot.tencent.com/login'), false);
  assert.equal(isTrustedRemoteWorkBuddyAuthUrl('javascript:alert(1)'), false);
  assert.equal(isTrustedRemoteWorkBuddyAuthUrl(null), false);
  assert.equal(isTrustedRemoteWorkBuddyAuthUrl(''), false);
});

test('openRemoteWorkBuddyAuthUrl 拒绝白名单外地址且不调用 window.open', () => {
  const previous = (globalThis as { window?: unknown }).window;
  const opened: string[] = [];
  try {
    (globalThis as { window?: unknown }).window = {
      open: (url: string) => { opened.push(url); return {}; },
    };
    assert.equal(openRemoteWorkBuddyAuthUrl('https://copilot.tencent.com.evil.example/login?token=leak'), false);
    assert.equal(openRemoteWorkBuddyAuthUrl('https://copilot.tencent.com/other?state=x'), false);
    assert.deepEqual(opened, []);
    assert.equal(openRemoteWorkBuddyAuthUrl('https://copilot.tencent.com/login?state=ok'), true);
    assert.deepEqual(opened, ['https://copilot.tencent.com/login?state=ok']);
  } finally {
    (globalThis as { window?: unknown }).window = previous;
  }
});

test('remoteWorkBuddyNeedsLogin：仅远端在线且未登录/登录过期时提示', () => {
  const now = new Date().toISOString();
  const agent = {
    id: 'wb-card', remotePlatform: 'workbuddy', adapterType: 'external', scope: 'remote',
    enabled: true, lastHeartbeatAt: now, health: 'connected',
    healthDetail: '远端 WorkBuddy 未登录，点击远程扫码登录',
  } as Parameters<typeof remoteWorkBuddyNeedsLogin>[0];
  const status = (state: 'idle' | 'working' | 'offline' | 'error', authStatus: 'fail' | 'ok' | 'unknown') => ({
    agentId: 'wb-card', name: '远程 WorkBuddy', status: state, enabled: true,
    activeRuns: 0, queuedRuns: 0, currentRunId: null, currentIssueId: null,
    lastHeartbeatAt: now, lastError: null, progress: null, message: null, updatedAt: now,
    healthMatrix: {
      agentId: 'wb-card', aggregateCode: authStatus === 'fail' ? 'login_only' : 'ready',
      aggregateLabel: '', aggregateTone: 'warn', allReady: authStatus === 'ok',
      okCount: authStatus === 'ok' ? 6 : 5, totalCount: 6, updatedAt: now,
      dimensions: [{
        key: 'authenticated', label: '授权', status: authStatus as 'fail' | 'ok' | 'unknown',
        summary: '', detail: null, lastCheckedAt: now, fixAction: null,
      }],
    },
  }) as Parameters<typeof remoteWorkBuddyNeedsLogin>[1];
  assert.equal(remoteWorkBuddyNeedsLogin(agent, status('idle', 'fail')), true);
  assert.equal(remoteWorkBuddyNeedsLogin(agent, status('working', 'fail')), true);
  assert.equal(remoteWorkBuddyNeedsLogin(agent, status('idle', 'ok')), false);
  assert.equal(remoteWorkBuddyNeedsLogin(agent, status('offline', 'fail')), false);
  assert.equal(remoteWorkBuddyNeedsLogin(agent, status('error', 'fail')), false);
  // 健康矩阵缺失时回退到 agent.health / healthDetail。
  assert.equal(remoteWorkBuddyNeedsLogin(agent, status('idle', 'unknown')), true);
  assert.equal(remoteWorkBuddyNeedsLogin(
    { ...agent, health: 'unauthenticated', healthDetail: '远端 WorkBuddy 登录已过期' },
    status('idle', 'unknown'),
  ), true);
  assert.equal(remoteWorkBuddyNeedsLogin(
    { ...agent, healthDetail: '远端 WorkBuddy 已登录' },
    status('idle', 'ok'),
  ), false);
  assert.equal(remoteWorkBuddyNeedsLogin(
    { ...agent, remotePlatform: 'dsh' },
    status('idle', 'fail'),
  ), false);
});
