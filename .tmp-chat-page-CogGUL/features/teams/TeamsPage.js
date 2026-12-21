import { createElement, useCallback, useEffect, useState } from 'react';
import { canManage, inviteTokenFromHash } from "./api.js";
/**
 * 团队页（TAN-9889 返工②）：团队列表 → 成员/邀请；`#/teams/invite?token=` 显示接受邀请。
 *
 * 所有写操作都由服务端鉴权（access token），这里只按角色隐藏按钮。
 */
export function TeamsPage({ api, hash }) {
    const [teams, setTeams] = useState([]);
    const [activeId, setActiveId] = useState(undefined);
    const [members, setMembers] = useState([]);
    const [error, setError] = useState(null);
    const [notice, setNotice] = useState(null);
    const [email, setEmail] = useState('');
    const [role, setRole] = useState('member');
    const [busy, setBusy] = useState(false);
    const initialToken = inviteTokenFromHash(hash ?? (typeof location === 'undefined' ? '' : location.hash));
    useEffect(() => {
        let cancelled = false;
        void (async () => {
            try {
                const list = await api.listTeams();
                if (cancelled)
                    return;
                setTeams(list);
                setActiveId((current) => current ?? list[0]?.id);
            }
            catch (cause) {
                if (!cancelled)
                    setError(cause instanceof Error ? cause.message : '加载团队失败');
            }
        })();
        return () => {
            cancelled = true;
        };
    }, [api]);
    useEffect(() => {
        if (!activeId)
            return;
        let cancelled = false;
        void (async () => {
            try {
                const list = await api.listMembers(activeId);
                if (!cancelled)
                    setMembers(list);
            }
            catch (cause) {
                if (!cancelled)
                    setError(cause instanceof Error ? cause.message : '加载成员失败');
            }
        })();
        return () => {
            cancelled = true;
        };
    }, [activeId, api]);
    const active = teams.find((team) => team.id === activeId);
    const myRole = active?.role;
    const submitInvite = useCallback(async () => {
        if (!activeId || !email.trim())
            return;
        setBusy(true);
        setError(null);
        try {
            const invite = await api.invite(activeId, email.trim(), role);
            setNotice(`已邀请 ${invite.email}（${invite.role}），有效期至 ${invite.expiresAt}`);
            setEmail('');
        }
        catch (cause) {
            setError(cause instanceof Error ? cause.message : '邀请失败');
        }
        finally {
            setBusy(false);
        }
    }, [activeId, api, email, role]);
    const acceptInvite = useCallback(async () => {
        if (!initialToken)
            return;
        setBusy(true);
        setError(null);
        try {
            const result = await api.accept(initialToken);
            setNotice(`已加入团队 ${result.teamId}（${result.role}）`);
            setTeams(await api.listTeams());
        }
        catch (cause) {
            setError(cause instanceof Error ? cause.message : '接受邀请失败');
        }
        finally {
            setBusy(false);
        }
    }, [api, initialToken]);
    const remove = useCallback(async (userId) => {
        if (!activeId)
            return;
        setBusy(true);
        setError(null);
        try {
            await api.removeMember(activeId, userId);
            setMembers(await api.listMembers(activeId));
            setNotice('已移除成员');
        }
        catch (cause) {
            setError(cause instanceof Error ? cause.message : '移除失败');
        }
        finally {
            setBusy(false);
        }
    }, [activeId, api]);
    return createElement('section', { className: 'teams-page', 'data-testid': 'teams-page' }, createElement('h1', null, '团队'), initialToken
        ? createElement('div', { className: 'teams-invite-banner', 'data-testid': 'invite-banner' }, '你收到一个团队邀请。', createElement('button', { type: 'button', disabled: busy, onClick: () => void acceptInvite() }, busy ? '处理中…' : '接受邀请'))
        : null, error ? createElement('p', { className: 'teams-error', role: 'alert' }, error) : null, notice ? createElement('p', { className: 'teams-notice' }, notice) : null, teams.length === 0
        ? createElement('p', null, '还没有加入任何团队')
        : createElement('ul', { className: 'teams-list', 'data-testid': 'team-list' }, ...teams.map((team) => createElement('li', { key: team.id, className: team.id === activeId ? 'is-active' : '' }, createElement('button', { type: 'button', onClick: () => setActiveId(team.id) }, `${team.name}（${team.key}）· ${team.role}`)))), active
        ? createElement('div', { className: 'teams-members' }, createElement('h2', null, `${active.name} 成员`), createElement('ul', { 'data-testid': 'member-list' }, ...members.map((member) => createElement('li', { key: member.userId }, `${member.name ?? member.email ?? member.userId} · ${member.role}`, canManage(myRole, 'member.remove') && member.role !== 'owner'
            ? createElement('button', { type: 'button', disabled: busy, onClick: () => void remove(member.userId) }, '移除')
            : null))), canManage(myRole, 'member.invite')
            ? createElement('form', {
                className: 'teams-invite-form',
                onSubmit: (event) => {
                    event.preventDefault();
                    void submitInvite();
                },
            }, createElement('input', {
                type: 'email',
                name: 'email',
                'aria-label': '邀请邮箱',
                placeholder: 'teammate@example.com',
                value: email,
                onChange: (event) => setEmail(event.target.value),
            }), createElement('select', {
                name: 'role',
                'aria-label': '邀请角色',
                value: role,
                onChange: (event) => setRole(event.target.value),
            }, createElement('option', { value: 'member' }, 'member'), createElement('option', { value: 'admin' }, 'admin'), createElement('option', { value: 'viewer' }, 'viewer')), createElement('button', { type: 'submit', disabled: busy }, busy ? '处理中…' : '邀请'))
            : null)
        : null);
}
//# sourceMappingURL=TeamsPage.js.map