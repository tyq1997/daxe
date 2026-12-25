import { CHAT_COMMANDS } from '@daex/core/chat-command';
import type { SearchHit } from '../search/searchModel.ts';
import { searchHitHref, teamHref, workspaceHref } from '../navigation/routes.ts';

export type CommandGroup = '搜索结果' | '导航' | '操作' | '视图' | '副驾指令';

export interface CommandSpec {
  id: string;
  label: string;
  group: CommandGroup;
  shortcut?: string;
  keywords?: string;
  run: () => void;
}

/** 命令面板的当前范围（TAN-11007）：与顶栏面包屑、侧栏选中态使用同一份团队判定。 */
export interface CommandContext {
  teamId: string | null;
  teamName?: string | null;
  teamKey?: string | null;
}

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
] as const;

/** 面板内的分组顺序：搜索结果在前，其次才是静态命令。 */
export const COMMAND_GROUP_ORDER: CommandGroup[] = ['搜索结果', '导航', '操作', '视图', '副驾指令'];

function navigate(hash: string): void {
  window.location.hash = hash;
}

export function openWorkspaceSearch(): void {
  const field = document.querySelector<HTMLInputElement>('#search-root .search-input');
  if (field) field.focus();
  else navigate(workspaceHref('search'));
}

function newIssue(teamId: string | null): void {
  window.dispatchEvent(new CustomEvent('daex:new-issue', { detail: { teamId } }));
}

const CHAT_PALETTE: CommandSpec[] = CHAT_COMMANDS.map((command) => ({
  id: `chat-${command.name}`,
  label: command.usage,
  group: '副驾指令',
  run: () => document.dispatchEvent(new CustomEvent('daex:chat-command', { detail: command.usage })),
}));

/**
 * 按当前范围生成命令：团队入口都带 teamId，避免跳转后范围漂移。
 * 没有团队时只给工作区入口，不展示会落空的团队命令。
 */
export function buildCommands(context: CommandContext): CommandSpec[] {
  const { teamId, teamName, teamKey } = context;
  const teamLabel = teamName?.trim() || teamKey?.trim() || '当前团队';
  const commands: CommandSpec[] = [
    ...CHAT_PALETTE,
    {
      id: 'new-issue',
      label: teamId ? `在 ${teamLabel} 中新建事项` : '新建事项',
      group: '操作',
      shortcut: 'C',
      keywords: 'create new issue 新建 创建',
      run: () => newIssue(teamId),
    },
    {
      id: 'search',
      label: '搜索事项',
      group: '操作',
      shortcut: '/',
      keywords: 'search find',
      run: openWorkspaceSearch,
    },
    { id: 'inbox', label: '收件箱', group: '导航', keywords: 'inbox 未读', run: () => navigate(workspaceHref('inbox')) },
    { id: 'my-issues', label: '我的事项', group: '导航', keywords: 'my issues 分配', run: () => navigate(workspaceHref('my-issues')) },
    { id: 'workbench', label: '执行工作台', group: '导航', keywords: 'workbench execution 工作台', run: () => navigate(workspaceHref('workbench')) },
    { id: 'studio', label: '开发工作台', group: '导航', keywords: 'studio web preview 开发 工作台 建站', run: () => navigate('#/studio') },
    { id: 'projects', label: '项目（工作区）', group: '导航', keywords: 'projects', run: () => navigate(workspaceHref('projects')) },
    { id: 'views', label: '视图（工作区）', group: '视图', keywords: 'views filter', run: () => navigate(workspaceHref('views')) },
    { id: 'search-page', label: '打开搜索页', group: '导航', keywords: 'search page 查询', run: () => navigate(workspaceHref('search')) },
    { id: 'agents', label: '智能体', group: '导航', keywords: 'agents', run: () => navigate('#/agents') },
    { id: 'settings', label: '设置', group: '导航', keywords: 'settings', run: () => navigate('#/settings/providers') },
    { id: 'runs', label: '任务运行', group: '导航', run: () => navigate('#/runs') },
    { id: 'kb', label: '记忆库', group: '导航', run: () => navigate('#/kb') },
  ];

  if (teamId) {
    commands.push(
      {
        id: 'team-home',
        label: `团队主页 · ${teamLabel}`,
        group: '导航',
        keywords: 'team home 主页',
        run: () => navigate(teamHref(teamId, 'home')),
      },
      {
        id: 'team-issues',
        label: `团队事项 · ${teamLabel}`,
        group: '导航',
        keywords: 'team issues 团队 事项',
        run: () => navigate(teamHref(teamId, 'issues')),
      },
      {
        id: 'team-projects',
        label: `团队项目 · ${teamLabel}`,
        group: '导航',
        keywords: 'team projects 团队 项目',
        run: () => navigate(teamHref(teamId, 'projects')),
      },
      {
        id: 'team-triage',
        label: `分诊队列 · ${teamLabel}`,
        group: '导航',
        keywords: 'triage 分诊',
        run: () => navigate(teamHref(teamId, 'triage')),
      },
    );
  }
  return commands;
}

/** 没有团队上下文时的默认命令，保留给单测与旧调用方。 */
export const DEFAULT_COMMANDS: CommandSpec[] = buildCommands({ teamId: null });

/**
 * 命令面板的真实事项搜索结果（`GET /api/search`）。
 * 选中后打开同一范围内的详情深链接，关闭抽屉即可回到原列表。
 */
export function searchHitCommands(hits: readonly SearchHit[], teamId: string | null): CommandSpec[] {
  return hits.map((hit) => ({
    id: `hit-${hit.issueId}`,
    label: `${hit.identifier} ${hit.title}`,
    group: '搜索结果',
    keywords: `${hit.identifier} ${hit.title} ${hit.state}`,
    run: () => navigate(searchHitHref(hit.identifier, teamId)),
  }));
}
