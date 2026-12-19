import { createElement, useEffect, useRef, useState, type ReactElement } from 'react';
import type { HierarchyDomain, TeamHierarchy } from './api.ts';

export interface TeamHierarchyApi {
  getHierarchy(teamId: string): Promise<TeamHierarchy>;
  setParent(teamId: string, input: { parentTeamId: string | null }): Promise<TeamHierarchy>;
  setInheritance(
    teamId: string,
    input: { inheritStates?: boolean; inheritCycles?: boolean; inheritLabels?: boolean },
  ): Promise<TeamHierarchy>;
}

export interface TeamHierarchyPanelProps {
  teamId: string;
  api: TeamHierarchyApi;
  /** owner/admin 才能改；viewer/member 只读。真正的门禁在服务端。 */
  canEdit: boolean;
  onChanged?: () => void;
  /** 把加载到的层级回传给上层（用于把继承来的领域置为只读，不重复请求）。 */
  onHierarchy?: (hierarchy: TeamHierarchy | null) => void;
}

const DOMAIN_LABELS: Array<{ domain: HierarchyDomain; label: string; hint: string; flag: 'inheritStates' | 'inheritCycles' | 'inheritLabels' }> = [
  { domain: 'states', label: '工作流状态', hint: '状态列表、类别与默认状态跟随父团队', flag: 'inheritStates' },
  { domain: 'cycles', label: '周期排期', hint: '时区与周期长度跟随父团队，周期本身仍属于本团队', flag: 'inheritCycles' },
  { domain: 'labels', label: '标签', hint: '父团队的标签在 effective 视图中可见，且不能在子团队新增', flag: 'inheritLabels' },
];

const REASON_LABELS: Record<string, string> = {
  own: '使用本团队配置',
  parent: '继承自父团队',
  'no-parent': '未挂父团队，已回到本团队配置',
  'missing-parent': '父团队已不存在，已回到本团队配置',
  cycle: '层级数据异常（成环），已回到本团队配置',
};

const CANDIDATE_REASONS: Record<string, string> = {
  self: '不能挂到自己',
  descendant: '是当前团队的下级，反向挂靠会成环',
  'no-access': '你不是该团队成员',
};

function message(cause: unknown, fallback: string): string {
  return cause instanceof Error ? cause.message : fallback;
}

/**
 * 团队层级与设置继承面板（TAN-11005）。
 *
 * 只调用真实层级 API：父团队、继承开关、每个领域的配置来源都来自
 * `/api/teams/:id/hierarchy`；没有后端能力的字段（如跨团队合并状态）不在这里伪造。
 */
export function TeamHierarchyPanel({ teamId, api, canEdit, onChanged, onHierarchy }: TeamHierarchyPanelProps): ReactElement {
  const [hierarchy, setHierarchy] = useState<TeamHierarchy | null>(null);
  const [parentChoice, setParentChoice] = useState<string>('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // 回调放进 ref：父组件用内联函数也不会触发重复请求。
  const notify = useRef(onHierarchy);
  useEffect(() => {
    notify.current = onHierarchy;
  });

  const apply = (next: TeamHierarchy): void => {
    setHierarchy(next);
    setParentChoice(next.parent?.id ?? '');
    notify.current?.(next);
  };

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    setNotice(null);
    notify.current?.(null);
    // 兼容旧客户端：没有层级 API 时明确标注暂不支持，不让设置页整页崩溃。
    if (typeof api.getHierarchy !== 'function') {
      setError('当前客户端暂不支持团队层级 API');
      setLoading(false);
      return;
    }
    void api
      .getHierarchy(teamId)
      .then((next) => {
        if (!cancelled) apply(next);
      })
      .catch((cause: unknown) => {
        if (!cancelled) setError(message(cause, '加载团队层级失败'));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [teamId, api]);

  const run = async (action: () => Promise<TeamHierarchy>, done: string): Promise<void> => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      apply(await action());
      setNotice(done);
      onChanged?.();
    } catch (cause) {
      setError(message(cause, '操作失败'));
    } finally {
      setBusy(false);
    }
  };

  const saveParent = (): void => {
    const next = parentChoice || null;
    void run(
      () => api.setParent(teamId, { parentTeamId: next }),
      next ? '已更新父团队' : '已将团队升为根团队',
    );
  };

  const toggle = (flag: 'inheritStates' | 'inheritCycles' | 'inheritLabels', value: boolean): void => {
    void run(() => api.setInheritance(teamId, { [flag]: value }), value ? '已开启继承' : '已关闭继承（改为独立配置）');
  };

  if (loading) return createElement('p', { 'data-testid': 'team-hierarchy-loading' }, '加载团队层级…');

  const team = hierarchy?.team;
  const parent = hierarchy?.parent ?? null;
  const hasParent = Boolean(parent);
  const candidates = hierarchy?.candidates ?? [];
  const ancestors = hierarchy?.ancestors ?? [];

  return createElement(
    'section',
    { className: 'team-hierarchy', 'data-testid': 'team-hierarchy' },
    createElement('h2', null, '团队层级与继承'),
    error ? createElement('p', { role: 'alert', className: 'teams-error', 'data-testid': 'hierarchy-error' }, error) : null,
    notice ? createElement('p', { className: 'teams-notice', 'data-testid': 'hierarchy-notice' }, notice) : null,

    createElement(
      'p',
      { className: 'team-hierarchy__breadcrumb', 'data-testid': 'hierarchy-path' },
      ancestors.length
        ? `${ancestors.map((item) => item.name).join(' › ')} › ${team?.name ?? ''}`
        : `${team?.name ?? ''}（根团队）`,
    ),

    createElement(
      'div',
      { className: 'team-hierarchy__parent' },
      createElement('label', { className: 'team-hierarchy__field' }, '父团队'),
      createElement(
        'select',
        {
          'aria-label': '父团队',
          'data-testid': 'hierarchy-parent-select',
          value: parentChoice,
          disabled: !canEdit || busy,
          onChange: (event: { target: { value: string } }) => setParentChoice(event.target.value),
        },
        createElement('option', { value: '' }, '无（根团队）'),
        ...candidates.map((item) =>
          createElement(
            'option',
            { key: item.id, value: item.id, disabled: !item.eligible },
            item.eligible ? `${item.name}（${item.key}）` : `${item.name}（${item.key}）· 不可选：${CANDIDATE_REASONS[item.reason] ?? item.reason}`,
          ),
        ),
      ),
      canEdit
        ? createElement(
            'button',
            { type: 'button', disabled: busy, onClick: saveParent, 'data-testid': 'hierarchy-parent-save' },
            busy ? '保存中…' : '保存',
          )
        : null,
      canEdit && hasParent
        ? createElement(
            'button',
            {
              type: 'button',
              disabled: busy,
              'data-testid': 'hierarchy-parent-clear',
              onClick: () => void run(() => api.setParent(teamId, { parentTeamId: null }), '已移除父团队'),
            },
            '移除父团队',
          )
        : null,
    ),
    createElement(
      'p',
      { className: 'team-hierarchy__hint' },
      hasParent
        ? `当前父团队：${parent?.name}。挂靠后子团队仍保有自己的成员与权限，继承只影响设置读取。`
        : '未设置父团队。设置父团队后可选择继承状态、周期排期或标签。',
    ),

    createElement(
      'ul',
      { className: 'team-hierarchy__domains', 'data-testid': 'hierarchy-domains' },
      ...DOMAIN_LABELS.map(({ domain, label, hint, flag }) => {
        const checked = Boolean(hierarchy?.settings?.[flag]);
        const source = hierarchy?.sources?.[domain];
        const sourceText = source
          ? source.inherited
            ? `继承自「${source.from?.name ?? source.sourceTeamId}」`
            : REASON_LABELS[source.reason] ?? REASON_LABELS['own']
          : REASON_LABELS['own'];
        return createElement(
          'li',
          { key: domain, className: 'team-hierarchy__domain', 'data-domain': domain },
          createElement(
            'label',
            { className: 'team-hierarchy__toggle' },
            createElement('input', {
              type: 'checkbox',
              checked,
              disabled: !canEdit || busy || !hasParent,
              'data-testid': `hierarchy-inherit-${domain}`,
              onChange: (event: { target: { checked: boolean } }) => toggle(flag, event.target.checked),
            }),
            label,
          ),
          createElement('span', { className: 'team-hierarchy__source', 'data-testid': `hierarchy-source-${domain}` }, sourceText),
          createElement('span', { className: 'team-hierarchy__hint' }, hint),
        );
      }),
    ),

    createElement('h3', null, `子团队（${hierarchy?.children.length ?? 0}）`),
    hierarchy && hierarchy.children.length > 0
      ? createElement(
          'ul',
          { 'data-testid': 'hierarchy-children' },
          ...hierarchy.children.map((child) =>
            createElement(
              'li',
              { key: child.id, 'data-team-id': child.id },
              `${child.name}（${child.key}）`,
              createElement(
                'span',
                { className: 'team-hierarchy__source' },
                [
                  child.inheritStates ? '状态继承' : null,
                  child.inheritCycles ? '周期继承' : null,
                  child.inheritLabels ? '标签继承' : null,
                ]
                  .filter(Boolean)
                  .join(' · ') || '独立配置',
              ),
            ),
          ),
        )
      : createElement('p', { className: 'team-hierarchy__hint', 'data-testid': 'hierarchy-no-children' }, '暂无子团队'),
  );
}
