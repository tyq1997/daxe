import assert from 'node:assert/strict';
import test from 'node:test';
import { canUndo, diffRows, resultLinks, resultSummary } from "./result-card-model.js";
const result = {
    intent: 'issue.prioritize_and_run',
    ok: true,
    steps: [
        {
            tool: 'issue.set_priority',
            ok: true,
            before: { priority: 'medium' },
            after: { priority: 'high' },
            link: '#/issues?issue=DCL-1',
        },
        {
            tool: 'run.start',
            ok: true,
            after: { runId: 'run-1', agent: 'codex' },
            link: '#/runs/run-1',
        },
    ],
    message: '已完成 2 步操作。',
    alternatives: [],
    undo: () => false,
};
test('diffRows：只保留变化字段并格式化对象', () => {
    assert.deepEqual(diffRows(result.steps[0]), [{ field: 'priority', before: 'medium', after: 'high' }]);
    assert.deepEqual(diffRows(result.steps[1]), [
        { field: 'runId', before: '—', after: 'run-1' },
        { field: 'agent', before: '—', after: 'codex' },
    ]);
});
test('resultSummary/links：成功摘要与可点击链接', () => {
    assert.equal(resultSummary(result), '已完成 2 步');
    assert.deepEqual(resultLinks(result), ['#/issues?issue=DCL-1', '#/runs/run-1']);
});
test('失败结果：摘要计数、无可用链接时为空、不可撤销', () => {
    const failed = {
        intent: 'issue.prioritize_and_run',
        ok: false,
        steps: [
            { tool: 'issue.set_priority', ok: false, error: 'issue 不存在' },
            { tool: 'run.start', ok: true, after: { runId: 'run-2' }, link: '#/runs/run-2' },
        ],
        message: '完成 1/2 步；失败：issue 不存在',
        alternatives: ['先打开一个 issue 详情再试'],
        undo: () => false,
    };
    assert.equal(resultSummary(failed), '完成 1/2 步');
    assert.deepEqual(resultLinks(failed), ['#/runs/run-2']);
    assert.equal(canUndo(failed), false);
    assert.ok(failed.alternatives.length > 0);
});
test('canUndo：可撤销结果返回 true（不执行副作用）', () => {
    const undoable = {
        ...result,
        undo: () => true,
    };
    assert.equal(canUndo(undoable), true);
});
//# sourceMappingURL=result-card-model.test.js.map