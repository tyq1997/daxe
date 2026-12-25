import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';

/**
 * Daxe Studio 自定义路由与空白页面创建管理（持久化于 `<workspacePath>/.daxe/studio-routes.json`）。
 */

export const StudioCustomRouteSchema = z.object({
  path: z.string().trim().min(1).max(200),
  title: z.string().trim().min(1).max(80),
  filePath: z.string().trim().max(260).optional(),
  isBlank: z.boolean().default(true),
  createdAt: z.string(),
});
export type StudioCustomRoute = z.infer<typeof StudioCustomRouteSchema>;

export const StudioCreateRouteBodySchema = z.object({
  path: z.string().trim().min(1).max(200),
  title: z.string().trim().max(80).optional(),
});
export type StudioCreateRouteBody = z.infer<typeof StudioCreateRouteBodySchema>;

interface StudioRoutesStore {
  version: number;
  routes: StudioCustomRoute[];
}

const ROUTES_STORE_REL = join('.daxe', 'studio-routes.json');

export function normalizeStudioRoutePath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '/';
  if (trimmed.startsWith('#/')) {
    const sub = trimmed.slice(1).split('?')[0] ?? '/';
    const clean = sub.replace(/\/{2,}/g, '/');
    return `/#${clean.length > 1 ? clean.replace(/\/+$/, '') : clean}`;
  }
  if (trimmed.startsWith('/#/')) {
    const sub = trimmed.slice(2).split('?')[0] ?? '/';
    const clean = sub.replace(/\/{2,}/g, '/');
    return `/#${clean.length > 1 ? clean.replace(/\/+$/, '') : clean}`;
  }
  const withoutQuery = trimmed.split('?')[0] ?? '/';
  const withLead = withoutQuery.startsWith('/') ? withoutQuery : `/${withoutQuery}`;
  const collapsed = withLead.replace(/\/{2,}/g, '/');
  return collapsed.length > 1 ? collapsed.replace(/\/+$/, '') : collapsed;
}

function slugForRoute(routePath: string): string {
  const core = routePath.replace(/^\/#/, '').replace(/^\/+/, '').replace(/\/+$/, '');
  const safe = core
    .toLowerCase()
    .replace(/[^a-z0-9/_-]+/g, '-')
    .replace(/\//g, '-')
    .replace(/^-+|-+$/g, '');
  return safe || 'blank';
}

function toPascalName(slug: string): string {
  const parts = slug.split(/[-_]+/).filter(Boolean);
  const joined = parts.map((p) => p.charAt(0).toUpperCase() + p.slice(1)).join('');
  return /^[A-Za-z]/.test(joined) ? joined : `Page${joined}`;
}

function defaultTitleForRoute(routePath: string): string {
  const seg = routePath.replace(/^\/#/, '').split('/').filter(Boolean).at(-1);
  if (!seg) return '空白页';
  return seg.replace(/[-_]+/g, ' ').replace(/\b[a-z]/g, (c) => c.toUpperCase());
}

function readStore(workspacePath: string): StudioRoutesStore {
  const storePath = join(workspacePath, ROUTES_STORE_REL);
  if (!existsSync(storePath)) return { version: 1, routes: [] };
  try {
    const raw = JSON.parse(readFileSync(storePath, 'utf8')) as Partial<StudioRoutesStore>;
    const routes = Array.isArray(raw.routes)
      ? raw.routes
          .map((item) => StudioCustomRouteSchema.safeParse(item))
          .filter((r) => r.success)
          .map((r) => r.data)
      : [];
    return { version: 1, routes };
  } catch {
    return { version: 1, routes: [] };
  }
}

function writeStore(workspacePath: string, store: StudioRoutesStore): void {
  const storePath = join(workspacePath, ROUTES_STORE_REL);
  mkdirSync(dirname(storePath), { recursive: true });
  writeFileSync(storePath, `${JSON.stringify(store, null, 2)}\n`, 'utf8');
}

function createBlankPageFile(workspacePath: string, routePath: string, title: string): string | undefined {
  const slug = slugForRoute(routePath);
  const srcDir = join(workspacePath, 'src');
  const hasTsConfig = existsSync(join(workspacePath, 'tsconfig.json'));
  const hasReact =
    existsSync(join(srcDir, 'App.tsx')) ||
    existsSync(join(srcDir, 'App.jsx')) ||
    existsSync(join(srcDir, 'pages'));

  if (existsSync(srcDir) && hasReact) {
    const compName = `${toPascalName(slug)}Page`;
    const ext = hasTsConfig ? 'tsx' : 'jsx';
    const relPath = `src/pages/${compName}.${ext}`;
    const absPath = join(workspacePath, relPath);
    if (!existsSync(absPath)) {
      mkdirSync(dirname(absPath), { recursive: true });
      const content = [
        `export function ${compName}() {`,
        `  return (`,
        `    <main className="min-h-screen w-full bg-white" data-route="${routePath}" aria-label="${title.replace(/"/g, '&quot;')}">`,
        `      {/* 空白页面：可直接在右侧预览点选或让左侧 AI 填充内容 */}`,
        `    </main>`,
        `  );`,
        `}`,
        '',
        `export default ${compName};`,
        '',
      ].join('\n');
      writeFileSync(absPath, content, 'utf8');
    }
    return relPath;
  }

  if (existsSync(srcDir)) {
    const relPath = `src/pages/${slug}.html`;
    const absPath = join(workspacePath, relPath);
    if (!existsSync(absPath)) {
      mkdirSync(dirname(absPath), { recursive: true });
      const content = [
        '<!doctype html>',
        '<html lang="zh-CN">',
        '<head>',
        '  <meta charset="UTF-8" />',
        '  <meta name="viewport" content="width=device-width, initial-scale=1.0" />',
        `  <title>${title.replace(/</g, '&lt;')}</title>`,
        '</head>',
        `<body style="margin:0;min-height:100vh;background:#ffffff;" data-route="${routePath}">`,
        '</body>',
        '</html>',
        '',
      ].join('\n');
      writeFileSync(absPath, content, 'utf8');
    }
    return relPath;
  }

  return undefined;
}

export function listStudioCustomRoutes(workspacePath: string): StudioCustomRoute[] {
  return readStore(workspacePath).routes;
}

export function createStudioBlankRoute(
  workspacePath: string,
  input: StudioCreateRouteBody,
): { route: StudioCustomRoute; routes: StudioCustomRoute[] } {
  const path = normalizeStudioRoutePath(input.path);
  const title = input.title?.trim() || defaultTitleForRoute(path);
  const store = readStore(workspacePath);
  const existing = store.routes.find((r) => r.path.toLowerCase() === path.toLowerCase());
  if (existing) {
    return { route: existing, routes: store.routes };
  }
  const filePath = createBlankPageFile(workspacePath, path, title);
  const created: StudioCustomRoute = {
    path,
    title,
    ...(filePath ? { filePath } : {}),
    isBlank: true,
    createdAt: new Date().toISOString(),
  };
  const nextRoutes = [...store.routes, created];
  writeStore(workspacePath, { version: 1, routes: nextRoutes });
  return { route: created, routes: nextRoutes };
}

export function deleteStudioCustomRoute(workspacePath: string, routePath: string): StudioCustomRoute[] {
  const target = normalizeStudioRoutePath(routePath).toLowerCase();
  const store = readStore(workspacePath);
  const nextRoutes = store.routes.filter((r) => r.path.toLowerCase() !== target);
  writeStore(workspacePath, { version: 1, routes: nextRoutes });
  return nextRoutes;
}
