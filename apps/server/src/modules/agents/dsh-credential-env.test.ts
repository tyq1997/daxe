import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { applyInheritedDshEnv, dshCredentialPath, inheritedDshEnv, parseDshCredentialRefs } from './dsh-credential-env.ts';

const sample = `version: 1
records:
  - id: abc
    kind: grant
    payload:
      secret: totally-not-an-env-var
refs:
  # 火山方舟（Volcengine Ark）—— DeepSeek-V4.1-Flash
  ARK_API_KEY: ark-abc-123
  DEEPSEEK_API_KEY: "sk-quoted-456"
history:
  ARK_API_KEY: should-not-be-read
`;

test('只解析 refs 段里的 KEY: value，忽略其它段与注释', () => {
  const refs = parseDshCredentialRefs(sample);
  assert.deepEqual(refs, { ARK_API_KEY: 'ark-abc-123', DEEPSEEK_API_KEY: 'sk-quoted-456' });
  assert.equal(refs['ARK_API_KEY'], 'ark-abc-123', '不应被 history 段覆盖');
});

test('只补缺失的变量，已有的一律不覆盖', () => {
  const dir = mkdtempSync(join(tmpdir(), 'daxe-dshcred-'));
  const path = join(dir, '.credentials.yaml');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path, sample, 'utf8');
  try {
    // 已有 ARK_API_KEY：应保留原值，只补 DEEPSEEK_API_KEY。
    const target: NodeJS.ProcessEnv = { ARK_API_KEY: 'from-daxe-settings' };
    const patch = inheritedDshEnv(target, path);
    assert.deepEqual(patch, { DEEPSEEK_API_KEY: 'sk-quoted-456' });
    assert.equal(target['ARK_API_KEY'], 'from-daxe-settings');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('文件不存在或内容异常时静默返回空，不影响启动', () => {
  assert.deepEqual(inheritedDshEnv({}, join(tmpdir(), 'definitely-missing-dsh', '.credentials.yaml')), {});
  assert.deepEqual(parseDshCredentialRefs('refs: [broken'), {});
});

test('applyInheritedDshEnv 就地补齐并返回补了哪些', () => {
  const dir = mkdtempSync(join(tmpdir(), 'daxe-dshcred2-'));
  const path = join(dir, '.credentials.yaml');
  writeFileSync(path, sample, 'utf8');
  const target: NodeJS.ProcessEnv = { DSH_HOME: dir };
  try {
    const applied = applyInheritedDshEnv(target);
    assert.deepEqual(applied.sort(), ['ARK_API_KEY', 'DEEPSEEK_API_KEY']);
    assert.equal(target['ARK_API_KEY'], 'ark-abc-123');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('凭据路径优先 DSH_HOME', () => {
  assert.equal(dshCredentialPath({ DSH_HOME: 'D:\\custom-dsh' }), join('D:\\custom-dsh', '.credentials.yaml'));
});
