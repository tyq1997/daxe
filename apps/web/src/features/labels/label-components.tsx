/**
 * 标签 UI（React）：issue 多选标签 popover + 标签管理面板（新建/删除/合并）。
 *
 * 只负责渲染与本地交互；持久化由调用方（IssueListView / controller）调 `/api/*`，
 * 失败时由调用方保持原状态并提示（不在这里假装成功）。
 */

import { useEffect, useRef, useState } from 'react';
import {
  filterLabels,
  groupLabelsForPicker,
  toLabelIds,
  toggleLabelForGroups,
  type LabelGroupRecord,
  type LabelRecord,
  type LabelSelectionState,
} from './types.ts';

export interface LabelPickerProps {
  labels: LabelRecord[];
  selectedIds: string[];
  onSave: (labelIds: string[]) => void;
  /** TAN-11011：按组展示；不传时退化为平铺。 */
  groups?: LabelGroupRecord[];
  /** 保存中禁用按钮，避免重复提交。 */
  saving?: boolean;
  /** 测试/多实例隔离：给搜索框与选项加稳定 testid。 */
  testIdPrefix?: string;
  /** 归档/停用组里的标签：保留文字与取消能力，但明确标注。 */
  archivedLabelIds?: readonly string[];
}

function sourceText(source?: LabelRecord['source']): string {
  if (source === 'inherited') return '继承';
  if (source === 'global') return '全局';
  if (source === 'team') return '团队';
  return '';
}

/** issue 多选标签 popover：按组展示 + 搜索 + 互斥组单选 + 保存（整组覆盖）。 */
export function LabelPicker({
  labels,
  selectedIds,
  onSave,
  groups = [],
  saving = false,
  testIdPrefix,
  archivedLabelIds = [],
}: LabelPickerProps): JSX.Element {
  const [selected, setSelected] = useState<string[]>(selectedIds);
  const [query, setQuery] = useState('');
  const rootRef = useRef<HTMLDivElement>(null);
  // 标签被删除后，已打开的 popover 不能保留过期选择项（TAN-10995）。
  useEffect(() => {
    setSelected((current) => current.filter((id) => labels.some((label) => label.id === id)));
  }, [labels]);
  const sections = groupLabelsForPicker(labels, groups);
  const visibleBySection = sections.map((section) => ({
    ...section,
    visible: filterLabels(section.labels, query),
  }));
  const hasVisible = visibleBySection.some((section) => section.visible.length > 0);
  const firstVisibleId = visibleBySection.find((section) => section.visible.length > 0)?.visible[0]?.id;

  const toggle = (labelId: string): void => {
    setSelected((current) => {
      const next: LabelSelectionState = { selected: current, query };
      return toggleLabelForGroups(next, labelId, labels).selected;
    });
  };

  const onSearchKeyDown = (event: React.KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === 'Enter' && firstVisibleId) {
      // 搜索框里直接回车即可勾选/取消第一个匹配项，不需要先 Tab 到复选框。
      event.preventDefault();
      toggle(firstVisibleId);
      return;
    }
    if (event.key === 'ArrowDown') {
      const firstBox = rootRef.current?.querySelector<HTMLInputElement>('input[type="checkbox"]');
      if (firstBox) {
        event.preventDefault();
        firstBox.focus();
      }
    }
  };

  return (
    <div className="label-popover" role="dialog" aria-label="选择标签" ref={rootRef}>
      <input
        type="search"
        className="label-popover__search"
        placeholder="搜索标签"
        aria-label="搜索标签"
        data-testid={testIdPrefix ? `${testIdPrefix}-search` : undefined}
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={onSearchKeyDown}
      />
      <div className="label-popover__sections">
        {!hasVisible && <p className="label-popover__empty">没有匹配的标签</p>}
        {visibleBySection.map(({ group, visible }) => {
          if (visible.length === 0) return null;
          return (
            <section
              className="label-popover__group"
              key={group?.id ?? 'ungrouped'}
              data-group-id={group?.id ?? ''}
            >
              <div className="label-popover__group-title">
                <span>{group?.name ?? '未分组'}</span>
                {group?.isExclusive && (
                  <span className="label-popover__rule" title="组内只能选择一个标签">
                    互斥
                  </span>
                )}
                {group && sourceText(group.source) && (
                  <span className="label-popover__source">{sourceText(group.source)}</span>
                )}
              </div>
              <ul className="label-popover__list">
                {visible.map((label) => (
                  <li key={label.id}>
                    <label className="label-popover__item">
                      <input
                        type="checkbox"
                        value={label.id}
                        checked={selected.includes(label.id)}
                        data-testid={testIdPrefix ? `${testIdPrefix}-option-${label.id}` : undefined}
                        onChange={() => toggle(label.id)}
                      />
                      <span className="label-popover__dot" style={{ background: label.color }} aria-hidden="true" />
                      <span className="label-popover__name" title={label.name}>{label.name}</span>
                      {archivedLabelIds.includes(label.id) && (
                        <span className="label-popover__archived" title="标签组已停用，历史关联仍可读">已归档</span>
                      )}
                      {sourceText(label.source) && (
                        <span className="label-popover__source">{sourceText(label.source)}</span>
                      )}
                    </label>
                  </li>
                ))}
              </ul>
            </section>
          );
        })}
      </div>
      <div className="label-popover__actions">
        <button
          type="button"
          className="label-popover__save"
          disabled={saving}
          onClick={() => onSave(toLabelIds({ selected, query }, labels))}
        >
          保存
        </button>
      </div>
    </div>
  );
}

export interface LabelManagerProps {
  labels: LabelRecord[];
  onCreate: (name: string, color: string) => void;
  onUpdate?: (id: string, name: string, color: string) => void;
  onDelete: (id: string) => void;
  onMerge: (sourceId: string, targetId: string) => void;
}

/** 标签管理：新建（名称+颜色）、编辑（名称/颜色）、删除（显示影响面）、合并（选择目标标签）。 */
export function LabelManager({
  labels,
  onCreate,
  onUpdate,
  onDelete,
  onMerge,
}: LabelManagerProps): JSX.Element {
  const [name, setName] = useState('');
  const [color, setColor] = useState('#5E6AD2');
  const [error, setError] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editName, setEditName] = useState('');
  const [editColor, setEditColor] = useState('#5E6AD2');

  const submit = (): void => {
    const trimmed = name.trim();
    if (!trimmed) {
      setError('标签名不能为空');
      return;
    }
    setError('');
    onCreate(trimmed, color);
    setName('');
  };

  const beginEdit = (label: LabelRecord): void => {
    setEditingId(label.id);
    setEditName(label.name);
    setEditColor(label.color);
    setError('');
  };

  const saveEdit = (): void => {
    const trimmed = editName.trim();
    if (!trimmed) {
      setError('标签名不能为空');
      return;
    }
    if (!editingId || !onUpdate) return;
    setError('');
    onUpdate(editingId, trimmed, editColor);
    setEditingId(null);
  };

  return (
    <section className="label-manager" aria-label="标签管理">
      <form
        className="label-manager__form"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <input
          type="text"
          aria-label="新标签名"
          placeholder="新标签名"
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        <input
          type="color"
          aria-label="标签颜色"
          value={color}
          onChange={(e) => setColor(e.target.value)}
        />
        <button type="submit">新建</button>
      </form>
      {error && (
        <p className="label-manager__error" role="alert">
          {error}
        </p>
      )}
      <ul className="label-manager__list">
        {labels.map((label) => (
          <li key={label.id} className="label-manager__item" data-label-id={label.id}>
            <span className="label-manager__dot" style={{ background: label.color }} />
            {editingId === label.id ? (
              <div className="label-manager__edit">
                <input
                  type="text"
                  aria-label={`编辑标签名 ${label.name}`}
                  value={editName}
                  onChange={(e) => setEditName(e.target.value)}
                />
                <input
                  type="color"
                  aria-label={`编辑标签颜色 ${label.name}`}
                  value={editColor}
                  onChange={(e) => setEditColor(e.target.value)}
                />
                <div className="label-manager__edit-actions">
                  <button type="button" className="label-manager__save" onClick={saveEdit}>
                    保存
                  </button>
                  <button type="button" className="label-manager__cancel" onClick={() => setEditingId(null)}>
                    取消
                  </button>
                </div>
              </div>
            ) : (
              <>
                <span className="label-manager__name">{label.name}</span>
                <span className="label-manager__count">{label.issueCount} issues</span>
                {onUpdate && (
                  <button
                    type="button"
                    className="label-manager__edit-toggle"
                    aria-label={`编辑标签 ${label.name}`}
                    onClick={() => beginEdit(label)}
                  >
                    编辑
                  </button>
                )}
                <select
                  className="label-manager__merge-target"
                  aria-label={`合并 ${label.name} 到`}
                  defaultValue=""
                >
                  <option value="" disabled>
                    合并到…
                  </option>
                  {labels
                    .filter((other) => other.id !== label.id)
                    .map((other) => (
                      <option key={other.id} value={other.id}>
                        {other.name}
                      </option>
                    ))}
                </select>
                <button
                  type="button"
                  className="label-manager__merge"
                  aria-label={`合并标签 ${label.name}`}
                  onClick={(event) => {
                    const select = event.currentTarget
                      .previousElementSibling as HTMLSelectElement | null;
                    const targetId = select?.value;
                    if (targetId) onMerge(label.id, targetId);
                  }}
                >
                  合并
                </button>
                <button
                  type="button"
                  className="label-manager__delete"
                  aria-label={`删除标签 ${label.name}`}
                  onClick={() => onDelete(label.id)}
                >
                  删除
                </button>
              </>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
}

export interface LabelGroupManagerProps {
  groups: LabelGroupRecord[];
  labels: LabelRecord[];
  onCreate: (name: string, isExclusive: boolean) => void;
  onUpdate: (
    id: string,
    patch: {
      version: number;
      name?: string;
      position?: number;
      isExclusive?: boolean;
      isActive?: boolean;
      replacesGroupId?: string | null;
    },
  ) => void;
  onMerge: (sourceId: string, targetId: string) => void;
  onRemove: (id: string) => void;
  onMoveLabel: (labelId: string, groupId: string | null) => void;
}

/**
 * TAN-11011：标签组管理。重命名、移动、互斥开关、停用迁移、合并、删除空组，
 * 以及把标签移动到其它组；所有写操作交给 controller，不在这里假装成功。
 */
export function LabelGroupManager({
  groups,
  labels,
  onCreate,
  onUpdate,
  onMerge,
  onRemove,
  onMoveLabel,
}: LabelGroupManagerProps): JSX.Element {
  const [name, setName] = useState('');
  const [exclusive, setExclusive] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingName, setEditingName] = useState('');

  const submit = (): void => {
    const trimmed = name.trim();
    if (!trimmed) return;
    onCreate(trimmed, exclusive);
    setName('');
    setExclusive(false);
  };

  return (
    <section className="label-group-manager" aria-label="标签组管理">
      <form
        className="label-group-manager__form"
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <input
          type="text"
          aria-label="新标签组名"
          placeholder="新标签组名"
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
        <label className="label-group-manager__check">
          <input
            type="checkbox"
            checked={exclusive}
            onChange={(event) => setExclusive(event.target.checked)}
          />
          组内互斥
        </label>
        <button type="submit">新建组</button>
      </form>

      <ul className="label-group-manager__list">
        {groups.map((group) => (
          <li key={group.id} className="label-group-manager__item" data-group-id={group.id}>
            {editingId === group.id ? (
              <span className="label-group-manager__edit">
                <input
                  type="text"
                  aria-label={`重命名标签组 ${group.name}`}
                  value={editingName}
                  onChange={(event) => setEditingName(event.target.value)}
                />
                <button
                  type="button"
                  onClick={() => {
                    const next = editingName.trim();
                    if (next && next !== group.name) onUpdate(group.id, { version: group.version, name: next });
                    setEditingId(null);
                  }}
                >
                  保存
                </button>
                <button type="button" onClick={() => setEditingId(null)}>
                  取消
                </button>
              </span>
            ) : (
              <span className="label-group-manager__name">
                {group.name}
                <span className="label-group-manager__meta">
                  {group.labelCount} 个标签 · {sourceText(group.source)}
                  {!group.isActive ? ' · 已停用' : ''}
                </span>
              </span>
            )}
            <button
              type="button"
              aria-label={`重命名标签组 ${group.name}`}
              onClick={() => {
                setEditingId(group.id);
                setEditingName(group.name);
              }}
            >
              重命名
            </button>
            <button
              type="button"
              aria-label={`上移标签组 ${group.name}`}
              disabled={group.position === 0}
              onClick={() => onUpdate(group.id, { version: group.version, position: Math.max(0, group.position - 1) })}
            >
              上移
            </button>
            <button
              type="button"
              aria-label={`下移标签组 ${group.name}`}
              onClick={() => onUpdate(group.id, { version: group.version, position: group.position + 1 })}
            >
              下移
            </button>
            <label className="label-group-manager__check">
              <input
                type="checkbox"
                checked={group.isExclusive}
                aria-label={`标签组 ${group.name} 互斥`}
                onChange={(event) =>
                  onUpdate(group.id, { version: group.version, isExclusive: event.target.checked })
                }
              />
              互斥
            </label>
            {group.isActive ? (
              <select
                className="label-group-manager__target"
                aria-label={`停用标签组 ${group.name} 到`}
                defaultValue=""
              >
                <option value="" disabled>
                  停用并迁移到…
                </option>
                {groups
                  .filter((other) => other.id !== group.id && other.isActive && other.teamId === group.teamId)
                  .map((other) => (
                    <option key={other.id} value={other.id}>
                      {other.name}
                    </option>
                  ))}
              </select>
            ) : null}
            {group.isActive && (
              <button
                type="button"
                className="label-group-manager__deactivate"
                onClick={(event) => {
                  const select = event.currentTarget.previousElementSibling as HTMLSelectElement | null;
                  const targetId = select?.value;
                  if (targetId) onUpdate(group.id, { version: group.version, isActive: false, replacesGroupId: targetId });
                }}
              >
                停用
              </button>
            )}
            <button
              type="button"
              onClick={() => onUpdate(group.id, { version: group.version, isActive: true })}
              disabled={group.isActive}
            >
              启用
            </button>
            <select
              className="label-group-manager__target"
              aria-label={`合并标签组 ${group.name} 到`}
              defaultValue=""
            >
              <option value="" disabled>
                合并到…
              </option>
              {groups
                .filter((other) => other.id !== group.id && other.teamId === group.teamId)
                .map((other) => (
                  <option key={other.id} value={other.id}>
                    {other.name}
                  </option>
                ))}
            </select>
            <button
              type="button"
              onClick={(event) => {
                const select = event.currentTarget.previousElementSibling as HTMLSelectElement | null;
                const targetId = select?.value;
                if (targetId) onMerge(group.id, targetId);
              }}
            >
              合并
            </button>
            <button type="button" onClick={() => onRemove(group.id)}>
              删除
            </button>
          </li>
        ))}
      </ul>

      {labels.length > 0 && (
        <ul className="label-group-manager__labels">
          {labels.map((label) => (
            <li key={label.id}>
              <span className="label-popover__dot" style={{ background: label.color }} />
              <span>{label.name}</span>
              <select
                aria-label={`将标签 ${label.name} 移动到组`}
                value={label.groupId ?? ''}
                onChange={(event) => onMoveLabel(label.id, event.target.value || null)}
              >
                <option value="">未分组</option>
                {groups
                  .filter((group) => group.isActive && group.teamId === label.teamId)
                  .map((group) => (
                    <option key={group.id} value={group.id}>
                      {group.name}
                    </option>
                  ))}
              </select>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
