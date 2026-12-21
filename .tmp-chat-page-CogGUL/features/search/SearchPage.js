/** 搜索页（原生 DOM，TAN-9835）：分组结果、键盘导航、高亮、保存搜索、点击直达。 */
import { createSearchApi } from "./api.js";
import { flatHits, groupHits, issueDetailUrl, loadSavedSearches, moveActive, saveSearch, removeSavedSearch, } from "./searchModel.js";
const GROUP_LABEL = {
    todo: '待办',
    in_progress: '进行中',
    in_review: '评审中',
    done: '已完成',
    backlog: '待排期',
    other: '其它',
};
export function mountSearchPage(host, options = {}) {
    const api = options.api ?? createSearchApi();
    const storage = options.storage ?? globalThis.localStorage;
    const navigate = options.navigate ?? ((url) => (location.hash = url));
    const doc = host.ownerDocument;
    host.innerHTML = `
    <section class="search-page" data-testid="search-page">
      <form class="search-form" role="search">
        <input class="search-input" type="search" placeholder='state:todo label:bug 登录' aria-label="搜索" />
        <button type="submit">搜索</button>
        <button type="button" class="search-save" title="保存为视图">保存</button>
      </form>
      <div class="search-saved" data-testid="search-saved"></div>
      <p class="search-status" role="status" aria-live="polite"></p>
      <div class="search-results" data-testid="search-results"></div>
    </section>
  `;
    const form = host.querySelector('.search-form');
    const input = host.querySelector('.search-input');
    const status = host.querySelector('.search-status');
    const results = host.querySelector('.search-results');
    const savedBox = host.querySelector('.search-saved');
    const saveButton = host.querySelector('.search-save');
    let hits = [];
    let active = -1;
    const renderSaved = () => {
        const saved = loadSavedSearches(storage);
        savedBox.replaceChildren(...saved.map((item) => {
            const chip = doc.createElement('span');
            chip.className = 'search-saved-chip';
            chip.dataset['id'] = item.id;
            const use = doc.createElement('button');
            use.type = 'button';
            use.textContent = item.name;
            use.addEventListener('click', () => {
                input.value = item.query;
                void run(item.query);
            });
            const del = doc.createElement('button');
            del.type = 'button';
            del.className = 'search-saved-remove';
            del.setAttribute('aria-label', `删除保存的搜索 ${item.name}`);
            del.textContent = '×';
            del.addEventListener('click', () => {
                removeSavedSearch(storage, item.id);
                renderSaved();
            });
            chip.append(use, del);
            return chip;
        }));
    };
    const renderHits = () => {
        const flat = flatHits(hits);
        results.replaceChildren();
        if (flat.length === 0) {
            results.innerHTML = '<p class="search-empty">没有匹配结果</p>';
            return;
        }
        for (const group of groupHits(hits)) {
            const section = doc.createElement('section');
            section.className = 'search-group';
            const title = doc.createElement('h3');
            title.textContent = `${GROUP_LABEL[group.key] ?? group.key} (${group.hits.length})`;
            section.append(title);
            const list = doc.createElement('ul');
            list.className = 'search-list';
            for (const hit of group.hits) {
                const index = flat.indexOf(hit);
                const item = doc.createElement('li');
                item.dataset['index'] = String(index);
                item.dataset['identifier'] = hit.identifier;
                item.className = index === active ? 'active' : '';
                item.tabIndex = -1;
                item.setAttribute('role', 'option');
                item.setAttribute('aria-selected', String(index === active));
                const link = doc.createElement('a');
                link.href = issueDetailUrl(hit.identifier);
                link.className = 'search-hit';
                // snippet 由服务端转义后加 <mark>，这里直接作为 HTML 插入
                link.innerHTML = `<strong>${hit.identifier}</strong> <span class="search-hit-title"></span>
          <span class="search-hit-snippet">${hit.snippet}</span>
          <span class="search-hit-meta">${hit.source} · ${hit.state}</span>`;
                link.querySelector('.search-hit-title').textContent = hit.title;
                link.addEventListener('click', (event) => {
                    event.preventDefault();
                    navigate(issueDetailUrl(hit.identifier));
                });
                item.append(link);
                list.append(item);
            }
            section.append(list);
            results.append(section);
        }
    };
    const run = async (query) => {
        if (!query.trim()) {
            status.textContent = '输入查询，例如 state:todo 登录';
            hits = [];
            active = -1;
            renderHits();
            return;
        }
        status.textContent = '搜索中…';
        try {
            const response = await api.search(query.trim());
            hits = response.hits;
            active = hits.length > 0 ? 0 : -1;
            status.textContent = `${response.total} 条结果 · ${response.tookMs}ms`;
            renderHits();
        }
        catch (error) {
            hits = [];
            active = -1;
            renderHits();
            status.textContent = `搜索失败：${error instanceof Error ? error.message : '未知错误'}`;
        }
    };
    const move = (delta) => {
        const flat = flatHits(hits);
        active = moveActive(active, delta, flat.length);
        renderHits();
        results.querySelector(`li[data-index="${active}"]`)?.focus();
    };
    const onKeyDown = (event) => {
        if (event.key === 'ArrowDown') {
            event.preventDefault();
            move(1);
        }
        else if (event.key === 'ArrowUp') {
            event.preventDefault();
            move(-1);
        }
        else if (event.key === 'Enter' && active >= 0) {
            const hit = flatHits(hits)[active];
            if (hit) {
                event.preventDefault();
                navigate(issueDetailUrl(hit.identifier));
            }
        }
    };
    form.addEventListener('submit', (event) => {
        event.preventDefault();
        void run(input.value);
    });
    host.addEventListener('keydown', onKeyDown);
    saveButton.addEventListener('click', () => {
        const name = doc.defaultView?.prompt?.('视图名称', input.value.slice(0, 24)) ?? input.value.slice(0, 24);
        if (!name)
            return;
        saveSearch(storage, name, input.value);
        renderSaved();
        status.textContent = `已保存视图「${name}」`;
    });
    if (options.initialQuery) {
        input.value = options.initialQuery;
        void run(options.initialQuery);
    }
    renderSaved();
    return {
        unmount() {
            host.removeEventListener('keydown', onKeyDown);
            host.replaceChildren();
        },
    };
}
//# sourceMappingURL=SearchPage.js.map