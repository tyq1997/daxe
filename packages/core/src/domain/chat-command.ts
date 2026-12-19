/**
 * M3-8：副驾快捷指令注册表（core 共享）。
 *
 * server 执行、web 补全、命令面板展示共用同一份定义，避免第二份注册表漂移。
 */
export interface ChatCommandSpec {
  name: string;
  description: string;
  usage: string;
  args: string[];
  /** true = 写操作（需确认）。 */
  write?: boolean;
}

export const CHAT_COMMANDS: ChatCommandSpec[] = [
  { name: 'new', description: '新建 issue', usage: '/new <标题> [--team team-id]', args: ['标题'], write: true },
  { name: 'plan', description: '为 issue 生成拆解草案', usage: '/plan <issue-id|identifier>', args: ['issue'] },
  { name: 'run', description: '启动一次运行', usage: '/run <issue> <agent-id>', args: ['issue', 'agentId'], write: true },
  { name: 'summarize', description: '汇总 issue 状态与最近活动', usage: '/summarize <issue>', args: ['issue'] },
  { name: 'split', description: '为 issue 生成子任务草案', usage: '/split <issue> [数量]', args: ['issue', '数量?'] },
  { name: 'standup', description: '最近 24h 团队动态', usage: '/standup', args: [] },
];

export interface ParsedChatCommand {
  name: string;
  args: string[];
  raw: string;
}

export function parseChatCommand(text: string): ParsedChatCommand | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith('/')) return null;
  const [head, ...rest] = trimmed.slice(1).split(/\s+/);
  if (!head) return null;
  return { name: head.toLowerCase(), args: rest.filter(Boolean), raw: trimmed };
}

/** 消费 `--team <id>`：返回标题/剩余位置参数与 team 覆盖值。 */
export function consumeTeamFlag(args: string[]): { rest: string[]; teamId?: string } {
  const rest: string[] = [];
  let teamId: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--team') {
      const value = args[i + 1];
      if (value && !value.startsWith('--')) {
        teamId = value;
        i += 1;
      }
      continue;
    }
    if (arg.startsWith('--team=')) {
      teamId = arg.slice('--team='.length);
      continue;
    }
    rest.push(arg);
  }
  return teamId ? { rest, teamId } : { rest };
}

export function completeChatCommands(input: string): Array<ChatCommandSpec & { hint: string }> {
  const parsed = parseChatCommand(input);
  const prefix = parsed ? parsed.name : input.replace(/^\//, '').trim().split(/\s+/)[0] ?? '';
  return CHAT_COMMANDS.filter((command) => command.name.startsWith(prefix.toLowerCase())).map((command) => ({
    ...command,
    hint: command.args.length > 0 ? `需要：${command.args.join(' ')}` : '无需参数',
  }));
}