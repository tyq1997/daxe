import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
/**
 * 标签 UI（React）：issue 多选标签 popover + 标签管理面板（新建/删除/合并）。
 *
 * 只负责渲染与本地交互；持久化由调用方（IssueListView / controller）调 `/api/*`，
 * 失败时由调用方保持原状态并提示（不在这里假装成功）。
 */
import { useState } from 'react';
import { filterLabels, groupLabelsForPicker, toLabelIds, toggleLabelForGroups, } from "./types.js";
function sourceText(source) {
    if (source === 'inherited')
        return '继承';
    if (source === 'global')
        return '全局';
    if (source === 'team')
        return '团队';
    return '';
}
/** issue 多选标签 popover：按组展示 + 搜索 + 互斥组单选 + 保存（整组覆盖）。 */
export function LabelPicker({ labels, selectedIds, onSave, groups = [], saving = false, }) {
    const [selected, setSelected] = useState(selectedIds);
    const [query, setQuery] = useState('');
    const sections = groupLabelsForPicker(labels, groups);
    const hasVisible = sections.some((section) => filterLabels(section.labels, query).length > 0);
    const toggle = (labelId) => {
        setSelected((current) => {
            const next = { selected: current, query };
            return toggleLabelForGroups(next, labelId, labels).selected;
        });
    };
    return (_jsxs("div", { className: "label-popover", role: "dialog", "aria-label": "\u9009\u62E9\u6807\u7B7E", children: [_jsx("input", { type: "search", className: "label-popover__search", placeholder: "\u641C\u7D22\u6807\u7B7E", "aria-label": "\u641C\u7D22\u6807\u7B7E", value: query, onChange: (event) => setQuery(event.target.value) }), _jsxs("div", { className: "label-popover__sections", children: [!hasVisible && _jsx("p", { className: "label-popover__empty", children: "\u6CA1\u6709\u5339\u914D\u7684\u6807\u7B7E" }), sections.map(({ group, labels: sectionLabels }) => {
                        const visible = filterLabels(sectionLabels, query);
                        if (visible.length === 0)
                            return null;
                        return (_jsxs("section", { className: "label-popover__group", "data-group-id": group?.id ?? '', children: [_jsxs("div", { className: "label-popover__group-title", children: [_jsx("span", { children: group?.name ?? '未分组' }), group?.isExclusive && (_jsx("span", { className: "label-popover__rule", title: "\u7EC4\u5185\u53EA\u80FD\u9009\u62E9\u4E00\u4E2A\u6807\u7B7E", children: "\u4E92\u65A5" })), group && sourceText(group.source) && (_jsx("span", { className: "label-popover__source", children: sourceText(group.source) }))] }), _jsx("ul", { className: "label-popover__list", children: visible.map((label) => (_jsx("li", { children: _jsxs("label", { className: "label-popover__item", children: [_jsx("input", { type: "checkbox", value: label.id, checked: selected.includes(label.id), onChange: () => toggle(label.id) }), _jsx("span", { className: "label-popover__dot", style: { background: label.color } }), _jsx("span", { className: "label-popover__name", children: label.name }), sourceText(label.source) && (_jsx("span", { className: "label-popover__source", children: sourceText(label.source) }))] }) }, label.id))) })] }, group?.id ?? 'ungrouped'));
                    })] }), _jsx("div", { className: "label-popover__actions", children: _jsx("button", { type: "button", className: "label-popover__save", disabled: saving, onClick: () => onSave(toLabelIds({ selected, query }, labels)), children: "\u4FDD\u5B58" }) })] }));
}
/** 标签管理：新建（名称+颜色）、编辑（名称/颜色）、删除（显示影响面）、合并（选择目标标签）。 */
export function LabelManager({ labels, onCreate, onUpdate, onDelete, onMerge, }) {
    const [name, setName] = useState('');
    const [color, setColor] = useState('#5E6AD2');
    const [error, setError] = useState('');
    const [editingId, setEditingId] = useState(null);
    const [editName, setEditName] = useState('');
    const [editColor, setEditColor] = useState('#5E6AD2');
    const submit = () => {
        const trimmed = name.trim();
        if (!trimmed) {
            setError('标签名不能为空');
            return;
        }
        setError('');
        onCreate(trimmed, color);
        setName('');
    };
    const beginEdit = (label) => {
        setEditingId(label.id);
        setEditName(label.name);
        setEditColor(label.color);
        setError('');
    };
    const saveEdit = () => {
        const trimmed = editName.trim();
        if (!trimmed) {
            setError('标签名不能为空');
            return;
        }
        if (!editingId || !onUpdate)
            return;
        setError('');
        onUpdate(editingId, trimmed, editColor);
        setEditingId(null);
    };
    return (_jsxs("section", { className: "label-manager", "aria-label": "\u6807\u7B7E\u7BA1\u7406", children: [_jsxs("form", { className: "label-manager__form", onSubmit: (event) => {
                    event.preventDefault();
                    submit();
                }, children: [_jsx("input", { type: "text", "aria-label": "\u65B0\u6807\u7B7E\u540D", placeholder: "\u65B0\u6807\u7B7E\u540D", value: name, onChange: (e) => setName(e.target.value) }), _jsx("input", { type: "color", "aria-label": "\u6807\u7B7E\u989C\u8272", value: color, onChange: (e) => setColor(e.target.value) }), _jsx("button", { type: "submit", children: "\u65B0\u5EFA" })] }), error && (_jsx("p", { className: "label-manager__error", role: "alert", children: error })), _jsx("ul", { className: "label-manager__list", children: labels.map((label) => (_jsxs("li", { className: "label-manager__item", "data-label-id": label.id, children: [_jsx("span", { className: "label-manager__dot", style: { background: label.color } }), editingId === label.id ? (_jsxs("div", { className: "label-manager__edit", children: [_jsx("input", { type: "text", "aria-label": `编辑标签名 ${label.name}`, value: editName, onChange: (e) => setEditName(e.target.value) }), _jsx("input", { type: "color", "aria-label": `编辑标签颜色 ${label.name}`, value: editColor, onChange: (e) => setEditColor(e.target.value) }), _jsxs("div", { className: "label-manager__edit-actions", children: [_jsx("button", { type: "button", className: "label-manager__save", onClick: saveEdit, children: "\u4FDD\u5B58" }), _jsx("button", { type: "button", className: "label-manager__cancel", onClick: () => setEditingId(null), children: "\u53D6\u6D88" })] })] })) : (_jsxs(_Fragment, { children: [_jsx("span", { className: "label-manager__name", children: label.name }), _jsxs("span", { className: "label-manager__count", children: [label.issueCount, " issues"] }), onUpdate && (_jsx("button", { type: "button", className: "label-manager__edit-toggle", "aria-label": `编辑标签 ${label.name}`, onClick: () => beginEdit(label), children: "\u7F16\u8F91" })), _jsxs("select", { className: "label-manager__merge-target", "aria-label": `合并 ${label.name} 到`, defaultValue: "", children: [_jsx("option", { value: "", disabled: true, children: "\u5408\u5E76\u5230\u2026" }), labels
                                            .filter((other) => other.id !== label.id)
                                            .map((other) => (_jsx("option", { value: other.id, children: other.name }, other.id)))] }), _jsx("button", { type: "button", className: "label-manager__merge", "aria-label": `合并标签 ${label.name}`, onClick: (event) => {
                                        const select = event.currentTarget
                                            .previousElementSibling;
                                        const targetId = select?.value;
                                        if (targetId)
                                            onMerge(label.id, targetId);
                                    }, children: "\u5408\u5E76" }), _jsx("button", { type: "button", className: "label-manager__delete", "aria-label": `删除标签 ${label.name}`, onClick: () => onDelete(label.id), children: "\u5220\u9664" })] }))] }, label.id))) })] }));
}
/**
 * TAN-11011：标签组管理。重命名、移动、互斥开关、停用迁移、合并、删除空组，
 * 以及把标签移动到其它组；所有写操作交给 controller，不在这里假装成功。
 */
export function LabelGroupManager({ groups, labels, onCreate, onUpdate, onMerge, onRemove, onMoveLabel, }) {
    const [name, setName] = useState('');
    const [exclusive, setExclusive] = useState(false);
    const [editingId, setEditingId] = useState(null);
    const [editingName, setEditingName] = useState('');
    const submit = () => {
        const trimmed = name.trim();
        if (!trimmed)
            return;
        onCreate(trimmed, exclusive);
        setName('');
        setExclusive(false);
    };
    return (_jsxs("section", { className: "label-group-manager", "aria-label": "\u6807\u7B7E\u7EC4\u7BA1\u7406", children: [_jsxs("form", { className: "label-group-manager__form", onSubmit: (event) => {
                    event.preventDefault();
                    submit();
                }, children: [_jsx("input", { type: "text", "aria-label": "\u65B0\u6807\u7B7E\u7EC4\u540D", placeholder: "\u65B0\u6807\u7B7E\u7EC4\u540D", value: name, onChange: (event) => setName(event.target.value) }), _jsxs("label", { className: "label-group-manager__check", children: [_jsx("input", { type: "checkbox", checked: exclusive, onChange: (event) => setExclusive(event.target.checked) }), "\u7EC4\u5185\u4E92\u65A5"] }), _jsx("button", { type: "submit", children: "\u65B0\u5EFA\u7EC4" })] }), _jsx("ul", { className: "label-group-manager__list", children: groups.map((group) => (_jsxs("li", { className: "label-group-manager__item", "data-group-id": group.id, children: [editingId === group.id ? (_jsxs("span", { className: "label-group-manager__edit", children: [_jsx("input", { type: "text", "aria-label": `重命名标签组 ${group.name}`, value: editingName, onChange: (event) => setEditingName(event.target.value) }), _jsx("button", { type: "button", onClick: () => {
                                        const next = editingName.trim();
                                        if (next && next !== group.name)
                                            onUpdate(group.id, { version: group.version, name: next });
                                        setEditingId(null);
                                    }, children: "\u4FDD\u5B58" }), _jsx("button", { type: "button", onClick: () => setEditingId(null), children: "\u53D6\u6D88" })] })) : (_jsxs("span", { className: "label-group-manager__name", children: [group.name, _jsxs("span", { className: "label-group-manager__meta", children: [group.labelCount, " \u4E2A\u6807\u7B7E \u00B7 ", sourceText(group.source), !group.isActive ? ' · 已停用' : ''] })] })), _jsx("button", { type: "button", "aria-label": `重命名标签组 ${group.name}`, onClick: () => {
                                setEditingId(group.id);
                                setEditingName(group.name);
                            }, children: "\u91CD\u547D\u540D" }), _jsx("button", { type: "button", "aria-label": `上移标签组 ${group.name}`, disabled: group.position === 0, onClick: () => onUpdate(group.id, { version: group.version, position: Math.max(0, group.position - 1) }), children: "\u4E0A\u79FB" }), _jsx("button", { type: "button", "aria-label": `下移标签组 ${group.name}`, onClick: () => onUpdate(group.id, { version: group.version, position: group.position + 1 }), children: "\u4E0B\u79FB" }), _jsxs("label", { className: "label-group-manager__check", children: [_jsx("input", { type: "checkbox", checked: group.isExclusive, "aria-label": `标签组 ${group.name} 互斥`, onChange: (event) => onUpdate(group.id, { version: group.version, isExclusive: event.target.checked }) }), "\u4E92\u65A5"] }), group.isActive ? (_jsxs("select", { className: "label-group-manager__target", "aria-label": `停用标签组 ${group.name} 到`, defaultValue: "", children: [_jsx("option", { value: "", disabled: true, children: "\u505C\u7528\u5E76\u8FC1\u79FB\u5230\u2026" }), groups
                                    .filter((other) => other.id !== group.id && other.isActive && other.teamId === group.teamId)
                                    .map((other) => (_jsx("option", { value: other.id, children: other.name }, other.id)))] })) : null, group.isActive && (_jsx("button", { type: "button", className: "label-group-manager__deactivate", onClick: (event) => {
                                const select = event.currentTarget.previousElementSibling;
                                const targetId = select?.value;
                                if (targetId)
                                    onUpdate(group.id, { version: group.version, isActive: false, replacesGroupId: targetId });
                            }, children: "\u505C\u7528" })), _jsx("button", { type: "button", onClick: () => onUpdate(group.id, { version: group.version, isActive: true }), disabled: group.isActive, children: "\u542F\u7528" }), _jsxs("select", { className: "label-group-manager__target", "aria-label": `合并标签组 ${group.name} 到`, defaultValue: "", children: [_jsx("option", { value: "", disabled: true, children: "\u5408\u5E76\u5230\u2026" }), groups
                                    .filter((other) => other.id !== group.id && other.teamId === group.teamId)
                                    .map((other) => (_jsx("option", { value: other.id, children: other.name }, other.id)))] }), _jsx("button", { type: "button", onClick: (event) => {
                                const select = event.currentTarget.previousElementSibling;
                                const targetId = select?.value;
                                if (targetId)
                                    onMerge(group.id, targetId);
                            }, children: "\u5408\u5E76" }), _jsx("button", { type: "button", onClick: () => onRemove(group.id), children: "\u5220\u9664" })] }, group.id))) }), labels.length > 0 && (_jsx("ul", { className: "label-group-manager__labels", children: labels.map((label) => (_jsxs("li", { children: [_jsx("span", { className: "label-popover__dot", style: { background: label.color } }), _jsx("span", { children: label.name }), _jsxs("select", { "aria-label": `将标签 ${label.name} 移动到组`, value: label.groupId ?? '', onChange: (event) => onMoveLabel(label.id, event.target.value || null), children: [_jsx("option", { value: "", children: "\u672A\u5206\u7EC4" }), groups
                                    .filter((group) => group.isActive && group.teamId === label.teamId)
                                    .map((group) => (_jsx("option", { value: group.id, children: group.name }, group.id)))] })] }, label.id))) }))] }));
}
//# sourceMappingURL=label-components.js.map