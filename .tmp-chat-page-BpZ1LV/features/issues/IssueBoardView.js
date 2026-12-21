import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
import { useEffect, useMemo, useRef, useState } from 'react';
import { DndContext, KeyboardSensor, PointerSensor, TouchSensor, closestCorners, useDroppable, useSensor, useSensors, } from '@dnd-kit/core';
import { SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy, } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { toast } from "../../lib/api.js";
import {} from "./types.js";
import { boardColumns } from "../workflow-states/model.js";
import { buildBoard, moveIssue, nextStateFor, resolveDrop, } from "./dnd/model.js";
export function IssueBoardView({ issues, onMove, onQuickCreate, swimlane = 'none', hidden = [], labels = [], onToggleColumn, states, }) {
    const [local, setLocal] = useState([...issues]);
    const [draft, setDraft] = useState({});
    const [busy, setBusy] = useState(false);
    const snapshot = useRef([]);
    const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 5 } }), useSensor(TouchSensor, { activationConstraint: { delay: 150, tolerance: 6 } }), useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }));
    useEffect(() => {
        setLocal([...issues]);
    }, [issues]);
    const lanes = useMemo(() => buildBoard(local, { swimlane, hidden, states }), [local, swimlane, hidden, states]);
    const applyMove = async (issue, to, toIndex) => {
        if (issue.state === to)
            return;
        snapshot.current = local;
        setLocal((previous) => moveIssue(previous, issue.id, to, toIndex));
        setBusy(true);
        try {
            await onMove(issue, issue.state, to, toIndex);
        }
        catch (error) {
            setLocal(snapshot.current);
            toast(error instanceof Error ? error.message : '移动失败，已回滚');
        }
        finally {
            setBusy(false);
        }
    };
    const onDragEnd = (event) => {
        const activeId = String(event.active.id);
        const overId = event.over ? String(event.over.id) : '';
        if (!overId)
            return;
        const drop = resolveDrop(local, activeId, overId);
        if (!drop)
            return;
        // 同列内调整顺序：用 resolveDrop 的位置 + 本地重排，PATCH 也带新 index。
        if (drop.issue.state === drop.toState) {
            setLocal((previous) => moveIssue(previous, activeId, drop.toState, drop.index));
            return;
        }
        void applyMove(drop.issue, drop.toState, drop.index);
    };
    const onCardKeyDown = (event, issue) => {
        if (!(event.altKey || event.ctrlKey || event.metaKey))
            return;
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')
            return;
        event.preventDefault();
        const to = nextStateFor(issue.state, event.key === 'ArrowRight' ? 1 : -1, states);
        if (!to)
            return;
        void applyMove(issue, to, 0);
    };
    const addCard = async (state) => {
        const title = (draft[state] ?? '').trim();
        if (!title || !onQuickCreate)
            return;
        setDraft((previous) => ({ ...previous, [state]: '' }));
        try {
            await onQuickCreate(title, state);
        }
        catch (error) {
            toast(error instanceof Error ? error.message : '创建失败');
        }
    };
    return (_jsxs("div", { className: "issue-board", "data-testid": "issue-board", children: [_jsxs("div", { className: "issue-board__toolbar", children: [_jsx("span", { children: "\u770B\u677F" }), boardColumns(states).map(({ state, label }) => (_jsxs("label", { className: "issue-board__toggle", children: [_jsx("input", { type: "checkbox", checked: !hidden.includes(state), disabled: !onToggleColumn, onChange: () => onToggleColumn?.(state) }), label] }, state)))] }), _jsx(DndContext, { sensors: sensors, collisionDetection: closestCorners, onDragEnd: onDragEnd, children: lanes.map((lane) => (_jsxs("div", { className: "issue-board__lane", "data-testid": `board-lane-${lane.key}`, children: [lane.label && _jsx("h4", { className: "issue-board__lane-title", children: lane.label }), _jsx("div", { className: "issue-board__columns", children: lane.columns.map((column) => (_jsx(BoardColumnView, { column: column, busy: busy, draft: draft[column.state] ?? '', onDraft: (value) => setDraft((previous) => ({ ...previous, [column.state]: value })), onAdd: () => void addCard(column.state), onCardKeyDown: onCardKeyDown, labels: labels, onQuickCreate: Boolean(onQuickCreate) }, column.state))) })] }, lane.key))) })] }));
}
function BoardColumnView({ column, busy, draft, onDraft, onAdd, onCardKeyDown, labels, onQuickCreate, }) {
    const { setNodeRef } = useDroppable({ id: `col:${column.state}` });
    return (_jsxs("section", { ref: setNodeRef, className: "issue-board__column", "data-testid": `board-column-${column.state}`, "aria-label": `${column.label} 列`, children: [_jsxs("header", { children: [_jsx("strong", { children: column.label }), _jsx("span", { className: "issue-board__count", children: column.cards.length })] }), _jsx(SortableContext, { items: column.cards.map((card) => card.id), strategy: verticalListSortingStrategy, children: _jsx("div", { className: "issue-board__cards", children: column.cards.map((card) => (_jsx(BoardCardView, { card: card, labels: labels, onKeyDown: (event) => onCardKeyDown(event, card) }, card.id))) }) }), onQuickCreate && (_jsxs("div", { className: "issue-board__add", children: [_jsx("input", { value: draft, placeholder: "\uFF0B \u65B0\u5EFA", "aria-label": `在 ${column.label} 新建事项`, onChange: (event) => onDraft(event.target.value), onKeyDown: (event) => {
                            if (event.key === 'Enter')
                                onAdd();
                        } }), _jsx("button", { type: "button", disabled: busy, onClick: onAdd, children: "\u6DFB\u52A0" })] }))] }));
}
function BoardCardView({ card, labels, onKeyDown, }) {
    const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({ id: card.id });
    const style = {
        transform: CSS.Transform.toString(transform),
        transition,
        opacity: isDragging ? 0.6 : 1,
    };
    return (_jsxs("article", { ref: setNodeRef, style: style, className: "issue-card", "data-testid": `board-card-${card.id}`, ...attributes, ...listeners, onKeyDown: onKeyDown, "aria-label": `${card.identifier} ${card.title}，空格拾起后方向键移动，或 Ctrl+左右方向键换列`, children: [_jsxs("div", { className: "issue-card__head", children: [_jsx("span", { className: "issue-card__id mono", children: card.identifier }), _jsx("span", { className: `issue-card__priority issue-card__priority--${card.priority}`, title: `优先级：${card.priority}` })] }), _jsx("strong", { className: "issue-card__title", children: card.title }), _jsxs("div", { className: "issue-card__meta", children: [_jsx("span", { className: `issue-card__state issue-card__state--${card.state}` }), _jsx("span", { className: "issue-card__labels", children: labels.filter((label) => card.labelIds?.includes(label.id)).slice(0, 3).map((label) => (_jsx("span", { className: "issue-card__label", style: { borderColor: label.color, color: label.color }, children: label.name }, label.id))) }), card.assignee ? (_jsx("span", { className: "issue-card__avatar", title: card.assignee.id, children: card.assignee.type === 'agent' ? 'A' : card.assignee.id.slice(0, 1).toUpperCase() })) : null] })] }));
}
//# sourceMappingURL=IssueBoardView.js.map