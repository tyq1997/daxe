/**
 * 路由按需样式加载器（TAN-11227）。
 *
 * 重页面样式由 build.mjs 编译到 dist/styles/<name>.css。路由切换时与动态
 * import() 并行调用 ensureRouteStyle，样式就绪后再挂载页面，避免 FOUC。
 *
 * 约定：
 * - 已成功加载的样式命中内存 Set，立即 resolve(true)，不会重复插入 link；
 * - 同一 name 的并发调用共享同一个 Promise（单飞），只插入一个 link；
 * - 加载失败/超时 resolve(false) 而不 reject，让路由内容仍可切换；失败后清掉
 *   pending，下一次导航可重新尝试；
 * - href 相对核心样式表（或 document.baseURI）解析，兼容根路径部署、子路径
 *   部署与 file:// 离线桌面端；浅色/深色主题共用同一份变量驱动样式。
 */

export const ROUTE_STYLE_NAMES = [
  'accounts',
  'admin',
  'agents',
  'chat',
  'initiatives',
  'issue-detail',
  'knowledge',
  'onboarding',
  'patrol',
  'projects',
  'review',
  'runs',
  'settings',
  'smart-issues',
  'studio',
  'teams',
  'workbench',
  'workflow',
] as const;

export type RouteStyleName = (typeof ROUTE_STYLE_NAMES)[number];

export interface RouteStyleEnsureOptions {
  /** 单次加载等待上限；超时后 resolve(false)，默认 15s。传 0 表示不设超时。 */
  timeoutMs?: number;
  /** 测试或嵌入场景可显式指定 document。 */
  document?: Document;
}

export interface RouteStyleLoaderOptions {
  getDocument?: () => Document | null;
  timeoutMs?: number;
}

export interface RouteStyleLoader {
  ensureRouteStyle(name: RouteStyleName | string, options?: RouteStyleEnsureOptions): Promise<boolean>;
  isRouteStyleLoaded(name: string): boolean;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const STYLE_NAME_RE = /^[a-z0-9][a-z0-9-]*$/;
const CORE_LINK_SELECTOR =
  'link[data-daex-core-style], link[rel="stylesheet"][href*="/styles.css"], link[rel="stylesheet"][href^="styles.css"]';
const ROUTE_LINK_SELECTOR = 'link[data-daex-route-style]';

/** 按核心样式表所在目录解析同级的 styles/<name>.css（并继承 ?v= 构建版本参数）。 */
export function resolveRouteStyleHref(name: string, doc: Document): string | null {
  if (!STYLE_NAME_RE.test(name)) return null;
  const baseURI = doc.baseURI && doc.baseURI !== 'about:blank' ? doc.baseURI : doc.location?.href;
  const core = doc.querySelector<HTMLLinkElement>(CORE_LINK_SELECTOR);
  const coreHref = core?.getAttribute('href') ?? null;
  try {
    if (coreHref && baseURI) {
      const coreUrl = new URL(coreHref, baseURI);
      const version = coreUrl.searchParams.get('v');
      const target = new URL(`styles/${name}.css`, coreUrl);
      if (version) target.searchParams.set('v', version);
      return target.href;
    }
    if (baseURI && baseURI !== 'about:blank') {
      return new URL(`styles/${name}.css`, baseURI).href;
    }
  } catch {
    /* 无有效 baseURI（如测试里的 about:blank）：退回相对路径。 */
  }
  return `styles/${name}.css`;
}

function findByRouteName(doc: Document, name: string): HTMLLinkElement | null {
  for (const link of doc.querySelectorAll<HTMLLinkElement>(ROUTE_LINK_SELECTOR)) {
    if (link.dataset.daexRouteStyle === name) return link;
  }
  return null;
}

export function createRouteStyleLoader(options: RouteStyleLoaderOptions = {}): RouteStyleLoader {
  const loaded = new Set<string>();
  const pending = new Map<string, Promise<boolean>>();
  const getDocument =
    options.getDocument ??
    (() => (typeof document === 'undefined' ? null : document));

  function ensureRouteStyle(
    name: RouteStyleName | string,
    callOptions: RouteStyleEnsureOptions = {},
  ): Promise<boolean> {
    if (loaded.has(name)) return Promise.resolve(true);
    const inflight = pending.get(name);
    if (inflight) return inflight;

    const doc = callOptions.document ?? getDocument();
    if (!doc || !doc.head) return Promise.resolve(false);
    const href = resolveRouteStyleHref(name, doc);
    if (!href) return Promise.resolve(false);

    let link = findByRouteName(doc, name);
    if (link?.sheet) {
      loaded.add(name);
      return Promise.resolve(true);
    }
    if (!link) {
      link = doc.createElement('link');
      link.rel = 'stylesheet';
      link.setAttribute('href', href);
      link.dataset.daexRouteStyle = name;
      // 路由样式不写 media：浅色/深色由根节点 data-theme 与 CSS 变量驱动。
    }

    const timeoutMs = callOptions.timeoutMs ?? options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const linkEl = link;
    let settlePromise!: (ok: boolean) => void;
    const promise = new Promise<boolean>((resolve) => {
      settlePromise = resolve;
    });
    pending.set(name, promise);
    {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        linkEl.removeEventListener('load', onLoad);
        linkEl.removeEventListener('error', onError);
        pending.delete(name);
        if (ok) {
          loaded.add(name);
        } else if (linkEl.parentNode) {
          // 清掉失败/超时的 link，后续导航可以重新插入并重试。
          linkEl.remove();
        }
        settlePromise(ok);
      };
      const onLoad = () => finish(true);
      const onError = () => finish(false);
      linkEl.addEventListener('load', onLoad);
      linkEl.addEventListener('error', onError);
      if (timeoutMs > 0) timer = setTimeout(() => finish(false), timeoutMs);
      if (!linkEl.isConnected) doc.head.append(linkEl);
    }
    return promise;
  }

  return {
    ensureRouteStyle,
    isRouteStyleLoaded: (name: string) => loaded.has(name),
  };
}

export const routeStyleLoader = createRouteStyleLoader();
export const ensureRouteStyle = routeStyleLoader.ensureRouteStyle;
export const isRouteStyleLoaded = routeStyleLoader.isRouteStyleLoaded;
