import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isTrustedRemoteLoginUrl,
  remoteLoginNeeds,
  remotePlatformOfAgent,
} from '../src/features/agents/remote-login.ts';
import {
  REMOTE_PLATFORM_OPTIONS,
  isRemoteLoginPlatform,
  remoteLoginPlatformLabel,
} from '../src/features/agents/remote-platforms.ts';

test('平台注册表统一覆盖远程 DSH / WorkBuddy / Codex / Antigravity / Trae', () => {
  assert.deepEqual(
    REMOTE_PLATFORM_OPTIONS.map((option) => option.id),
    ['dsh', 'workbuddy', 'codex', 'antigravity', 'trae'],
  );
  assert.deepEqual(
    REMOTE_PLATFORM_OPTIONS.map((option) => option.label),
    ['远程 DSH', '远程 WorkBuddy', '远程 Codex', '远程 Antigravity', '远程 Trae'],
  );
  assert.deepEqual(
    REMOTE_PLATFORM_OPTIONS.map((option) => option.defaultName),
    ['远程 DSH', '远程 WorkBuddy', '远程 Codex', '远程 Antigravity', '远程 Trae'],
  );
  assert.deepEqual(
    REMOTE_PLATFORM_OPTIONS.map((option) => option.tagline.length > 0),
    [true, true, true, true, true],
  );
  assert.equal(REMOTE_PLATFORM_OPTIONS.find((option) => option.id === 'dsh')?.requiresRemoteLogin, false);
  assert.equal(REMOTE_PLATFORM_OPTIONS.find((option) => option.id === 'workbuddy')?.requiresRemoteLogin, true);
  assert.equal(REMOTE_PLATFORM_OPTIONS.find((option) => option.id === 'codex')?.requiresRemoteLogin, true);
  assert.equal(REMOTE_PLATFORM_OPTIONS.find((option) => option.id === 'antigravity')?.requiresRemoteLogin, true);
  assert.equal(REMOTE_PLATFORM_OPTIONS.find((option) => option.id === 'trae')?.requiresRemoteLogin, true);
  for (const option of REMOTE_PLATFORM_OPTIONS) assert.equal(option.icon, option.id);
  assert.equal(remoteLoginPlatformLabel('workbuddy'), 'WorkBuddy');
  assert.equal(remoteLoginPlatformLabel('codex'), 'Codex');
  assert.equal(remoteLoginPlatformLabel('antigravity'), 'Antigravity');
  assert.equal(remoteLoginPlatformLabel('trae'), 'Trae');
  assert.equal(isRemoteLoginPlatform('workbuddy'), true);
  assert.equal(isRemoteLoginPlatform('codex'), true);
  assert.equal(isRemoteLoginPlatform('antigravity'), true);
  assert.equal(isRemoteLoginPlatform('trae'), true);
  assert.equal(isRemoteLoginPlatform('dsh'), false);
});

test('统一远端登录白名单按平台校验：WorkBuddy 保持 origin/pathname 双层约束', () => {
  assert.equal(isTrustedRemoteLoginUrl('workbuddy', 'https://copilot.tencent.com/login?state=1'), true);
  assert.equal(isTrustedRemoteLoginUrl('workbuddy', 'https://copilot.tencent.com/login/'), false);
  assert.equal(isTrustedRemoteLoginUrl('workbuddy', 'https://copilot.tencent.com.evil.example/login'), false);
  assert.equal(isTrustedRemoteLoginUrl('workbuddy', 'https://copilot.tencent.com:8443/login'), false);
  assert.equal(isTrustedRemoteLoginUrl('codex', 'https://auth.openai.com/oauth/authorize?x=1'), true);
  assert.equal(isTrustedRemoteLoginUrl('codex', 'https://chatgpt.com/deviceauth'), true);
  assert.equal(isTrustedRemoteLoginUrl('codex', 'https://auth.openai.com.evil.example/login'), false);
  assert.equal(isTrustedRemoteLoginUrl('codex', 'https://evil.example/auth.openai.com/login'), false);
  assert.equal(isTrustedRemoteLoginUrl('codex', 'https://openai.com/codex/device'), false);
  assert.equal(isTrustedRemoteLoginUrl('codex', 'https://auth.openai.com:8443/codex/device'), false);
  assert.equal(isTrustedRemoteLoginUrl('codex', 'http://auth.openai.com/codex/device'), false);
  assert.equal(isTrustedRemoteLoginUrl('antigravity', 'https://accounts.google.com/o/oauth2/v2/auth'), true);
  assert.equal(isTrustedRemoteLoginUrl('antigravity', 'https://accounts.google.com.evil.example/login'), false);
  assert.equal(isTrustedRemoteLoginUrl('antigravity', 'https://evil.example/accounts.google.com/login'), false);
  assert.equal(isTrustedRemoteLoginUrl('antigravity', 'https://login.google.com/o/oauth2/v2/auth'), false);
  assert.equal(isTrustedRemoteLoginUrl('antigravity', 'https://accounts.google.com:8443/o/oauth2/v2/auth'), false);
  assert.equal(isTrustedRemoteLoginUrl('antigravity', 'http://accounts.google.com/login'), false);
  assert.equal(isTrustedRemoteLoginUrl('codex', 'https://user:pass@auth.openai.com/login'), false);
  assert.equal(isTrustedRemoteLoginUrl('antigravity', 'https://user:pass@accounts.google.com/login'), false);
  // Trae 只在远端终端执行 traecli login；不信任任何浏览器登录地址。
  for (const url of [
    'https://www.trae.ai/login',
    'https://www.trae.cn/login',
    'https://auth.trae.ai/login',
    'http://www.trae.ai/login',
    'javascript:alert(1)',
  ]) assert.equal(isTrustedRemoteLoginUrl('trae', url), false, url);
  assert.equal(isTrustedRemoteLoginUrl('codex', 'https://auth.openai.com/' + 'a'.repeat(2048)), false);
});

test('remotePlatformOfAgent 支持五类平台标记与配置回退', () => {
  const base = {
    remotePlatform: null,
    adapterConfig: {},
    platformConfig: {},
  } as Parameters<typeof remotePlatformOfAgent>[0];
  assert.equal(remotePlatformOfAgent({ ...base, remotePlatform: 'workbuddy' }), 'workbuddy');
  assert.equal(remotePlatformOfAgent({ ...base, remotePlatform: 'codex' }), 'codex');
  assert.equal(remotePlatformOfAgent({ ...base, remotePlatform: 'antigravity' }), 'antigravity');
  assert.equal(remotePlatformOfAgent({ ...base, remotePlatform: 'dsh' }), 'dsh');
  assert.equal(remotePlatformOfAgent({ ...base, remotePlatform: 'trae' }), 'trae');
  assert.equal(remotePlatformOfAgent({ ...base, adapterConfig: { remotePlatform: 'workbuddy' } }), 'workbuddy');
  assert.equal(remotePlatformOfAgent({ ...base, platformConfig: { remotePlatform: 'codex' } }), 'codex');
  assert.equal(remotePlatformOfAgent({ ...base, remotePlatform: undefined }), null);
});

test('remoteLoginNeeds 对通用登录平台生效但不把 DSH 当扫码登录', () => {
  const now = new Date().toISOString();
  const status = (state: 'idle' | 'offline', authStatus: 'fail' | 'ok') => ({
    agentId: 'a', name: 'A', status: state, enabled: true,
    activeRuns: 0, queuedRuns: 0, currentRunId: null, currentIssueId: null,
    lastHeartbeatAt: now, lastError: null, progress: null, message: null, updatedAt: now,
    healthMatrix: {
      agentId: 'a', aggregateCode: authStatus === 'fail' ? 'login_only' : 'ready',
      aggregateLabel: '', aggregateTone: 'warn', allReady: authStatus === 'ok',
      okCount: 5, totalCount: 6, updatedAt: now,
      dimensions: [{
        key: 'authenticated', label: '授权', status: authStatus,
        summary: '', detail: null, lastCheckedAt: now, fixAction: null,
      }],
    },
  }) as Parameters<typeof remoteLoginNeeds>[1];
  const agent = (remotePlatform: 'dsh' | 'workbuddy' | 'codex' | 'antigravity' | 'trae') => ({
    id: 'a', remotePlatform, adapterType: 'external', scope: 'remote', enabled: true,
    lastHeartbeatAt: now, health: 'connected', healthDetail: '远端智能体未登录',
    adapterConfig: { remotePlatform },
  }) as Parameters<typeof remoteLoginNeeds>[0];
  assert.equal(remoteLoginNeeds(agent('workbuddy'), status('idle', 'fail')), true);
  assert.equal(remoteLoginNeeds(agent('codex'), status('idle', 'fail')), true);
  assert.equal(remoteLoginNeeds(agent('antigravity'), status('idle', 'fail')), true);
  assert.equal(remoteLoginNeeds(agent('trae'), status('idle', 'fail')), true);
  assert.equal(remoteLoginNeeds(agent('dsh'), status('idle', 'fail')), false);
  assert.equal(remoteLoginNeeds(agent('workbuddy'), status('idle', 'ok')), false);
  assert.equal(remoteLoginNeeds(agent('workbuddy'), status('offline', 'fail')), false);
});
