import { createElement, useState } from 'react';
import { notifyTeamChanged, readCurrentTeam, writeCurrentTeam } from "./team-context.js";
/**
 * 顶部团队切换（TAN-9891）。
 *
 * - 选中团队写入 localStorage 并广播 `daex:team-changed`；
 * - 「个人」选项表示不按团队过滤；
 * - issue/agent/知识库列表监听该事件后按 `filterByTeam` 过滤。
 */
export function TeamSwitcher({ teams, storage, onChange }) {
    const [current, setCurrent] = useState(() => readCurrentTeam(storage ?? null));
    const select = (value) => {
        const next = value || null;
        setCurrent(next);
        writeCurrentTeam(storage ?? null, next);
        notifyTeamChanged(typeof window === 'undefined' ? null : window, next);
        onChange?.(next);
    };
    return createElement('label', { className: 'team-switcher', 'data-testid': 'team-switcher' }, createElement('span', { className: 'team-switcher__label' }, '团队'), createElement('select', {
        'aria-label': '切换团队',
        value: current ?? '',
        onChange: (event) => select(event.target.value),
    }, createElement('option', { value: '' }, '全部（个人视图）'), ...teams.map((team) => createElement('option', { key: team.id, value: team.id }, `${team.name}（${team.key}）`))));
}
//# sourceMappingURL=TeamSwitcher.js.map