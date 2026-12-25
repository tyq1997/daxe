import { useCallback, useEffect, useRef, useState } from 'react';
import { Command } from 'cmdk';
import { useHotkeys } from '../../hooks/use-hotkeys.ts';
import { createSearchApi, type SearchApi } from '../search/api.ts';
import {
  buildCommands,
  COMMAND_GROUP_ORDER,
  HELP_SHORTCUTS,
  searchHitCommands,
  openWorkspaceSearch,
  type CommandSpec,
} from './model.ts';
import { effectiveScope, parseRoute, workspaceHref } from '../navigation/routes.ts';
import { readCurrentTeam, TEAM_CHANGED_EVENT } from '../teams/team-context.ts';
import { ACCESS_TOKEN_KEY, createSharedTokenStorage } from '../auth/session.ts';
import { createApiClient, defaultToken } from '../../lib/api.ts';
import type { SidebarTeamItem } from '../../components/layout/shell.ts';

/** 搜索输入到发请求的防抖；太短会把每次按键都打到 /api/search。 */
const SEARCH_DEBOUNCE_MS = 200;
/** 至少两个字符才搜，避免单字把整库扫一遍。 */
const SEARCH_MIN_LENGTH = 2;

export function CommandPalette({
  open,
  onOpenChange,
  commands,
  search,
  onCommandRun,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  commands: CommandSpec[];
  /** 真实事项搜索（`GET /api/search`）；为空时只显示静态命令。 */
  search?: (query: string) => Promise<CommandSpec[]>;
  /** 执行命令前的通知：用于区分「选了命令」和「按 Esc 取消」的焦点处理。 */
  onCommandRun?: () => void;
}): JSX.Element {
  const [query, setQuery] = useState('');
  const [hitCommands, setHitCommands] = useState<CommandSpec[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState('');

  useEffect(() => {
    if (!open) {
      setQuery('');
      setHitCommands([]);
      setSearchError('');
      setSearching(false);
      return;
    }
    const keyword = query.trim();
    if (!search || keyword.length < SEARCH_MIN_LENGTH) {
      setHitCommands([]);
      setSearchError('');
      setSearching(false);
      return;
    }
    let cancelled = false;
    const timer = setTimeout(() => {
      setSearching(true);
      void search(keyword)
        .then((next) => {
          if (cancelled) return;
          setHitCommands(next);
          setSearchError('');
        })
        .catch(() => {
          if (cancelled) return;
          setHitCommands([]);
          setSearchError('搜索失败，请检查服务端连接');
        })
        .finally(() => {
          if (!cancelled) setSearching(false);
        });
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [open, query, search]);

  const all = [...hitCommands, ...commands];
  const groups = COMMAND_GROUP_ORDER.map((group) => ({
    group,
    items: all.filter((command) => command.group === group),
  })).filter((entry) => entry.items.length > 0);

  return (
    <Command.Dialog open={open} onOpenChange={onOpenChange} label="命令面板">
      <Command.Input
        placeholder="搜索事项或输入命令…"
        data-testid="command-input"
        autoFocus
        value={query}
        onValueChange={setQuery}
      />
      <Command.List data-testid="command-list">
        <Command.Empty>{searching ? '搜索中…' : searchError || '没有匹配的命令'}</Command.Empty>
        {groups.map(({ group, items }) => (
          <Command.Group key={group} heading={group}>
            {items.map((command) => (
              <Command.Item
                key={command.id}
                value={`${command.label} ${command.keywords ?? ''}`}
                onSelect={() => {
                  onCommandRun?.();
                  command.run();
                  onOpenChange(false);
                }}
                data-testid={`command-${command.id}`}
              >
                <span>{command.label}</span>
                {command.shortcut ? <kbd>{command.shortcut}</kbd> : null}
              </Command.Item>
            ))}
          </Command.Group>
        ))}
      </Command.List>
      {search ? (
        <p className="command-panel__scope" data-testid="command-scope">
          事项搜索覆盖全部工作区（搜索接口暂不支持按团队过滤）
        </p>
      ) : null}
    </Command.Dialog>
  );
}

export function HotkeyHelp({ open, onClose }: { open: boolean; onClose: () => void }): JSX.Element | null {
  if (!open) return null;
  return (
    <aside className="hotkey-help" data-testid="hotkey-help" role="dialog" aria-label="快捷键帮助">
      <div className="hotkey-help-head">
        <strong>快捷键</strong>
        <button type="button" onClick={onClose} aria-label="关闭快捷键帮助">×</button>
      </div>
      <dl>
        {HELP_SHORTCUTS.map(([key, label]) => (
          <div key={key}><dt><kbd>{key}</kbd></dt><dd>{label}</dd></div>
        ))}
      </dl>
    </aside>
  );
}

function navigate(hash: string): void {
  window.location.hash = hash;
}

function loadTeams(): Promise<SidebarTeamItem[]> {
  const bearer = createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY);
  if (!bearer && !defaultToken()) return Promise.resolve([]);
  return createApiClient({
    onError: () => {},
    bearerToken: () => bearer,
  })
    .get<{ items?: SidebarTeamItem[] }>('/api/teams')
    .then((body) => body.items ?? [])
    .catch(() => []);
}

/** 页面常驻挂载：负责快捷键、命令面板与帮助面板。 */
export function CommandPaletteMount({
  api,
  initialTeams = [],
}: {
  /** 测试注入用；默认走真实 `/api/search`。 */
  api?: SearchApi;
  initialTeams?: SidebarTeamItem[];
} = {}): JSX.Element {
  const [open, setOpen] = useState(false);
  const [help, setHelp] = useState(false);
  const [teams, setTeams] = useState<SidebarTeamItem[]>(initialTeams);
  const [scopeVersion, setScopeVersion] = useState(0);
  const trigger = useRef<Element | null>(null);

  // 团队名用于命令文案；团队切换/路由变化后重新解析范围与入口。
  useEffect(() => {
    let cancelled = false;
    void loadTeams().then((items) => {
      if (!cancelled && items.length) setTeams(items);
    });
    return () => {
      cancelled = true;
    };
  }, [scopeVersion]);
  useEffect(() => {
    const bump = (): void => setScopeVersion((value) => value + 1);
    window.addEventListener(TEAM_CHANGED_EVENT, bump);
    window.addEventListener('hashchange', bump);
    return () => {
      window.removeEventListener(TEAM_CHANGED_EVENT, bump);
      window.removeEventListener('hashchange', bump);
    };
  }, []);

  const context = (() => {
    void scopeVersion;
    if (typeof location === 'undefined') return { teamId: null as string | null };
    const route = parseRoute(location.hash);
    const scope = effectiveScope({
      page: route.page,
      routeTeamId: route.teamId,
      storedTeamId: readCurrentTeam(localStorage),
      teamIds: teams.map((team) => team.id),
    });
    const team = scope.teamId ? teams.find((item) => item.id === scope.teamId) ?? null : null;
    return {
      teamId: scope.teamId,
      ...(team ? { teamName: team.name, teamKey: team.key } : {}),
    };
  })();

  const searchApi = useRef<SearchApi | null>(api ?? null);
  const teamId = context.teamId;
  const runSearch = useCallback(async (query: string): Promise<CommandSpec[]> => {
    if (!searchApi.current) searchApi.current = createSearchApi();
    const response = await searchApi.current.search(query, 8);
    return searchHitCommands(response.hits, teamId);
  }, [teamId]);

  const openPalette = (): void => {
    trigger.current = typeof document === 'undefined' ? null : document.activeElement;
    setOpen((value) => !value);
  };

  useEffect(() => {
    const button = document.getElementById('shell-search');
    const show = (): void => {
      trigger.current = button;
      setOpen(true);
    };
    button?.addEventListener('click', show);
    return () => button?.removeEventListener('click', show);
  }, []);

  const restoreFocus = (): void => {
    const element = trigger.current as HTMLElement | null;
    trigger.current = null;
    if (element && typeof element.focus === 'function') element.focus({ preventScroll: true });
  };

  useHotkeys({
    palette: openPalette,
    newIssue: () => window.dispatchEvent(new CustomEvent('daex:new-issue', { detail: { teamId } })),
    search: openWorkspaceSearch,
    help: () => setHelp((value) => !value),
    inbox: () => navigate(workspaceHref('inbox')),
    projects: () => navigate('#/projects'),
    agents: () => navigate('#/agents'),
    next: () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown' })),
    previous: () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp' })),
    select: () => window.dispatchEvent(new Event('daex:select-issue')),
    save: () => window.dispatchEvent(new Event('daex:save')),
  });

  return (
    <>
      <CommandPalette
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          // 关闭后把焦点还给触发元素；真选了命令则交给目标页面接管焦点。
          if (!next) window.setTimeout(restoreFocus, 0);
        }}
        commands={buildCommands(context)}
        search={runSearch}
        onCommandRun={() => {
          trigger.current = null;
        }}
      />
      <HotkeyHelp open={help} onClose={() => setHelp(false)} />
    </>
  );
}
