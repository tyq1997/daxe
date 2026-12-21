import assert from 'node:assert/strict';
import test from 'node:test';
import { adaptK2Hits } from "./api.js";
import { citationLocation, pickVisibleActive, citationSnippet, indexProgress, isRetryable, sourceName, STATUS_LABEL, uploadSummary, validateUpload, } from "./logic.js";
import { permissionHint, visibleCollections } from "./scope.js";
test('上传校验：白名单 + 20MB，给可读错误', () => {
    assert.equal(validateUpload({ name: '手册.MD', size: 1024 }), null);
    assert.match(validateUpload({ name: 'evil.exe', size: 10 }) ?? '', /不支持的文件类型/);
    assert.match(validateUpload({ name: 'noext', size: 10 }) ?? '', /无扩展名/);
    assert.match(validateUpload({ name: 'big.pdf', size: 21 * 1024 * 1024 }) ?? '', /20 MB/);
});
test('索引进度：indexed/unsupported 计入已完成，failed 仍待处理', () => {
    assert.deepEqual(indexProgress([]), { done: 0, total: 0, percent: 0 });
    assert.deepEqual(indexProgress([{ status: 'indexed' }, { status: 'unsupported' }, { status: 'failed' }, { status: 'pending' }]), { done: 2, total: 4, percent: 50 });
    assert.equal(isRetryable({ status: 'failed' }), true);
    assert.equal(isRetryable({ status: 'indexed' }), false);
    assert.equal(STATUS_LABEL.indexed, '已索引');
});
test('引用片段：长文本按命中词截取并加省略号', () => {
    const body = `${'前'.repeat(100)}回滚演练：先停流量再回滚版本。${'后'.repeat(200)}`;
    const snippet = citationSnippet(body, '回滚演练', 80);
    assert.ok(snippet.includes('回滚演练'));
    assert.ok(snippet.length <= 82);
    assert.ok(snippet.startsWith('…'));
    assert.equal(citationSnippet('短文本', 'q'), '短文本');
});
test('上传汇总与文件名提取', () => {
    assert.deepEqual(uploadSummary([{ ok: true }, { ok: true }, { ok: false }]), { ok: 2, failed: 1 });
    assert.equal(sourceName('C:\\kb\\运维手册.md'), '运维手册.md');
    assert.equal(sourceName('/kb/a/b.pdf'), 'b.pdf');
});
test('范围可见性：无权限集合不可见（个人/团队/项目）', () => {
    const collections = [
        { id: 'p1', name: '私人笔记', scope: 'personal' },
        { id: 't1', name: '团队手册', scope: 'team' },
        { id: 'j1', name: '项目 A', scope: 'project', projectId: 'proj-a' },
        { id: 'j2', name: '项目 B', scope: 'project', projectId: 'proj-b' },
    ];
    assert.deepEqual(visibleCollections(collections, { allowedScopes: ['team'] }).map((item) => item.id), ['t1']);
    assert.deepEqual(visibleCollections(collections, { projectIds: ['proj-a'] }).map((item) => item.id), ['p1', 't1', 'j1']);
    assert.equal(permissionHint('project', { allowedScopes: ['personal', 'team'] }), '当前账号没有项目知识库权限');
    assert.equal(permissionHint('team', { allowedScopes: ['team'] }), '');
});
test('pickVisibleActive：active 只从可见集合取，不可见时回退并重置', () => {
    const visible = [{ id: 'a' }, { id: 'b' }];
    assert.deepEqual(pickVisibleActive(visible, 'b'), { active: { id: 'b' }, nextActiveId: 'b' });
    // 无权限的集合（不在 visible）不能被选中
    assert.deepEqual(pickVisibleActive(visible, 'hidden'), {
        active: { id: 'a' },
        nextActiveId: 'a',
    });
    // 没有可见集合时清空
    assert.deepEqual(pickVisibleActive([], 'a'), { active: null, nextActiveId: null });
});
test('citationLocation：文件 · 第 N 页 · 偏移 M，缺省项省略', () => {
    assert.equal(citationLocation({ sourcePath: '/kb/docs/design.md', page: 3, charOffset: 128 }), 'design.md · 第 3 页 · 偏移 128');
    assert.equal(citationLocation({ sourcePath: 'a/b/notes.md' }), 'notes.md');
    assert.equal(citationLocation({ title: 'untitled', charOffset: 7 }), 'untitled · 偏移 7');
});
test('K2 响应适配：text→body、citation 展开 sourcePath/page/charOffset、score→rank', () => {
    // 真实 K2 响应 fixture（字段与 server routes.ts 对齐）
    const fixture = {
        collectionId: 'c1',
        query: 'token 过期',
        mode: 'hybrid',
        total: 1,
        hits: [
            {
                chunkId: 'chunk-9',
                documentId: 'doc-2',
                text: 'refresh token 过期后需要重新登录',
                bm25: 3.2,
                vector: 0.81,
                score: 0.042,
                citation: {
                    chunkId: 'chunk-9',
                    documentId: 'doc-2',
                    sourcePath: '/docs/auth/refresh.md',
                    title: 'Refresh Token 设计',
                    page: 2,
                    charOffset: 128,
                    snippet: 'refresh token 过期后…',
                },
            },
        ],
    };
    const hits = adaptK2Hits(fixture.hits);
    assert.equal(hits.length, 1);
    const hit = hits[0];
    assert.equal(hit.body, 'refresh token 过期后需要重新登录', 'text 必须映射到 body');
    assert.equal(hit.title, 'Refresh Token 设计');
    assert.equal(hit.sourcePath, '/docs/auth/refresh.md');
    assert.equal(hit.page, 2);
    assert.equal(hit.charOffset, 128);
    assert.equal(hit.rank, 0.042, 'score 优先作为 rank');
    assert.equal(hit.bm25, 3.2);
    assert.equal(hit.vector, 0.81);
    // citation 缺失时退回 documentId，不应抛错
    const fallback = adaptK2Hits([{ chunkId: 'c', documentId: 'doc-x', text: 'plain' }]);
    assert.equal(fallback[0]?.title, 'doc-x');
    assert.equal(fallback[0]?.rank, 0);
    assert.equal(fallback[0]?.page, undefined);
});
//# sourceMappingURL=kb.test.js.map