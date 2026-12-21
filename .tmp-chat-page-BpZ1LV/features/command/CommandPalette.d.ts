import { type CommandSpec } from './model.ts';
export declare function CommandPalette({ open, onOpenChange, commands, }: {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    commands: CommandSpec[];
}): JSX.Element;
export declare function HotkeyHelp({ open, onClose }: {
    open: boolean;
    onClose: () => void;
}): JSX.Element | null;
/** 页面常驻挂载：负责快捷键、命令面板与帮助面板。 */
export declare function CommandPaletteMount(): JSX.Element;
