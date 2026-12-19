import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  TouchSensor,
  closestCorners,
  useDroppable,
  useSensor,
  useSensors,
  DragOverlay,
  type DragEndEvent,
} from '@dnd-kit/core';
import {
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { toast } from '../../lib/api.ts';
import { PatrolIssueBadge, PatrolIssueContext, usePatrolIssueStatus } from '../automation/PatrolIssueStatus.tsx';
import { IssueQuickActions, type IssueQuickControls } from './IssueQuickActions.tsx';
import { PriorityBadge } from './priority.tsx';
import type { IssueRow, IssueState } from './types.ts';
import { mapApiIssue, type IssueApiRow } from './data.ts';
import { createSessionApiClient } from '../auth/session.ts';
import type { WorkflowState } from '../workflow-states/types.ts';
import { activeStates } from '../workflow-states/model.ts';
import type { LabelRecord } from '../labels/types.ts';
import {
  buildBoard,
  moveIssue,
  nextStateFor,
  resolveDrop,
  visibleBoardColumns,
  type BoardColumn,
  type Swimlane,
} from './dnd/model.ts';

export interface IssueBoardViewProps {
  issues: readonly IssueRow[];
  fillHeight?: boolean;
  /** 项目服务端回读后会重新挂载看板，恢复本次保存反馈与同一卡片的键盘焦点。 */
  initialReceipt?: { identifier: string; focusId?: string };
  /**
   * 持久化移动；抛错时组件回滚并 toast。
   * next 是本次移动后完整的看板顺序，调用方据此一次性持久化整列排序。
   */
  onMove: (
    issue: IssueRow,
    from: IssueState,
    to: IssueState,
    toIndex: number,
    next: readonly IssueRow[],
  ) => Promise<void>;
  onQuickCreate?: (title: string, state: IssueState) => Promise<void> | void;
  swimlane?: Swimlane;
  hidden?: readonly IssueState[];
  labels?: readonly Pick<LabelRecord, 'id' | 'name' | 'color'>[];
  names?: Readonly<Record<string, string>>;
  projectNames?: Readonly<Record<string, string>>;
  /** trigger 是实际获得焦点的卡片/按钮，关闭详情后据此归还焦点。 */
  onOpen?: (card: IssueRow, trigger?: Element | null) => void;
  onIssueSaved?: (issue: IssueRow, labels?: LabelRecord[]) => void;
  onToggleColumn?: (state: IssueState) => void;
  /** TAN-11004：团队配置的在用状态；列顺序、名称与键盘移动都据此计算。 */
  states?: readonly WorkflowState[] | null;
  /** 跨团队项目共享列，单张卡片只能移入所属团队启用的状态。 */
  statesByTeam?: ReadonlyMap<string, readonly WorkflowState[]>;
  onRetryWorkflows?: () => void;
}

export function IssueBoardView({
  issues,
  fillHeight = false,
  initialReceipt,
  onMove,
  onQuickCreate,
  swimlane = 'none',
  hidden = [],
  labels = [],
  names = {},
  projectNames = {},
  onOpen,
  onIssueSaved,
  onToggleColumn,
  states,
  statesByTeam,
  onRetryWorkflows,
}: IssueBoardViewProps): JSX.Element {
  const [local, setLocal] = useState<IssueRow[]>([...issues]);
  const patrol = usePatrolIssueStatus([...new Set(issues.flatMap(({ teamId }) => teamId ? [teamId] : []))].sort().join('\n'));
  const pinnedIds = useMemo(() => new Set([...patrol.values()]
    .filter((task) => task.active)
    .map((task) => task.issueId)), [patrol]);
  const [draft, setDraft] = useState<Record<string, string>>({});
  /** 按编号或标题过滤看板卡片。 */
  const [search, setSearch] = useState('');
  const [busy, setBusy] = useState(false);
  const [moveFeedback, setMoveFeedback] = useState(initialReceipt ? `${initialReceipt.identifier} 已保存` : '');
  const boardRoot = useRef<HTMLDivElement>(null);
  const keyboardCard = useRef<string | null>(initialReceipt?.focusId ?? null);
  // TAN-10993：拖拽反馈用本地状态，不与后端数据耦合；esc/失败都会清空。
  const [activeId, setActiveId] = useState<string | null>(null);
  const [overState, setOverState] = useState<IssueState | null>(null);
  const snapshot = useRef<IssueRow[]>([]);
  // 拖拽结束后的 pointerup 仍可能派发 click；这张卡不能被当成「打开详情」。
  const dragJustEnded = useRef(false);
  const endDrag = (): void => {
    dragJustEnded.current = true;
    // click 在同一轮事件循环里到达，下一轮再允许点击。
    setTimeout(() => { dragJustEnded.current = false; }, 0);
  };

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 150, tolerance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );

  useEffect(() => {
    setLocal([...issues]);
  }, [issues]);

  // 轮巡徽标独立刷新。只补读仍留在待办列的执行事项，使用服务端真实状态、负责人和版本。
  useEffect(() => {
    if (busy || activeId || !patrol.size) return;
    const stale = local.filter(issue => {
      const task = patrol.get(issue.id);
      if (!issue.teamId || task?.phase !== 'working' || task.capacityWait) return false;
      const category = (statesByTeam?.get(issue.teamId) ?? states)?.find(s => s.key === issue.state)?.category;
      return category ? category === 'unstarted' || category === 'backlog' : ['backlog', 'todo'].includes(issue.state);
    });
    if (!stale.length) return;
    const controller = new AbortController();
    const { signal } = controller;
    void Promise.all(stale.map(async issue => {
      try {
        const client = createSessionApiClient(issue.teamId!, { onError: () => {}, retries: 0 });
        const row = await client.get<IssueApiRow>('/api/issues/' + encodeURIComponent(issue.id), { signal });
        if (row.id !== issue.id || row.teamId !== issue.teamId || row.state === issue.state ||
          (row.version ?? 0) < (issue.version ?? 0)) return;
        return mapApiIssue(row);
      } catch { return; } // 下次轮巡状态刷新时重试。
    })).then(rows => {
      if (signal.aborted) return;
      const updates = new Map(rows.flatMap(row => row ? [[row.id, row] as const] : []));
      if (!updates.size) return;
      setLocal(current => current.map(issue => updates.get(issue.id) ?? issue));
      updates.forEach(row => onIssueSaved?.(row));
    });
    return () => controller.abort();
  }, [patrol, local, busy, activeId, states, statesByTeam, onIssueSaved]);

  /**
   * 按名称搜索：编号或标题命中即可（与 IssueListView 的 search 口径一致）。
   * 只过滤看板展示，不改 local 本身，避免影响拖拽排序与持久化。
   */
  const filtered = useMemo(() => {
    const keyword = search.trim().toLowerCase();
    if (!keyword) return local;
    return local.filter((issue) =>
      `${issue.identifier} ${issue.title}`.toLowerCase().includes(keyword));
  }, [local, search]);

  const lanes = useMemo(
    () => buildBoard(filtered, { swimlane, hidden, states, pinnedIds }),
    [filtered, swimlane, hidden, states, pinnedIds],
  );

  // 跨列会卸载原卡片；保留键盘用户的位置，也尊重用户在请求期间主动移到别处的焦点。
  useLayoutEffect(() => {
    const board = boardRoot.current;
    if (!board || !keyboardCard.current) return;
    const doc = board.ownerDocument;
    if (doc.activeElement === doc.body) {
      const card = Array.from(board.querySelectorAll<HTMLElement>('[data-issue-id]'))
        .find((node) => node.dataset['issueId'] === keyboardCard.current);
      card?.focus();
    }
    if (!busy) keyboardCard.current = null;
  }, [local, busy]);

  const applyMove = async (issue: IssueRow, to: IssueState, toIndex: number): Promise<void> => {
    if (busy) return;
    if (statesByTeam && !canMoveTo(issue, to)) {
      setMoveFeedback(statesByTeam.has(issue.teamId ?? '') ? '该事项所属团队未启用此状态' : '团队状态尚未加载，暂时无法移动');
      return;
    }
    const from = issue.state;
    const next = moveIssue(local, issue.id, to, toIndex);
    // 旧值可能重复/稀疏，不能用 sortOrder === toIndex 判断空操作；按每张卡的状态与位置比较。
    const unchanged = next.every((item, index) => {
      const previous = local[index];
      return (
        previous?.id === item.id &&
        previous.state === item.state &&
        previous.sortOrder === item.sortOrder
      );
    });
    if (unchanged) return;
    snapshot.current = local;
    setLocal(next);
    setBusy(true);
    setMoveFeedback('正在保存移动…');
    try {
      await onMove(issue, from, to, toIndex, next);
      const label = visibleBoardColumns(next, states).find((column) => column.state === to)?.label;
      setMoveFeedback(`${issue.identifier} 已保存${label ? ` · ${label}` : ''}`);
    } catch (error) {
      setLocal(snapshot.current);
      setMoveFeedback(`${issue.identifier} 移动失败，已恢复原位`);
      toast(error instanceof Error ? error.message : '移动失败，已回滚');
    } finally {
      setBusy(false);
    }
  };

  const onDragEnd = (event: DragEndEvent): void => {
    const activeId = String(event.active.id);
    const overId = event.over ? String(event.over.id) : '';
    if (!overId) return;
    const drop = resolveDrop(local, activeId, overId, pinnedIds);
    if (!drop) return;
    // 列内/跨列统一走 applyMove：乐观更新 → PATCH（state + sortOrder）→ 失败回滚。
    void applyMove(drop.issue, drop.toState, drop.index);
  };

  /** 落点可能是列容器（col:state）或目标卡片；统一换算成列状态用于高亮。 */
  const stateOfDropTarget = (targetId: string): IssueState | null => {
    if (targetId.startsWith('col:') || targetId.startsWith('tail:')) {
      return targetId.slice(targetId.indexOf(':') + 1) as IssueState;
    }
    return local.find((item) => item.id === targetId)?.state ?? null;
  };

  function canMoveTo(issue: IssueRow, state: IssueState): boolean {
    if (!statesByTeam) return true;
    const configured = statesByTeam.get(issue.teamId ?? '');
    return configured !== undefined && activeStates(configured).some((item) => item.key === state);
  }

  const onCardKeyDown = (event: React.KeyboardEvent, issue: IssueRow): void => {
    if (!(event.altKey || event.ctrlKey || event.metaKey)) return;
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const direction = event.key === 'ArrowRight' ? 1 : -1;
    let to = nextStateFor(issue.state, direction, states);
    while (to && (hidden.includes(to) || !canMoveTo(issue, to))) to = nextStateFor(to, direction, states);
    if (!to || busy) return;
    keyboardCard.current = issue.id;
    void applyMove(issue, to, 0);
  };

  const addCard = async (state: IssueState): Promise<void> => {
    const title = (draft[state] ?? '').trim();
    if (!title || !onQuickCreate) return;
    setDraft((previous) => ({ ...previous, [state]: '' }));
    try {
      await onQuickCreate(title, state);
    } catch (error) {
      toast(error instanceof Error ? error.message : '创建失败');
    }
  };

  return (
    <PatrolIssueContext.Provider value={patrol}>
    <div ref={boardRoot} className={`issue-board${fillHeight ? ' issue-board--fill' : ''}`} data-testid="issue-board">
      <div className="issue-board__toolbar">
        <span>看板</span>
        <input
          type="search"
          className="issue-board__search"
          value={search}
          placeholder="搜索事项…"
          aria-label="按名称或编号搜索事项"
          onChange={(event) => setSearch(event.target.value)}
        />
        {search.trim() && (
          <span className="issue-board__search-count" role="status">
            {filtered.length}/{local.length}
          </span>
        )}
        {onToggleColumn && visibleBoardColumns(local, states).map(({ state, label }) => (
          <label key={state} className="issue-board__toggle">
            <input
              type="checkbox"
              checked={!hidden.includes(state)}
              disabled={!onToggleColumn}
              onChange={() => onToggleColumn?.(state)}
            />
            {label}
          </label>
        ))}
        <span className="board-move-feedback" role="status">{moveFeedback}</span>
        {onRetryWorkflows && <button type="button" className="btn" onClick={onRetryWorkflows}>团队状态加载失败，重试</button>}
      </div>

      <DndContext
        sensors={sensors}
        collisionDetection={closestCorners}
        onDragStart={(event) => {
          dragJustEnded.current = true;
          setActiveId(String(event.active.id));
        }}
        onDragOver={(event) =>
          setOverState(event.over ? stateOfDropTarget(String(event.over.id)) : null)
        }
        onDragCancel={() => {
          endDrag();
          setActiveId(null);
          setOverState(null);
        }}
        onDragEnd={(event) => {
          endDrag();
          setActiveId(null);
          setOverState(null);
          onDragEnd(event);
        }}
      >
        {lanes.map((lane) => (
          <div key={lane.key} className="issue-board__lane" data-testid={`board-lane-${lane.key}`}>
            {lane.label && <h4 className="issue-board__lane-title">{lane.label}</h4>}
            <div className="issue-board__columns">
              {lane.columns.map((column) => (
                <BoardColumnView
                  key={column.state}
                  column={column}
                  busy={busy}
                  draft={draft[column.state] ?? ''}
                  onDraft={(value) => setDraft((previous) => ({ ...previous, [column.state]: value }))}
                  onAdd={() => void addCard(column.state)}
                  onCardKeyDown={onCardKeyDown}
                  labels={labels}
                  names={names}
                  projectNames={projectNames}
                  onOpen={onOpen}
                  onIssueSaved={onIssueSaved}
                  dragJustEnded={dragJustEnded}
                  onQuickCreate={Boolean(onQuickCreate)}
                  dropTarget={activeId !== null && overState === column.state}
                />
              ))}
            </div>
          </div>
        ))}
        <DragOverlay dropAnimation={null}>
          {activeId ? (
            <article className="issue-card issue-card--overlay" data-testid="board-drag-overlay">
              <span className="issue-card__id mono">
                {local.find((item) => item.id === activeId)?.identifier}
              </span>
              <strong className="issue-card__title">
                {local.find((item) => item.id === activeId)?.title}
              </strong>
            </article>
          ) : null}
        </DragOverlay>
      </DndContext>
    </div>
    </PatrolIssueContext.Provider>
  );
}

function BoardColumnView({
  column,
  busy,
  draft,
  onDraft,
  onAdd,
  onCardKeyDown,
  labels,
  names,
  projectNames,
  onOpen,
  onIssueSaved,
  dragJustEnded,
  onQuickCreate,
  dropTarget,
}: {
  column: BoardColumn;
  busy: boolean;
  draft: string;
  onDraft: (value: string) => void;
  onAdd: () => void;
  onCardKeyDown: (event: React.KeyboardEvent, issue: IssueRow) => void;
  labels: readonly Pick<LabelRecord, 'id' | 'name' | 'color'>[];
  names: Readonly<Record<string, string>>;
  projectNames: Readonly<Record<string, string>>;
  onOpen: ((card: IssueRow, trigger?: Element | null) => void) | undefined;
  onIssueSaved: IssueBoardViewProps["onIssueSaved"];
  dragJustEnded: React.MutableRefObject<boolean>;
  onQuickCreate: boolean;
  dropTarget: boolean;
}): JSX.Element {
  const { setNodeRef } = useDroppable({ id: `col:${column.state}` });
  const { setNodeRef: setTailRef } = useDroppable({ id: `tail:${column.state}` });
  return (
    <section
      ref={setNodeRef}
      className={`issue-board__column${dropTarget ? ' is-drop-target' : ''}`}
      data-testid={`board-column-${column.state}`}
      data-drop-target={dropTarget ? 'true' : undefined}
      aria-label={`${column.label} 列`}
    >
      <header>
        <strong>{column.label}</strong>
        <span className="issue-board__count">{column.cards.length}</span>
      </header>
      <SortableContext items={column.cards.map((card) => card.id)} strategy={verticalListSortingStrategy}>
        <div className="issue-board__cards">
          {column.cards.map((card) => (
            <BoardCardView key={card.id} card={card} labels={labels} columnState={column}
              assigneeName={card.assignee ? names[card.assignee.id] ?? card.assignee.name : undefined}
              projectName={card.projectId ? projectNames[card.projectId] : undefined}
              onOpen={onOpen}
              onIssueSaved={onIssueSaved}
              dragJustEnded={dragJustEnded}
              onKeyDown={(event) => onCardKeyDown(event, card)}
            />
          ))}
          {dropTarget && column.cards.length === 0 ? (
            <div className="issue-card__placeholder" data-testid="board-placeholder">
              放到这里
            </div>
          ) : null}
        </div>
      </SortableContext>
      {/* 显式列尾落点：把卡片拖到这里即追加到列末，避免 closestCorners 误判到最后一张卡之前。 */}
      <div
        ref={setTailRef}
        className={`issue-board__tail${dropTarget ? ' is-tail-target' : ''}`}
        data-testid={`board-tail-${column.state}`}
      >
        列尾放置
      </div>
      {onQuickCreate && (
        <div className="issue-board__add">
          <input
            value={draft}
            placeholder="＋ 新建"
            aria-label={`在 ${column.label} 新建事项`}
            onChange={(event) => onDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') onAdd();
            }}
          />
          <button type="button" disabled={busy} onClick={onAdd}>
            添加
          </button>
        </div>
      )}
    </section>
  );
}

function BoardCardView({
  card,
  labels,
  columnState,
  onKeyDown,
  onOpen,
  onIssueSaved,
  dragJustEnded,
  assigneeName,
  projectName,
}: {
  card: IssueRow;
  columnState: Pick<BoardColumn, 'label' | 'color'>;
  labels: readonly Pick<LabelRecord, 'id' | 'name' | 'color'>[];
  assigneeName: string | undefined;
  projectName: string | undefined;
  onOpen: ((card: IssueRow, trigger?: Element | null) => void) | undefined;
  onIssueSaved: IssueBoardViewProps["onIssueSaved"];
  dragJustEnded: React.MutableRefObject<boolean>;
  onKeyDown: (event: React.KeyboardEvent) => void;
}): JSX.Element {
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: card.id });
  const style = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.6 : 1,
  };
  const openFrom = (trigger: Element | null): void => {
    if (dragJustEnded.current) return;
    onOpen?.(card, trigger);
  };
  const renderCard = (controls?: IssueQuickControls): JSX.Element => (
    <>
      <div className="issue-card__head">
        <span className="issue-card__id mono">{card.identifier}</span>
        <PatrolIssueBadge issueId={card.id} />
        {controls?.assignee ?? (card.assignee ? (
          <span className="issue-card__avatar" title={assigneeName ?? '负责人'}>
            {assigneeName?.slice(0, 1).toUpperCase() ?? (card.assignee.type === 'agent' ? 'A' : '人')}
          </span>
        ) : null)}
      </div>
      <div className="issue-card__summary">
        {controls?.state ?? <span className="issue-card__state" style={{ backgroundColor: columnState.color }} aria-hidden="true" />}
        {onOpen
          ? <button type="button" className="issue-card__title issue-card__open" title={card.title}
              onClick={(event) => { event.stopPropagation(); openFrom(event.currentTarget); }}>{card.title}</button>
          : <strong className="issue-card__title" title={card.title}>{card.title}</strong>}
      </div>
      <div className="issue-card__meta">
        {controls?.priority ?? <span className="issue-card__priority"><PriorityBadge priority={card.priority} /></span>}
        {projectName && <span className="issue-card__project" title={projectName}>{projectName}</span>}
        {controls?.labels ?? (
          <span className="issue-card__labels">
            {labels.filter((label) => card.labelIds?.includes(label.id)).slice(0, 2).map((label) => (
              <span key={label.id} className="issue-card__label" style={{ borderColor: label.color, color: label.color }}>
                {label.name}
              </span>
            ))}
          </span>
        )}
      </div>
      {card.createdAt && (
        <time className="issue-card__date" dateTime={card.createdAt} title={card.createdAt.slice(0, 10)}>
          创建于 {card.createdAt.slice(0, 10)}
        </time>
      )}
    </>
  );
  return (
    <article
      ref={setNodeRef}
      style={style}
      className="issue-card"
      data-issue-id={card.id}
      data-issue-identifier={card.identifier}
      data-testid={`board-card-${card.id}`}
      {...attributes}
      {...listeners}
      role={onIssueSaved ? "group" : attributes.role}
      onClick={(event) => openFrom(event.currentTarget)}
      onKeyDown={(event) => {
        if (event.altKey || event.ctrlKey || event.metaKey) {
          onKeyDown(event);
          return;
        }
        // Enter 打开详情；空格继续交给 dnd-kit 拾起卡片，方向键排序。
        if (event.key === 'Enter') {
          event.preventDefault();
          openFrom(event.currentTarget);
          return;
        }
        listeners?.onKeyDown?.(event);
      }}
      aria-label={`${card.identifier} ${card.title}，回车打开详情，空格拾起后方向键移动，或 Ctrl+左右方向键换列`}
    >
      {onIssueSaved
        ? <IssueQuickActions issue={card} labels={labels} onSaved={onIssueSaved} columnState={columnState}
            compose={renderCard} {...(assigneeName ? { assigneeName } : {})} />
        : renderCard()}
    </article>
  );
}
