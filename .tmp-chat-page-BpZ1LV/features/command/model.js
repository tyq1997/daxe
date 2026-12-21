import { CHAT_COMMANDS } from '@daex/core/chat-command';
export const HELP_SHORTCUTS = [
    ['⌘/Ctrl + K', '打开命令面板'],
    ['C', '新建事项'],
    ['/', '聚焦搜索'],
    ['G 然后 I', '跳转 Inbox'],
    ['G 然后 P', '跳转 Projects'],
    ['G 然后 A', '跳转 Agents'],
    ['J / K', '下一条 / 上一条'],
    ['X', '选择当前事项'],
    ['Shift + Click', '范围选择'],
    ['⌘/Ctrl + Enter', '保存编辑'],
    ['?', '快捷键帮助'],
];
function navigate(hash) {
    window.location.hash = hash;
}
const CHAT_PALETTE = CHAT_COMMANDS.map((command) => ({
    id: `chat-${command.name}`,
    label: command.usage,
    group: '副驾指令',
    run: () => document.dispatchEvent(new CustomEvent('daex:chat-command', { detail: command.usage })),
}));
export const DEFAULT_COMMANDS = [
    ...CHAT_PALETTE,
    { id: 'new-issue', label: '新建事项', group: '操作', shortcut: 'C', run: () => window.dispatchEvent(new Event('daex:new-issue')) },
    { id: 'search', label: '搜索事项', group: '操作', shortcut: '/', run: () => document.querySelector('#search-input')?.focus() },
    { id: 'inbox', label: 'Inbox', group: '导航', run: () => navigate('#/') },
    { id: 'projects', label: 'Projects', group: '导航', run: () => navigate('#/projects') },
    { id: 'agents', label: 'Agents', group: '导航', run: () => navigate('#/agents') },
    { id: 'settings', label: 'Settings', group: '导航', run: () => navigate('#/settings/providers') },
    { id: 'routing', label: '模型路由', group: '导航', run: () => navigate('#/settings/routing') },
    { id: 'runs', label: '运行控制台', group: '导航', run: () => navigate('#/runs') },
    { id: 'kb', label: '知识库', group: '导航', run: () => navigate('#/kb') },
];
//# sourceMappingURL=model.js.map