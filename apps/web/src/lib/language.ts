const key = 'daxe.language';
type EnglishDictionary = Readonly<Record<string, string>>;

// 英文全量词典约 44 KB，仅在中英切换（en）时动态加载；中文默认界面不下载。
let english: EnglishDictionary = {};
let englishLoad: Promise<void> | null = null;

export function loadEnglish(): Promise<void> {
  if (englishLoad) return englishLoad;
  englishLoad = import('./english.ts')
    .then((module) => {
      english = module.english;
    })
    .catch((cause: unknown) => {
      // 允许下次重试（例如 chunk 网络瞬时失败后用户重新切语言）。
      englishLoad = null;
      throw cause;
    });
  return englishLoad;
}

export function language(): 'zh-CN' | 'en' {
  try { return localStorage.getItem(key) === 'en' ? 'en' : 'zh-CN'; }
  catch { return 'zh-CN'; }
}
export function saveLanguage(locale: string) {
  const next = locale === 'en' ? 'en' : 'zh-CN';
  localStorage.setItem(key, next);
  if (next === 'en') void loadEnglish().catch(() => {});
}

function translate(label: string): string {
  const value = label.trim();
  if (!/[\u4e00-\u9fff]/.test(value)) return label;
  const translated = english[value] ?? value
    .replace(/^(\d+)\s*(分钟|小时|天)前$/, (_, count: string, unit: string) =>
      count + ({ 分钟: 'm', 小时: 'h', 天: 'd' }[unit] ?? '') + ' ago')
    .replace(/^向 (.+) 发送消息…$/, 'Message $1…')
    .replace(/^工具数 (\d+)$/, '$1 tools')
    .replace(/^智能体并发负载（(.*) 路）$/, 'Agent load ($1 slots)')
    .replace(/^执行队列 \((\d+)\)$/, 'Execution queue ($1)');
  return value === translated ? label : label.replace(value, () => translated);
}
export function t(label: string): string {
  return language() === 'en' ? translate(label) : label;
}

// The shell renders HTML and the feature pages use React. Translate individual
// labels in place without replacing nodes, HTML, form values or event handlers.
const content = [
  '[translate="no"]', '[contenteditable]', 'script', 'style', 'pre', 'code', 'textarea',
  '.chat-message__body', '.chat-message__citations', '.wb-msg', '.wb-qitem-title',
  '.lw-row__title', '.lw-avatar', '.markdown-body', '.comment-body', '.issue-description',
  '.session-item__title', '.chat-page__session-title', '.sidebar-team__name', '.sidebar-team-tree__row',
  '.wb-context-bar strong[title]', '.agent-card-title', '.chat-session-title', '.project-title',
  '.wb-qitem > :last-child', '.sidebar-team__key', '.lw-home__identity-text',
  '.projects-linear-row__name strong', '.project-label-chip', '.si-stream-pre', '.si-att-name',
  '.wb-terminal', '.wb-diff', '.si-stream', '.agent-name', '.project-name',
].join(',');
const attributes = ['aria-label', 'title', 'placeholder', 'alt'];
export async function initLanguage(): Promise<() => void> {
  document.documentElement.lang = language();
  if (language() !== 'en') return () => {};
  try {
    await loadEnglish();
  } catch (cause) {
    console.error('[language] 英文词典加载失败，回退中文文案', cause);
  }
  const update = (element: Element) => {
    for (const name of attributes) {
      const value = element.getAttribute(name);
      if (!value) continue;
      const next = translate(value);
      if (next !== value) element.setAttribute(name, next);
    }
  };
  const visit = (node: Node) => {
    if (node.nodeType === 3) {
      const value = node.nodeValue;
      if (value && /[\u4e00-\u9fff]/.test(value)) {
        const next = translate(value);
        if (value !== next) node.nodeValue = next;
      }
      return;
    }
    if (node.nodeType !== 1) return;
    const el = node as Element;
    if (el.matches('textarea:not([translate="no"])')) update(el);
    if (el.matches(content)) return;
    update(el);
    for (const child of el.childNodes) visit(child);
  };
  visit(document.body);
  const observer = new window.MutationObserver(records => {
    for (const record of records) {
      const target = record.target;
      const parent = target.nodeType === 1 ? target as Element : target.parentElement;
      if (!parent?.isConnected) continue;
      if (record.type === 'attributes' && parent.matches('textarea:not([translate="no"])')) update(parent);
      if (parent.closest(content)) continue;
      if (record.type === 'attributes') update(parent);
      else if (record.type === 'characterData') visit(target);
      else for (const node of record.addedNodes) visit(node);
    }
  });
  observer.observe(document.body, { subtree: true, childList: true, characterData: true, attributeFilter: attributes });
  return () => observer.disconnect();
}
