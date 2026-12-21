/**
 * M3-8：副驾快捷指令（web）。
 *
 * 注册表/解析/补全全部来自 @daex/core，与 server、命令面板共用一份，避免第二份漂移。
 */
import { CHAT_COMMANDS, completeChatCommands, consumeTeamFlag, parseChatCommand, type ChatCommandSpec } from '@daex/core/chat-command';
export { CHAT_COMMANDS, completeChatCommands, consumeTeamFlag, parseChatCommand };
export type { ChatCommandSpec };
export declare const COMMANDS: ChatCommandSpec[];
export declare const parseCommand: typeof parseChatCommand;
export declare const completeCommands: typeof completeChatCommands;
export interface CommandCardModel {
    title: string;
    summary: string;
    fields: Array<{
        label: string;
        value: string;
    }>;
    links: Array<{
        label: string;
        href: string;
    }>;
}
export interface CommandResponse {
    ok: boolean;
    command: string;
    message: string;
    needsConfirm?: boolean;
    card?: CommandCardModel;
    /** 需要确认时前端可复用的原文/团队信息。 */
    confirmText?: string;
}
/** 结果卡片 → 聊天气泡可渲染的纯文本（链接单列，避免注入 HTML）。 */
export declare function formatCommandResult(result: CommandResponse): string;
/** 收集结果里的真实链接（供 DOM 测试/导航）。 */
export declare function commandLinks(result: CommandResponse): string[];
