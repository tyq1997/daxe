import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { createElement } from 'react';
import { canManage, createTeamsApi, inviteTokenFromHash, type MemberView, type TeamSummary } from '../src/features/teams/api.ts';

test('inviteTokenFromHash：从 #/teams/invite?token= 取 token，其它 hash 返回 null', () => {
  assert.equal(inviteTokenFromHash('#/teams/invite?token=abc123'), 'abc123');
  assert.equal(inviteTokenFromHash('#/teams/invite?foo=1&token=xyz'), 'xyz');
  assert.equal(inviteTokenFromHash('#/teams'), null);
  assert.equal(inviteTokenFromHash('#/teams/invite?token='), null);
  assert.equal(inviteTokenFromHash(undefined), null);
});

test('canManage：客户端按钮可见性与服务端矩阵一致', () => {
  assert.equal(canManage('owner', 'owner.transfer'), true);
  assert.equal(canManage('admin', 'member.remove'), true);
  assert.equal(canManage('member', 'member.remove'), false);
  assert.equal(canManage('viewer', 'member.invite'), false);
  assert.equal(canManage(undefined, 'member.invite'), false);
});

test('createTeamsApi：邀请/接受/移除走正确的路径与载荷', async () => {
  const calls: Array<{ method: string; path: string; body?: unknown }> = [];
  const deps = {
    async get<T>(path: string): Promise<T> {
      calls.push({ method: 'GET', path });
      if (path === '/api/teams') {
        return { items: [{ id: 'team-a', name: 'A', key: 'TA', role: 'owner' }] } as T;
      }
      if (path.endsWith('/members')) {
        return { items: [{ userId: 'u1', role: 'owner', email: 'o@example.com', name: 'O' }] } as T;
      }
      return { items: [] } as T;
    },
    async post<T>(path: string, body?: unknown): Promise<T> {
      calls.push({ method: 'POST', path, body });
      if (path === '/api/teams/invites/accept') return { teamId: 'team-a', role: 'member' } as T;
      return { invite: { id: 'i1', email: 'x@example.com', role: 'member', expiresAt: '2026-01-01' } } as T;
    },
    async del<T>(path: string): Promise<T> {
      calls.push({ method: 'DELETE', path });
      return {} as T;
    },
  };

  const api = createTeamsApi(deps);
  const teams = await api.listTeams();
  assert.equal(teams[0]?.role, 'owner');
  const members = await api.listMembers('team-a');
  assert.equal(members[0]?.userId, 'u1');
  await api.invite('team-a', 'x@example.com', 'member');
  await api.accept('tok');
  await api.removeMember('team-a', 'u2');

  assert.deepEqual(
    calls.map((call) => `${call.method} ${call.path}`),
    [
      'GET /api/teams',
      'GET /api/teams/team-a/members',
      'POST /api/teams/team-a/invites',
      'POST /api/teams/invites/accept',
      'DELETE /api/teams/team-a/members/u2',
    ],
  );
  assert.deepEqual(calls[2]?.body, { email: 'x@example.com', role: 'member' });
  assert.deepEqual(calls[3]?.body, { token: 'tok' });
});

test('DOM：团队页渲染成员/邀请按钮，提交邀请调用 API；viewer 看不到邀请表单', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/#/teams',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  globalThis.window = window as unknown as Window & typeof globalThis;
  globalThis.document = window.document as unknown as Document;
  globalThis.HTMLElement = window.HTMLElement as unknown as typeof HTMLElement;
  globalThis.Event = window.Event as unknown as typeof Event;
  globalThis.Node = window.Node as unknown as typeof Node;
  globalThis.IS_REACT_ACT_ENVIRONMENT = false;

  const { createRoot } = await import('react-dom/client');
  const { TeamsPage } = await import('../src/features/teams/TeamsPage.ts');

  const invited: string[] = [];
  const teams: TeamSummary[] = [{ id: 'team-a', name: 'Team A', key: 'TA', role: 'admin' }];
  const members: MemberView[] = [
    { userId: 'u1', role: 'owner', email: 'owner@example.com', name: 'Owner' },
    { userId: 'u2', role: 'member', email: 'm@example.com', name: 'Member' },
  ];
  const api = {
    listTeams: async () => teams,
    listMembers: async () => members,
    listInvites: async () => [],
    invite: async (_teamId: string, email: string) => {
      invited.push(email);
      return { id: 'i1', email, role: 'member' as const, expiresAt: '2026-01-01', acceptedAt: null, revokedAt: null };
    },
    accept: async () => ({ teamId: 'team-a', role: 'member' as const }),
    removeMember: async () => undefined,
  };

  const container = window.document.querySelector<HTMLElement>('#root')!;
  const root = createRoot(container);
  root.render(createElement(TeamsPage, { api }));
  await new Promise((resolve) => setTimeout(resolve, 80));

  assert.match(container.textContent ?? '', /Team A/);
  assert.match(container.textContent ?? '', /Owner/);
  assert.ok(container.querySelector('form.teams-invite-form'), 'admin 应看到邀请表单');

  const emailInput = container.querySelector<HTMLInputElement>('input[name="email"]')!;
  Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(
    emailInput,
    'new@example.com',
  );
  emailInput.dispatchEvent(new window.Event('input', { bubbles: true }));
  await new Promise((resolve) => setTimeout(resolve, 30));
  container.querySelector<HTMLButtonElement>('form.teams-invite-form button[type="submit"]')!
    .dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.deepEqual(invited, ['new@example.com']);

  // viewer：无邀请表单
  root.unmount();
  teams[0] = { ...teams[0]!, role: 'viewer' };
  const container2 = window.document.createElement('div');
  window.document.body.append(container2);
  const root2 = createRoot(container2);
  root2.render(createElement(TeamsPage, { api }));
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(container2.querySelector('form.teams-invite-form'), null);
  root2.unmount();
  dom.window.close();
});

test('团队切换：filterByTeam 只保留当前团队 + 个人资源，并写入 localStorage', async () => {
  const { filterByTeam, readCurrentTeam, resolveInitialTeam, writeCurrentTeam, CURRENT_TEAM_KEY } = await import(
    '../src/features/teams/team-context.ts'
  );
  const items = [
    { id: 'a', teamId: 'team-a' },
    { id: 'b', teamId: 'team-b' },
    { id: 'p', teamId: null },
  ];
  assert.deepEqual(filterByTeam(items, 'team-a').map((item) => item.id), ['a', 'p']);
  assert.deepEqual(filterByTeam(items, 'team-b').map((item) => item.id), ['b', 'p']);
  assert.deepEqual(filterByTeam(items, null).map((item) => item.id), ['p']);

  const map = new Map<string, string>();
  const storage = { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v) };
  writeCurrentTeam(storage, 'team-b');
  assert.equal(map.get(CURRENT_TEAM_KEY), 'team-b');
  assert.equal(readCurrentTeam(storage), 'team-b');
  writeCurrentTeam(storage, null);
  assert.equal(readCurrentTeam(storage), null);

  const teams = [
    { id: 'team-a', name: 'A 团队', key: 'TA' },
    { id: 'team-b', name: 'B 团队', key: 'TB' },
  ];
  assert.equal(resolveInitialTeam(teams, null), 'team-a', '首次登录或未选中时默认选第一个团队');
  assert.equal(resolveInitialTeam(teams, 'team-b'), 'team-b', '已选有效团队保持不变');
  assert.equal(resolveInitialTeam(teams, 'deleted-team'), 'team-a', '已失效团队自动回落到第一个团队');
  assert.equal(resolveInitialTeam([], 'team-a'), null, '无团队时返回 null');
});

test('DOM：团队设置页可邀请、改角色、展示活动；刷新（重挂载）后仍从服务端读回', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/#/teams/settings',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  globalThis.window = window as unknown as Window & typeof globalThis;
  globalThis.document = window.document as unknown as Document;
  globalThis.HTMLElement = window.HTMLElement as unknown as typeof HTMLElement;
  globalThis.Event = window.Event as unknown as typeof Event;
  globalThis.Node = window.Node as unknown as typeof Node;
  globalThis.IS_REACT_ACT_ENVIRONMENT = false;

  const { createRoot } = await import('react-dom/client');
  const { TeamSettings } = await import('../src/features/teams/TeamSettings.ts');

  const state = {
    members: [
      { userId: 'u-owner', role: 'owner' as const, email: 'owner@example.com', name: 'Owner' },
      { userId: 'u-member', role: 'member' as const, email: 'm@example.com', name: 'Member' },
    ],
    invites: [] as Array<{ id: string; email: string; role: string; expiresAt: string; acceptedAt: string | null; revokedAt: string | null }>,
    audit: [{ id: 'a1', actorId: 'u-owner', action: 'member.invited', at: '2026-01-01' }],
  };
  const calls: string[] = [];
  const api = {
    listTeams: async () => [],
    listMembers: async () => state.members,
    listInvites: async () => state.invites,
    listAudit: async () => state.audit,
    invite: async (_t: string, email: string, role: string) => {
      calls.push('invite:' + email + ':' + role);
      const invite = { id: 'i1', email, role, expiresAt: '2026-02-01', acceptedAt: null, revokedAt: null };
      state.invites = [invite];
      state.audit = [{ id: 'a2', actorId: 'u-owner', action: 'member.invited', at: '2026-01-02' }, ...state.audit];
      return invite;
    },
    accept: async () => ({ teamId: 'team-a', role: 'member' as const }),
    removeMember: async () => undefined,
    updateMemberRole: async (_t: string, userId: string, role: string) => {
      calls.push('role:' + userId + ':' + role);
      state.members = state.members.map((m) => (m.userId === userId ? { ...m, role: role as typeof m.role } : m));
    },
    transferOwner: async () => undefined,
  };

  const teams = [{ id: 'team-a', name: 'Team A', key: 'TA', role: 'owner' as const }];
  const container = window.document.querySelector<HTMLElement>('#root')!;
  const root = createRoot(container);
  root.render(createElement(TeamSettings, { api: api as never, teams }));
  await new Promise((resolve) => setTimeout(resolve, 100));

  assert.match(container.textContent ?? '', /Owner/);
  assert.equal(container.querySelectorAll('[data-testid="settings-members"] li').length, 2);

  // 改角色
  const memberSelect = container.querySelector<HTMLSelectElement>('select[aria-label="修改 u-member 的角色"]')!;
  Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value')!.set!.call(memberSelect, 'admin');
  memberSelect.dispatchEvent(new window.Event('change', { bubbles: true }));
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.ok(calls.includes('role:u-member:admin'));

  // 邀请
  const emailInput = container.querySelector<HTMLInputElement>('input[name="invite-email"]')!;
  Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!.call(emailInput, 'new@example.com');
  emailInput.dispatchEvent(new window.Event('input', { bubbles: true }));
  await new Promise((resolve) => setTimeout(resolve, 30));
  container.querySelector<HTMLButtonElement>('form.team-settings__invite button[type="submit"]')!
    .dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.ok(calls.includes('invite:new@example.com:member'));
  assert.match(container.textContent ?? '', /已邀请 new@example.com/);

  root.unmount();
  // 「刷新」：重新挂载后仍从服务端读回成员（角色已更新）
  const container2 = window.document.createElement('div');
  window.document.body.append(container2);
  const root2 = createRoot(container2);
  root2.render(createElement(TeamSettings, { api: api as never, teams }));
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.match(container2.textContent ?? '', /Member/);
  assert.match(container2.textContent ?? '', /Lead/);
  assert.ok(container2.querySelector('.member-avatar'), '成员应有首字母头像');
  assert.ok(container2.querySelector('.role-badge--lead'), 'admin 角色显示 Lead 徽标');
  root2.unmount();
  dom.window.close();
});

test('DOM：Agent 共享显示归属与掩码凭据，切换团队过滤列表', async () => {
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
    pretendToBeVisual: true,
  });
  const { window } = dom;
  globalThis.window = window as unknown as Window & typeof globalThis;
  globalThis.document = window.document as unknown as Document;
  globalThis.HTMLElement = window.HTMLElement as unknown as typeof HTMLElement;
  globalThis.Event = window.Event as unknown as typeof Event;
  globalThis.Node = window.Node as unknown as typeof Node;
  globalThis.IS_REACT_ACT_ENVIRONMENT = false;

  const { createRoot } = await import('react-dom/client');
  const { AgentSharing } = await import('../src/features/agents/AgentSharing.ts');

  const all = [
    { id: 'a1', name: 'Team Agent', adapterType: 'custom', teamId: 'team-a', envKeys: ['API_KEY'], env: { API_KEY: '***' } },
    { id: 'a2', name: 'Team B Agent', adapterType: 'custom', teamId: 'team-b', envKeys: [], env: {} },
    { id: 'a3', name: 'Personal Agent', adapterType: 'custom', teamId: null, envKeys: ['TOKEN'], env: { TOKEN: '***' } },
  ];
  const calls: Array<string | null> = [];
  const api = {
    list: async (teamId: string | null) =>
      teamId ? all.filter((agent) => agent.teamId === teamId || !agent.teamId) : all.filter((agent) => !agent.teamId),
    share: async (agentId: string, teamId: string | null) => {
      calls.push(teamId);
      return all.find((agent) => agent.id === agentId)!;
    },
  };
  const teams = [
    { id: 'team-a', name: 'Team A', key: 'TA' },
    { id: 'team-b', name: 'Team B', key: 'TB' },
  ];

  const container = window.document.querySelector<HTMLElement>('#root')!;
  const root = createRoot(container);
  root.render(createElement(AgentSharing, { api, teams, currentTeamId: 'team-a' }));
  await new Promise((resolve) => setTimeout(resolve, 100));

  const text = container.textContent ?? '';
  assert.match(text, /Team Agent · Team A/);
  assert.match(text, /Personal Agent · 个人/);
  assert.doesNotMatch(text, /Team B Agent/, '别的团队 Agent 不可见');
  assert.match(text, /API_KEY（值隐藏）/, '凭据只显示 key');
  assert.doesNotMatch(text, /super-secret/, '不应出现凭据值');

  // 收回个人
  const button = [...container.querySelectorAll('button')].find((b) => b.textContent === '收回个人')!;
  button.dispatchEvent(new window.MouseEvent('click', { bubbles: true }));
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.deepEqual(calls, [null]);

  // 切到 Team B：Team Agent 不可见，Team B Agent 可见
  const select = container.querySelector<HTMLSelectElement>('select[aria-label="按团队筛选 Agent"]')!;
  Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value')!.set!.call(select, 'team-b');
  select.dispatchEvent(new window.Event('change', { bubbles: true }));
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.doesNotMatch(container.textContent ?? '', /Team Agent · Team A/);
  assert.match(container.textContent ?? '', /Team B Agent/);

  root.unmount();
  dom.window.close();
});
