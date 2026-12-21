export interface CommandSpec {
    id: string;
    label: string;
    group: '导航' | '操作' | '视图' | '副驾指令';
    shortcut?: string;
    keywords?: string;
    run: () => void;
}
export declare const HELP_SHORTCUTS: readonly [readonly ["⌘/Ctrl + K", "打开命令面板"], readonly ["C", "新建事项"], readonly ["/", "聚焦搜索"], readonly ["G 然后 I", "跳转 Inbox"], readonly ["G 然后 P", "跳转 Projects"], readonly ["G 然后 A", "跳转 Agents"], readonly ["J / K", "下一条 / 上一条"], readonly ["X", "选择当前事项"], readonly ["Shift + Click", "范围选择"], readonly ["⌘/Ctrl + Enter", "保存编辑"], readonly ["?", "快捷键帮助"]];
export declare const DEFAULT_COMMANDS: CommandSpec[];
