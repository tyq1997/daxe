import { createElement, useEffect, useRef, useState, type ReactElement } from 'react';
import { canManage, type AuditEntry, type InviteView, type MemberView, type TeamHierarchy, type TeamRole, type TeamsApi, type TeamSummary } from './api.ts';
import { readCurrentTeam, writeCurrentTeam } from './team-context.ts';
import { TeamWorkflowSettings } from './TeamWorkflowSettings.ts';
import { IssueTemplateSettings } from '../issue-templates/IssueTemplateSettings.ts';
import { TeamHierarchyPanel } from './TeamHierarchyPanel.ts';
import { clearWorkflowStatesCache } from '../workflow-states/api.ts';

export interface TeamSettingsProps {
  api: TeamsApi;
  teams: TeamSummary[];
  storage?: { getItem(key: string): string | null; setItem(key: string, value: string): void } | null;
  focusInvite?: boolean;
  onChanged?: () => void;
}

/**
 * 团队设置（TAN-9891）：成员 / 邀请 / 角色 / 活动。
 *
 * 数据全部走服务端；角色修改与邀请成功后重新拉取，刷新页面仍生效。
 */
export function TeamSettings({ api, teams, storage, focusInvite, onChanged }: TeamSettingsProps): ReactElement {
  const [teamId, setTeamId] = useState<string | undefined>(() => {
    const selected = readCurrentTeam(storage ?? null);
    return teams.find(({ id }) => id === selected)?.id ?? teams[0]?.id;
  });
  const inviteEmail = useRef<HTMLInputElement>(null);
  const [members, setMembers] = useState<MemberView[]>([]);
  const [invites, setInvites] = useState<InviteView[]>([]);
  const [audit, setAudit] = useState<AuditEntry[]>([]);
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<TeamRole>('member');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [triageEnabled, setTriageEnabled] = useState<boolean>(false);
  // TAN-11005：层级数据由子面板加载后回传，用于把继承来的领域置为只读（不重复请求）。
  const [hierarchy, setHierarchy] = useState<TeamHierarchy | null>(null);

  const active = teams.find((team) => team.id === teamId);
  const myRole = active?.role;

  useEffect(() => {
    if (focusInvite) inviteEmail.current?.focus();
  }, [focusInvite]);

  // TAN-11021：切换团队时同步该团队的分诊开关。
  useEffect(() => {
    setTriageEnabled(Boolean(active?.triageEnabled));
  }, [teamId, active?.triageEnabled]);

  const toggleTriage = async (): Promise<void> => {
    if (!teamId) return;
    setError(null);
    const next = !triageEnabled;
    setTriageEnabled(next);
    try {
      await api.updateSettings(teamId, { triageEnabled: next });
      setNotice(next ? '已启用团队分诊' : '已关闭团队分诊');
      onChanged?.();
    } catch (cause) {
      setTriageEnabled(!next);
      setError(cause instanceof Error ? cause.message : '更新分诊设置失败');
    }
  };

  const reload = async (id: string): Promise<void> => {
    const [nextMembers, nextInvites, nextAudit] = await Promise.all([
      api.listMembers(id),
      api.listInvites(id),
      api.listAudit(id),
    ]);
    setMembers(nextMembers);
    setInvites(nextInvites);
    setAudit(nextAudit);
  };

  useEffect(() => {
    if (!teamId) return;
    let cancelled = false;
    void (async () => {
      try {
        await reload(teamId);
      } catch (cause) {
        if (!cancelled) setError(cause instanceof Error ? cause.message : '加载失败');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [teamId]);

  const invite = async (): Promise<void> => {
    if (!teamId || !email.trim()) return;
    setError(null);
    try {
      const created = await api.invite(teamId, email.trim(), role);
      setNotice(`已邀请 ${created.email}（${created.role}）`);
      setEmail('');
      await reload(teamId);
      onChanged?.();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '邀请失败');
    }
  };

  const changeRole = async (userId: string, next: TeamRole): Promise<void> => {
    if (!teamId) return;
    setError(null);
    try {
      await api.updateMemberRole(teamId, userId, next);
      setNotice('角色已更新');
      await reload(teamId);
      onChanged?.();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '修改角色失败');
    }
  };

  const transfer = async (userId: string): Promise<void> => {
    if (!teamId) return;
    setError(null);
    try {
      await api.transferOwner(teamId, userId);
      setNotice('所有权已转移');
      await reload(teamId);
      onChanged?.();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '转移失败');
    }
  };

  return createElement(
    'section',
    { className: 'team-settings', 'data-testid': 'team-settings' },
    createElement(
      'header',
      { className: 'team-settings__header' },
      createElement('h1', null, '团队设置'),
      createElement(
        'select',
        {
          'aria-label': '选择团队',
          value: teamId ?? '',
          onChange: (event: { target: { value: string } }) => {
            setTeamId(event.target.value);
            writeCurrentTeam(storage ?? null, event.target.value);
          },
        },
        ...teams.map((team) =>
          createElement('option', { key: team.id, value: team.id }, `${team.name}（${team.key}）`),
        ),
      ),
    ),
    error ? createElement('p', { role: 'alert', className: 'teams-error' }, error) : null,
    notice ? createElement('p', { className: 'teams-notice' }, notice) : null,

    teamId
      ? createElement(TeamHierarchyPanel, {
          teamId,
          api,
          canEdit: canManage(myRole, 'settings.update'),
          onHierarchy: setHierarchy,
          onChanged: () => {
            clearWorkflowStatesCache(teamId);
          },
        })
      : null,

    teamId
      ? createElement(TeamWorkflowSettings, {
          teamId,
          // 状态继承自父团队时只读：父团队配置只能在父团队里改。
          canEdit: canManage(myRole, 'settings.update') && !hierarchy?.sources.states.inherited,
          lockedReason:
            hierarchy?.sources.states.inherited
              ? `工作流状态继承自「${hierarchy.sources.states.from?.name ?? ''}」，需在父团队修改或先关闭继承`
              : null,
          onChange: () => {
            clearWorkflowStatesCache(teamId);
          },
        })
      : null,

    // TAN-11012：事项模板与字段策略；工作区模板写入仅 owner。
    teamId
      ? createElement(IssueTemplateSettings, {
          teamId,
          canEdit: canManage(myRole, 'settings.update'),
          canEditWorkspace: myRole === 'owner',
        })
      : null,

    // TAN-11021：团队分诊开关（owner/admin 可改）。
    createElement(
      'section',
      { className: 'team-settings__section', 'data-testid': 'triage-settings' },
      createElement('h2', null, '分诊队列（Triage）'),
      createElement(
        'label',
        { className: 'team-settings__toggle' },
        createElement('input', {
          type: 'checkbox',
          checked: triageEnabled,
          disabled: !canManage(myRole, 'settings.update'),
          onChange: () => void toggleTriage(),
          'data-testid': 'triage-enabled',
        }),
        '启用团队分诊（开启后事项可进入待分诊队列，由 Team Lead 处理）',
      ),
      triageEnabled
        ? createElement(
            'a',
            { href: '#/team/triage', className: 'team-settings__link' },
            '打开分诊队列 →',
          )
        : null,
    ),

    createElement('h2', null, `成员（${members.length}）`),
    createElement(
      'ul',
      { 'data-testid': 'settings-members' },
      ...members.map((member) => {
        const displayName = member.name ?? member.email ?? member.userId;
        const roleLabel =
          member.role === 'owner' ? 'Owner' : member.role === 'admin' ? 'Lead' : member.role === 'member' ? 'Member' : 'Viewer';
        const badgeClass = member.role === 'admin' ? 'lead' : member.role;
        const initials = displayName
          .split(/[\s@._-]+/)
          .filter(Boolean)
          .slice(0, 2)
          .map((part) => part[0]?.toUpperCase() ?? '')
          .join('')
          .slice(0, 2) || '?';
        return createElement(
          'li',
          { key: member.userId, className: 'member-row', 'data-role': member.role },
          createElement('span', { className: 'member-avatar', 'aria-hidden': 'true' }, initials),
          createElement(
            'span',
            { className: 'member-main' },
            createElement('span', { className: 'member-name' }, displayName),
            member.email && member.name ? createElement('span', { className: 'member-email' }, member.email) : null,
          ),
          createElement('span', { className: `role-badge role-badge--${badgeClass}` }, roleLabel),
          canManage(myRole, 'member.role.update') && member.role !== 'owner'
            ? createElement(
                'select',
                {
                  'aria-label': `修改 ${member.userId} 的角色`,
                  value: member.role,
                  onChange: (event: { target: { value: string } }) =>
                    void changeRole(member.userId, event.target.value as TeamRole),
                },
                createElement('option', { value: 'admin' }, 'admin'),
                createElement('option', { value: 'member' }, 'member'),
                createElement('option', { value: 'viewer' }, 'viewer'),
              )
            : null,
          canManage(myRole, 'owner.transfer') && member.role !== 'owner'
            ? createElement(
                'button',
                { type: 'button', onClick: () => void transfer(member.userId) },
                '转移所有权',
              )
            : null,
        );
      }),
    ),

    canManage(myRole, 'member.invite')
      ? createElement(
          'form',
          {
            className: 'team-settings__invite',
            onSubmit: (event: { preventDefault(): void }) => {
              event.preventDefault();
              void invite();
            },
          },
          createElement('input', {
            ref: inviteEmail,
            type: 'email',
            name: 'invite-email',
            'aria-label': '邀请邮箱',
            placeholder: 'teammate@example.com',
            value: email,
            onChange: (event: { target: { value: string } }) => setEmail(event.target.value),
          }),
          createElement(
            'select',
            {
              name: 'invite-role',
              'aria-label': '邀请角色',
              value: role,
              onChange: (event: { target: { value: string } }) => setRole(event.target.value as TeamRole),
            },
            createElement('option', { value: 'member' }, 'member'),
            createElement('option', { value: 'admin' }, 'admin'),
            createElement('option', { value: 'viewer' }, 'viewer'),
          ),
          createElement('button', { type: 'submit' }, '发送邀请'),
        )
      : null,

    createElement('h2', null, `待接受邀请（${invites.filter((item) => !item.acceptedAt && !item.revokedAt).length}）`),
    createElement(
      'ul',
      { 'data-testid': 'settings-invites' },
      ...invites.map((item) =>
        createElement(
          'li',
          { key: item.id },
          `${item.email} · ${item.role} · ${item.acceptedAt ? '已接受' : item.revokedAt ? '已撤销' : '待接受'}`,
        ),
      ),
    ),

    createElement('h2', null, '活动'),
    createElement(
      'ul',
      { 'data-testid': 'settings-audit' },
      ...audit.slice(0, 20).map((item) => createElement('li', { key: item.id }, `${item.action} · ${item.actorId}`)),
    ),
  );
}
