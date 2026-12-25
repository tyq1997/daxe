{{#if collapsibleSidebar}}
import { useState, type ReactNode } from 'react';
{{else}}
import type { ReactNode } from 'react';
{{/if}}
import {
  LayoutDashboard,
{{#if collapsibleSidebar}}
  PanelLeftClose,
  PanelLeftOpen,
{{/if}}
  Settings,
  Table2,
} from 'lucide-react';
{{#if collapsibleSidebar}}
import { Button } from '@/components/ui/button';
{{/if}}
import { cn } from '@/lib/utils';
import { Link, useRoute, type AdminRoute } from '@/router';

const NAV_ITEMS: Array<{ to: AdminRoute; label: string; icon: typeof LayoutDashboard }> = [
  { to: '/', label: '数据概览', icon: LayoutDashboard },
  { to: '/records', label: '业务台账', icon: Table2 },
  { to: '/settings', label: '系统设置', icon: Settings },
];

export interface AdminShellProps {
  title: string;
  children: ReactNode;
}

export function AdminShell({ title, children }: AdminShellProps) {
  const { route } = useRoute();
  {{#if collapsibleSidebar}}
  const [collapsed, setCollapsed] = useState(false);
  {{else}}
  const collapsed = false;
  {{/if}}

  const currentNav = NAV_ITEMS.find((item) => item.to === route) ?? NAV_ITEMS[0];

  return (
    <div className="flex min-h-screen max-sm:flex-col text-foreground">
      <aside
        className={cn(
          'flex shrink-0 flex-col border-r border-border bg-surface transition-[width] duration-150',
          collapsed ? 'sm:w-16' : 'sm:w-56',
        )}
      >
        <div className="flex h-16 items-center justify-between border-b border-border px-3">
          {!collapsed && <span className="truncate text-xl font-semibold"><span className="text-primary">◈ </span>{title}</span>}
          {{#if collapsibleSidebar}}
          <Button
            variant="ghost"
            size="icon"
            aria-label={collapsed ? '展开侧边栏' : '折叠侧边栏'}
            onClick={() => setCollapsed((prev) => !prev)}
          >
            {collapsed ? (
              <PanelLeftOpen className="h-4 w-4" />
            ) : (
              <PanelLeftClose className="h-4 w-4" />
            )}
          </Button>
          {{/if}}
        </div>

        <nav className="flex flex-1 sm:flex-col gap-1 p-2">
          {NAV_ITEMS.map(({ to, label, icon: Icon }) => {
            const active = route === to;
            return (
              <Link
                key={to}
                to={to}
                aria-label={label}
                className={cn(
                  'flex h-11 items-center gap-2.5 rounded-lg px-2.5 text-sm font-medium transition-colors',
                  active
                    ? 'bg-accent text-accent-foreground'
                    : 'text-muted-foreground hover:bg-muted hover:text-foreground',
                  collapsed && 'justify-center px-0',
                )}
              >
                <Icon className="h-4 w-4 shrink-0" />
                {!collapsed && <span className="truncate">{label}</span>}
              </Link>
            );
          })}
        </nav>

        <div className="hidden sm:block border-t border-border p-3 text-[11px] text-muted-foreground">
          {collapsed ? 'v0.1' : 'Daxe Studio Admin · v0.1'}
        </div>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-16 items-center justify-between border-b border-border bg-surface px-5">
          <div className="flex items-center gap-2">
            <h1 className="text-xl font-semibold">{currentNav?.label ?? '控制台'}</h1>

          </div>
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <span className="h-2 w-2 rounded-full bg-primary" />
            <span>示例数据</span>
          </div>
        </header>

        <main className="flex-1 min-w-0 p-3 sm:p-6">{children}</main>
      </div>
    </div>
  );
}
