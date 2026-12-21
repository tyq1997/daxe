import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { flatHits, groupHits, issueDetailUrl, loadSavedSearches, moveActive, removeSavedSearch, saveSearch, } from "./searchModel.js";
import { mountSearchPage } from "./SearchPage.js";
function hit(identifier, state) {
    return {
        issueId: `id-${identifier}`,
        identifier,
        title: `标题 ${identifier}`,
        state,
        priority: 'medium',
        updatedAt: '2026-01-01T00:00:00.000Z',
        snippet: `关于 <mark>token</mark> 的片段`,
        source: 'title',
        group: state,
        score: 0,
    };
}
function memoryStorage() {
    const map = new Map();
    return {
        getItem: (key) => map.get(key) ?? null,
        setItem: (key, value) => void map.set(key, value),
    };
}
test('分组与键盘顺序：按 state 分组，展平后上下移动循环', () => {
    const hits = [hit('A-1', 'todo'), hit('A-2', 'todo'), hit('A-3', 'done')];
    const groups = groupHits(hits);
    assert.deepEqual(groups.map((group) => group.key), ['todo', 'done']);
    assert.deepEqual(flatHits(hits).map((item) => item.identifier), ['A-1', 'A-2', 'A-3']);
    assert.equal(moveActive(0, 1, 3), 1);
    assert.equal(moveActive(2, 1, 3), 0);
    assert.equal(moveActive(0, -1, 3), 2);
    assert.equal(moveActive(0, 1, 0), -1);
});
test('保存搜索：同名覆盖、最多 20 条、可删除', () => {
    const storage = memoryStorage();
    saveSearch(storage, '我的 bug', 'state:todo label:bug');
    saveSearch(storage, '我的 bug', 'state:todo label:crash');
    const list = loadSavedSearches(storage);
    assert.equal(list.length, 1);
    assert.equal(list[0]?.query, 'state:todo label:crash');
    for (let index = 0; index < 25; index += 1)
        saveSearch(storage, `视图 ${index}`, `state:todo ${index}`);
    assert.ok(loadSavedSearches(storage).length <= 20);
    const id = loadSavedSearches(storage)[0].id;
    removeSavedSearch(storage, id);
    assert.equal(loadSavedSearches(storage).some((item) => item.id === id), false);
});
test('详情深链编码 identifier', () => {
    assert.equal(issueDetailUrl('DCL-1'), '#/issues?issue=DCL-1');
    assert.equal(issueDetailUrl('A b&c'), '#/issues?issue=A%20b%26c');
});
test('搜索页：分组渲染、高亮、键盘导航与点击直达', async () => {
    const dom = new JSDOM('<!doctype html><html><body><div id="host"></div></body></html>', {
        url: 'http://localhost/',
    });
    const host = dom.window.document.querySelector('#host');
    const navigated = [];
    const storage = memoryStorage();
    const api = {
        search: async () => ({
            hits: [hit('DCL-1', 'todo'), hit('DCL-2', 'done')],
            total: 2,
            tookMs: 3,
            groups: [],
        }),
    };
    const page = mountSearchPage(host, {
        api,
        storage: storage,
        navigate: (url) => navigated.push(url),
        initialQuery: 'token',
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    const groups = host.querySelectorAll('.search-group h3');
    assert.equal(groups.length, 2, '按 state 分为两组');
    assert.match(groups[0].textContent ?? '', /待办/);
    assert.match(host.innerHTML, /<mark>token<\/mark>/, '片段高亮保留');
    // ArrowDown 移动后回车应跳转第二条
    host.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    host.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    assert.deepEqual(navigated, ['#/issues?issue=DCL-2']);
    // 点击结果也应跳转
    const link = host.querySelector('a.search-hit');
    link.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
    assert.equal(navigated.length, 2);
    assert.match(navigated[1], /#\/issues\?issue=DCL-1/);
    page.unmount();
    assert.equal(host.innerHTML, '');
});
//# sourceMappingURL=search.test.js.map