import { jsx as _jsx, jsxs as _jsxs, Fragment as _Fragment } from "react/jsx-runtime";
import { useState } from 'react';
import { Command } from 'cmdk';
import { useHotkeys } from "../../hooks/use-hotkeys.js";
import { DEFAULT_COMMANDS, HELP_SHORTCUTS } from "./model.js";
export function CommandPalette({ open, onOpenChange, commands, }) {
    return (_jsxs(Command.Dialog, { open: open, onOpenChange: onOpenChange, label: "\u547D\u4EE4\u9762\u677F", children: [_jsx(Command.Input, { placeholder: "\u641C\u7D22\u4E8B\u9879\u6216\u8F93\u5165\u547D\u4EE4\u2026", "data-testid": "command-input", autoFocus: true }), _jsxs(Command.List, { "data-testid": "command-list", children: [_jsx(Command.Empty, { children: "\u6CA1\u6709\u5339\u914D\u7684\u547D\u4EE4" }), ['导航', '操作', '视图'].map((group) => (_jsx(Command.Group, { heading: group, children: commands
                            .filter((command) => command.group === group)
                            .map((command) => (_jsxs(Command.Item, { value: `${command.label} ${command.keywords ?? ''}`, onSelect: () => {
                                command.run();
                                onOpenChange(false);
                            }, "data-testid": `command-${command.id}`, children: [_jsx("span", { children: command.label }), command.shortcut ? _jsx("kbd", { children: command.shortcut }) : null] }, command.id))) }, group)))] })] }));
}
export function HotkeyHelp({ open, onClose }) {
    if (!open)
        return null;
    return (_jsxs("aside", { className: "hotkey-help", "data-testid": "hotkey-help", role: "dialog", "aria-label": "\u5FEB\u6377\u952E\u5E2E\u52A9", children: [_jsxs("div", { className: "hotkey-help-head", children: [_jsx("strong", { children: "\u5FEB\u6377\u952E" }), _jsx("button", { type: "button", onClick: onClose, "aria-label": "\u5173\u95ED\u5FEB\u6377\u952E\u5E2E\u52A9", children: "\u00D7" })] }), _jsx("dl", { children: HELP_SHORTCUTS.map(([key, label]) => (_jsxs("div", { children: [_jsx("dt", { children: _jsx("kbd", { children: key }) }), _jsx("dd", { children: label })] }, key))) })] }));
}
function navigate(hash) {
    window.location.hash = hash;
}
/** 页面常驻挂载：负责快捷键、命令面板与帮助面板。 */
export function CommandPaletteMount() {
    const [open, setOpen] = useState(false);
    const [help, setHelp] = useState(false);
    useHotkeys({
        palette: () => setOpen((value) => !value),
        newIssue: () => window.dispatchEvent(new Event('daex:new-issue')),
        search: () => document.querySelector('#search-input')?.focus(),
        help: () => setHelp((value) => !value),
        inbox: () => navigate('#/'),
        projects: () => navigate('#/projects'),
        agents: () => navigate('#/agents'),
        next: () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' })),
        previous: () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp' })),
        select: () => window.dispatchEvent(new Event('daex:select-issue')),
        save: () => window.dispatchEvent(new Event('daex:save')),
    });
    return (_jsxs(_Fragment, { children: [_jsx(CommandPalette, { open: open, onOpenChange: setOpen, commands: DEFAULT_COMMANDS }), _jsx(HotkeyHelp, { open: help, onClose: () => setHelp(false) })] }));
}
//# sourceMappingURL=CommandPalette.js.map