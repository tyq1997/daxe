import { createElement, useEffect, useState, type ReactElement } from 'react';
import {
  allWorkflowStates,
  createWorkflowState,
  deleteWorkflowState,
  updateWorkflowState,
  type WorkflowStateCreateInput,
} from '../workflow-states/api.ts';
import type { WorkflowState, WorkflowStateCategory } from '../workflow-states/types.ts';

export interface TeamWorkflowApi {
  list(teamId: string): Promise<WorkflowState[]>;
  create(teamId: string, input: WorkflowStateCreateInput): Promise<WorkflowState>;
  update(id: string, patch: Partial<WorkflowState>): Promise<WorkflowState>;
  remove(id: string): Promise<void>;
}

export interface TeamWorkflowSettingsProps {
  teamId: string;
  canEdit: boolean;
  onChange?: () => void;
  /** TAN-11005：状态继承自父团队时的只读说明（非空即只读）。 */
  lockedReason?: string | null;
  /** 测试/自定义接入可注入 API；缺省走 workflow-states 模块客户端。 */
  api?: TeamWorkflowApi;
}

const defaultApi: TeamWorkflowApi = {
  list: allWorkflowStates,
  create: createWorkflowState,
  update: updateWorkflowState,
  remove: deleteWorkflowState,
};

const CATEGORIES: Array<{ value: WorkflowStateCategory; label: string }> = [
  { value: 'backlog', label: '待规划' },
  { value: 'unstarted', label: '未开始' },
  { value: 'started', label: '进行中' },
  { value: 'completed', label: '已完成' },
  { value: 'canceled', label: '已取消' },
];

const STATE_KEY_ZH: Record<string, string> = {
  backlog: '待规划',
  todo: '待办',
  in_progress: '进行中',
  in_review: '待评审',
  done: '已完成',
  canceled: '已取消',
};

const STATE_NAME_ZH: Record<string, string> = {
  Backlog: '待规划',
  Todo: '待办',
  'In Progress': '进行中',
  'In Review': '待评审',
  Done: '已完成',
  Canceled: '已取消',
};

function stateKeyLabel(stateKey: string): string {
  return STATE_KEY_ZH[stateKey] ?? stateKey;
}

function stateNameLabel(stateName: string): string {
  return STATE_NAME_ZH[stateName] ?? stateName;
}

type Draft = Partial<Pick<WorkflowState, 'name' | 'category' | 'position' | 'color' | 'isDefault' | 'isActive' | 'replacesKey'>>;

function errorMessage(cause: unknown, fallback: string): string {
  if (cause instanceof Error) return cause.message;
  return fallback;
}

/** 团队管理员工作流设置：查看/新增/改名/改类别/排序/设默认/停用替换/删除。 */
export function TeamWorkflowSettings({ teamId, canEdit: canEditProp, onChange, lockedReason, api = defaultApi }: TeamWorkflowSettingsProps): ReactElement {
  // 继承来的状态属于父团队：即使本地角色够也不能在这里改。
  const canEdit = canEditProp && !lockedReason;
  const [states, setStates] = useState<WorkflowState[]>([]);
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [key, setKey] = useState('');
  const [name, setName] = useState('');
  const [category, setCategory] = useState<WorkflowStateCategory>('unstarted');
  const [position, setPosition] = useState(6);
  const [color, setColor] = useState('#6B6B72');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  const reload = async (): Promise<void> => {
    const items = await api.list(teamId);
    setStates(items);
    setDrafts({});
  };

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    void api.list(teamId)
      .then((items) => {
        if (cancelled) return;
        setStates(items);
        setDrafts({});
      })
      .catch((cause: unknown) => {
        if (!cancelled) setError(errorMessage(cause, '加载工作流状态失败'));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [teamId]);

  const patchDraft = (id: string, patch: Draft): void => {
    setDrafts((current) => ({ ...current, [id]: { ...current[id], ...patch } }));
  };

  const save = async (state: WorkflowState): Promise<void> => {
    const draft = drafts[state.id] ?? {};
    if (!Object.keys(draft).length) return;
    setError(null);
    setNotice(null);
    try {
      const patch: Draft = { ...draft };
      if (patch.isActive === false) {
        const replacement = patch.replacesKey ?? state.replacesKey ?? states.find((item) => item.isActive && item.id !== state.id)?.key;
        if (!replacement) throw new Error('停用前请先指定一个仍在用的替代状态');
        patch.replacesKey = replacement;
      }
      const updated = await api.update(state.id, patch);
      if (updated.transitions?.length) {
        setNotice(`已停用「${state.name}」，迁移 ${updated.transitions.length} 条事项到「${updated.replacesKey ?? patch.replacesKey ?? ''}」`);
      } else {
        setNotice(`已保存「${updated.name}」`);
      }
      await reload();
      onChange?.();
    } catch (cause) {
      setError(errorMessage(cause, '保存状态失败'));
    }
  };

  const remove = async (state: WorkflowState): Promise<void> => {
    setError(null);
    setNotice(null);
    try {
      await api.remove(state.id);
      setNotice(`已删除「${state.name}」`);
      await reload();
      onChange?.();
    } catch (cause) {
      setError(errorMessage(cause, '删除状态失败'));
    }
  };

  const create = async (): Promise<void> => {
    if (!key.trim() || !name.trim()) {
      setError('请填写状态标识与名称');
      return;
    }
    setError(null);
    setNotice(null);
    try {
      const created = await api.create(teamId, {
        key: key.trim(),
        name: name.trim(),
        category,
        position,
        color,
      });
      setNotice(`已新增状态「${created.name}」`);
      setKey('');
      setName('');
      setPosition((current) => current + 1);
      await reload();
      onChange?.();
    } catch (cause) {
      setError(errorMessage(cause, '新增状态失败'));
    }
  };

  const activeKeys = states.filter((state) => state.isActive).map((state) => state.key);

  return createElement(
    'section',
    { className: 'team-workflow-settings', 'data-testid': 'settings-workflow' },
    createElement('h2', null, `工作流状态（${states.length}）`),
    lockedReason
      ? createElement('p', { className: 'teams-notice', 'data-testid': 'workflow-inherited-notice' }, lockedReason)
      : null,
    error ? createElement('p', { role: 'alert', className: 'teams-error' }, error) : null,
    notice ? createElement('p', { className: 'teams-notice' }, notice) : null,
    loading ? createElement('p', null, '加载中…') : null,
    createElement(
      'ul',
      { 'data-testid': 'workflow-state-list' },
      ...states.map((state) => {
        const draft = drafts[state.id] ?? {};
        const current: WorkflowState = { ...state, ...draft };
        const isActive = current.isActive;
        return createElement(
          'li',
          { key: state.id, className: 'member-row', 'data-testid': 'workflow-state-row', 'data-key': state.key },
          createElement('code', { className: 'workflow-state-key', title: state.key }, stateKeyLabel(state.key)),
          canEdit
            ? createElement('input', {
                'aria-label': `状态名称 ${state.key}`,
                value: draft.name !== undefined ? draft.name : stateNameLabel(current.name),
                onChange: (event: { target: { value: string } }) => patchDraft(state.id, { name: event.target.value }),
              })
            : createElement('span', { className: 'member-name' }, stateNameLabel(current.name)),
          createElement(
            'select',
            {
              'aria-label': `状态类别 ${state.key}`,
              value: current.category,
              disabled: !canEdit,
              onChange: (event: { target: { value: string } }) =>
                patchDraft(state.id, { category: event.target.value as WorkflowStateCategory }),
            },
            ...CATEGORIES.map((item) =>
              createElement('option', { key: item.value, value: item.value }, item.label),
            ),
          ),
          canEdit
            ? createElement('input', {
                type: 'number',
                min: 0,
                max: 10000,
                'aria-label': `状态顺序 ${state.key}`,
                value: current.position,
                onChange: (event: { target: { value: string } }) =>
                  patchDraft(state.id, { position: Number(event.target.value) }),
              })
            : createElement('span', null, `${current.position}`),
          createElement('span', { className: 'role-badge' }, current.isDefault ? '默认' : ''),
          createElement('span', { className: 'role-badge' }, isActive ? '启用' : '停用'),
          canEdit && isActive
            ? createElement(
                'select',
                {
                  'aria-label': `停用替代状态 ${state.key}`,
                  value: current.replacesKey ?? '',
                  onChange: (event: { target: { value: string } }) =>
                    patchDraft(state.id, { replacesKey: event.target.value || null }),
                },
                createElement('option', { value: '' }, '停用前选择替代状态…'),
                ...activeKeys
                  .filter((item) => item !== state.key)
                  .map((item) => createElement('option', { key: item, value: item }, stateKeyLabel(item))),
              )
            : null,
          canEdit
            ? createElement(
                'label',
                null,
                createElement('input', {
                  type: 'checkbox',
                  'aria-label': `启用状态 ${state.key}`,
                  checked: isActive,
                  onChange: (event: { target: { checked: boolean } }) =>
                    patchDraft(state.id, { isActive: event.target.checked }),
                }),
                '启用',
              )
            : null,
          canEdit
            ? createElement(
                'label',
                null,
                createElement('input', {
                  type: 'radio',
                  name: `default-state-${teamId}`,
                  'aria-label': `设为默认 ${state.key}`,
                  checked: current.isDefault,
                  onChange: () => patchDraft(state.id, { isDefault: true }),
                }),
                '默认',
              )
            : null,
          canEdit && Object.keys(draft).length > 0
            ? createElement('button', { type: 'button', onClick: () => void save(state) }, '保存')
            : null,
          canEdit
            ? createElement('button', { type: 'button', onClick: () => void remove(state) }, '删除')
            : null,
        );
      }),
    ),
    canEdit
      ? createElement(
          'form',
          {
            className: 'team-settings__workflow-form',
            'data-testid': 'workflow-new',
            onSubmit: (event: { preventDefault(): void }) => {
              event.preventDefault();
              void create();
            },
          },
          createElement('input', {
            'aria-label': '新状态标识',
            placeholder: '分流（triage）',
            value: key,
            onChange: (event: { target: { value: string } }) => setKey(event.target.value),
          }),
          createElement('input', {
            'aria-label': '新状态名称',
            placeholder: '分流',
            value: name,
            onChange: (event: { target: { value: string } }) => setName(event.target.value),
          }),
          createElement(
            'select',
            {
              'aria-label': '新状态类别',
              value: category,
              onChange: (event: { target: { value: string } }) =>
                setCategory(event.target.value as WorkflowStateCategory),
            },
            ...CATEGORIES.map((item) => createElement('option', { key: item.value, value: item.value }, item.label)),
          ),
          createElement('input', {
            type: 'number',
            min: 0,
            max: 10000,
            'aria-label': '新状态顺序',
            value: position,
            onChange: (event: { target: { value: string } }) => setPosition(Number(event.target.value)),
          }),
          createElement('input', {
            type: 'color',
            'aria-label': '新状态颜色',
            value: color,
            onChange: (event: { target: { value: string } }) => setColor(event.target.value),
          }),
          createElement('button', { type: 'submit' }, '新增状态'),
        )
      : null,
  );
}
