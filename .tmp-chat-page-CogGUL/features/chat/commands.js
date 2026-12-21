/**
 * M3-8：副驾快捷指令（web）。
 *
 * 注册表/解析/补全全部来自 @daex/core，与 server、命令面板共用一份，避免第二份漂移。
 */
import { CHAT_COMMANDS, completeChatCommands, consumeTeamFlag, parseChatCommand, } from '@daex/core/chat-command';
export { CHAT_COMMANDS, completeChatCommands, consumeTeamFlag, parseChatCommand };
export const COMMANDS = CHAT_COMMANDS;
export const parseCommand = parseChatCommand;
export const completeCommands = completeChatCommands;
/** 结果卡片 → 聊天气泡可渲染的纯文本（链接单列，避免注入 HTML）。 */
export function formatCommandResult(result) {
    const lines = [result.ok ? `✅ ${result.message}` : `⚠️ ${result.message}`];
    if (result.needsConfirm)
        lines.push('（写操作，确认后再次发送）');
    if (result.card) {
        lines.push('', result.card.title, result.card.summary);
        for (const field of result.card.fields)
            lines.push(`${field.label}：${field.value}`);
        for (const link of result.card.links)
            lines.push(`${link.label}：${link.href}`);
    }
    return lines.join('\n');
}
/** 收集结果里的真实链接（供 DOM 测试/导航）。 */
export function commandLinks(result) {
    return result.card?.links.map((link) => link.href) ?? [];
}
//# sourceMappingURL=commands.js.map