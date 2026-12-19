import type { DbHandle } from '../../db/client.ts';
import { CHAT_COMMANDS, consumeTeamFlag, parseChatCommand, type ChatCommandSpec } from '@daex/core';
import { IssueService } from '../issues/service.ts';
import { RunService } from '../runs/service.ts';

/**
 * M3-8：副驾快捷指令（server 侧执行）。
 *
 * - 注册表来自 @daex/core（与 web/命令面板共享）。
 * - team 从调用方 actor 派生（JWT + membership 由路由层校验），`--team` 仅允许同团队覆盖。
 * - 写操作（/new、/run）必须 confirm=true，否则返回确认卡。
 * - issue 参数支持 UUID 或 identifier（DCL-1）。
 */
export { CHAT_COMMANDS };
export type CommandSpec = ChatCommandSpec;

export interface CommandCard {
  title: string;
  summary: string;
  fields: Array<{ label: string; value: string }>;
  links: Array<{ label: string; href: string }>;
}

export interface CommandResult {
  ok: boolean;
  command: string;
  message: string;
  needsConfirm?: boolean;
  card?: CommandCard;
}

export interface CommandActor {
  id: string;
  teamId: string | null;
  admin?: boolean;
}

function issueLink(identifier: string): string {
  return `#/issues?issue=${encodeURIComponent(identifier)}`;
}

export function executeCommand(
  handle: DbHandle,
  text: string,
  actor: CommandActor,
  options: { confirm?: boolean } = {},
): CommandResult {
  const parsed = parseChatCommand(text);
  if (!parsed) return { ok: false, command: '', message: '指令必须以 / 开头' };
  const spec = CHAT_COMMANDS.find((item) => item.name === parsed.name);
  if (!spec) {
    return {
      ok: false,
      command: parsed.name,
      message: `未知指令 /${parsed.name}，可用：${CHAT_COMMANDS.map((item) => `/${item.name}`).join(' ')}`,
    };
  }

  const { rest, teamId: teamOverride } = consumeTeamFlag(parsed.args);
  const teamId = teamOverride ?? actor.teamId;
  if (spec.write && !options.confirm) {
    return {
      ok: false,
      command: parsed.name,
      needsConfirm: true,
      message: `/${parsed.name} 会写数据，请确认后执行`,
      card: {
        title: '需要确认',
        summary: `即将执行 ${spec.usage}`,
        fields: [{ label: '团队', value: teamId ?? '未指定' }],
        links: [],
      },
    };
  }
  if (spec.write && !teamId) {
    return { ok: false, command: parsed.name, message: '缺少团队身份（请用团队成员 JWT 调用）' };
  }
  if (teamOverride && actor.teamId && teamOverride !== actor.teamId) {
    return { ok: false, command: parsed.name, message: '不能跨团队操作（--team 与当前团队不一致）' };
  }

  const issueService = new IssueService(handle);
  const resolveIssue = (value: string): { id: string; identifier: string; title: string; state: string; priority: string } => {
    const row = handle.sqlite
      .prepare('SELECT id, identifier, title, state, priority FROM issues WHERE id = ? OR identifier = ? LIMIT 1')
      .get(value, value.toUpperCase()) as
      | { id: string; identifier: string; title: string; state: string; priority: string }
      | undefined;
    if (!row) throw new Error(`issue 不存在：${value}`);
    return row;
  };

  try {
    switch (parsed.name) {
      case 'new': {
        const title = rest.join(' ').trim();
        if (!title) return { ok: false, command: 'new', message: '用法：/new <标题> [--team team-id]' };
        const team = handle.sqlite
          .prepare('SELECT id FROM teams WHERE id = ?')
          .get(teamId) as { id: string } | undefined;
        if (!team) return { ok: false, command: 'new', message: `团队不存在或无权访问：${teamId}` };
        const issue = issueService.create({ teamId: teamId!, title }, { type: 'user', id: actor.id });
        return {
          ok: true,
          command: 'new',
          message: `已创建 ${issue.identifier}`,
          card: {
            title: `新建 issue ${issue.identifier}`,
            summary: issue.title,
            fields: [
              { label: '状态', value: issue.state },
              { label: '优先级', value: issue.priority },
            ],
            links: [{ label: '打开 issue', href: issueLink(issue.identifier) }],
          },
        };
      }
      case 'plan': {
        if (!rest[0]) return { ok: false, command: 'plan', message: '用法：/plan <issue-id|identifier>' };
        const issue = resolveIssue(rest[0]!);
        const steps = [
          `确认范围：${issue.title}`,
          '拆分为实现 / 测试 / 文档三个子任务',
          '先做最小可运行版本，再补边界用例',
        ];
        return {
          ok: true,
          command: 'plan',
          message: `已生成 ${issue.identifier} 的拆解草案`,
          card: {
            title: `拆解草案 · ${issue.identifier}`,
            summary: steps.map((step, index) => `${index + 1}. ${step}`).join('\n'),
            fields: [{ label: '当前状态', value: issue.state }],
            links: [{ label: '查看 issue', href: issueLink(issue.identifier) }],
          },
        };
      }
      case 'run': {
        const [issueArg, agentId] = rest;
        if (!issueArg || !agentId) {
          return { ok: false, command: 'run', message: '用法：/run <issue-id|identifier> <agent-id>' };
        }
        const issue = resolveIssue(issueArg);
        const run = new RunService(handle).start(issue.id, { agentId });
        return {
          ok: true,
          command: 'run',
          message: `已启动运行 ${run.id.slice(0, 8)}`,
          card: {
            title: '运行已启动',
            summary: `${issue.identifier} · agent ${agentId}`,
            fields: [{ label: '状态', value: run.state }],
            links: [
              { label: '打开运行', href: `#/runs/${run.id}` },
              { label: '查看 issue', href: issueLink(issue.identifier) },
            ],
          },
        };
      }
      case 'summarize': {
        if (!rest[0]) return { ok: false, command: 'summarize', message: '用法：/summarize <issue-id|identifier>' };
        const issue = resolveIssue(rest[0]!);
        const activities = handle.sqlite
          .prepare('SELECT kind, created_at AS at FROM activities WHERE issue_id = ? ORDER BY created_at DESC LIMIT 5')
          .all(issue.id) as Array<{ kind: string; at: string }>;
        return {
          ok: true,
          command: 'summarize',
          message: `已汇总 ${issue.identifier}`,
          card: {
            title: `摘要 · ${issue.identifier}`,
            summary: `${issue.title}（${issue.state} / ${issue.priority}）`,
            fields: activities.map((item) => ({ label: item.kind, value: item.at })),
            links: [{ label: '查看 issue', href: issueLink(issue.identifier) }],
          },
        };
      }
      case 'split': {
        if (!rest[0]) return { ok: false, command: 'split', message: '用法：/split <issue-id|identifier> [数量]' };
        const issue = resolveIssue(rest[0]!);
        const count = Math.min(Math.max(Number.parseInt(rest[1] ?? '3', 10) || 3, 1), 10);
        const drafts = Array.from(
          { length: count },
          (_, index) => `${issue.identifier}-${index + 1} ${issue.title}（子任务 ${index + 1}）`,
        );
        return {
          ok: true,
          command: 'split',
          message: `已生成 ${count} 个子任务草案（未写入）`,
          card: {
            title: `拆分草案 · ${issue.identifier}`,
            summary: drafts.join('\n'),
            fields: [{ label: '数量', value: String(count) }],
            links: [{ label: '查看 issue', href: issueLink(issue.identifier) }],
          },
        };
      }
      case 'standup': {
        const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
        const rows = handle.sqlite
          .prepare('SELECT kind, COUNT(*) AS n FROM activities WHERE created_at >= ? GROUP BY kind ORDER BY n DESC')
          .all(since) as Array<{ kind: string; n: number }>;
        const total = rows.reduce((sum, row) => sum + row.n, 0);
        return {
          ok: true,
          command: 'standup',
          message: `最近 24h 共 ${total} 条活动`,
          card: {
            title: 'Standup · 最近 24h',
            summary: rows.length === 0 ? '没有新的活动' : rows.map((row) => `${row.kind}: ${row.n}`).join('\n'),
            fields: [{ label: '活动总数', value: String(total) }],
            links: [],
          },
        };
      }
      default:
        return { ok: false, command: parsed.name, message: `未实现：/${parsed.name}` };
    }
  } catch (error) {
    return {
      ok: false,
      command: parsed.name,
      message: error instanceof Error ? error.message : '指令执行失败',
    };
  }
}