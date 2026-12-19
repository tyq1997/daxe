import assert from 'node:assert/strict';
import test from 'node:test';
import { blockedOutputLine, blockedOutputReason, hasBlockedOutput } from './blocked-output.ts';

test('「BLOCKED: 无」这类否定回答不算阻塞', () => {
  for (const output of [
    '## 交付\n\n已提交 8baeb588，全部测试通过。\n\nBLOCKED: 无。',
    '完成。\n\n**BLOCKED:** 无',
    '阻塞：无',
    'BLOCKED: none',
    'BLOCKED: N/A',
    '- BLOCKED：暂无',
    'BLOCKED:',
  ]) {
    assert.equal(hasBlockedOutput(output), false, `不应判成阻塞：${JSON.stringify(output)}`);
  }
});

test('真实阻塞原因仍被识别', () => {
  assert.equal(blockedOutputLine('已完成。\nBLOCKED: 缺少管理员权限，不能安装依赖'), 'BLOCKED: 缺少管理员权限，不能安装依赖');
  assert.equal(blockedOutputLine('阻塞：需要用户确认目标分支后再继续'), '阻塞：需要用户确认目标分支后再继续');
  assert.equal(hasBlockedOutput('- BLOCKED: 缺少上下文，无法确认需求'), true);
});

test('正文里出现「阻塞」但不以声明开头时不误判', () => {
  const output = '  - `engine.ts`：先 pull 后 push、冲突阻塞、resolveConflict、failed()/retry()。\n其余测试通过。';
  assert.equal(hasBlockedOutput(output), false);
});

test('TAN-11199：只提取声明后的原因文本，供归因摘要复用', () => {
  assert.equal(blockedOutputReason('已完成。\nBLOCKED: 429 Too Many Requests'), '429 Too Many Requests');
  assert.equal(blockedOutputReason('**阻塞：** 缺少 API key'), '缺少 API key');
  assert.equal(blockedOutputReason('BLOCKED: 无。'), undefined);
  assert.equal(blockedOutputReason('普通正文'), undefined);
});
