import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadProviderRegistry } from './registry.ts';

const customProvider = {
  id: 'my-llm',
  name: 'My LLM',
  baseUrl: 'https://api.example.com/v1',
  authStyle: 'bearer',
  docsUrl: 'https://example.com/docs',
  models: [
    {
      id: 'my-model',
      name: 'My Model',
      contextWindow: 8192,
      price: { inputPerMTok: 1, outputPerMTok: 2 },
      capabilities: ['stream', 'json'],
    },
  ],
};

test('内置 catalog：12 家 provider，均有模型与文档链接', () => {
  const registry = loadProviderRegistry();
  const providers = registry.list();
  assert.equal(providers.length, 12);

  const ids = providers.map((provider) => provider.id);
  assert.deepEqual(
    [...ids].sort(),
    [
      'anthropic',
      'coze',
      'custom',
      'dashscope',
      'deepseek',
      'google',
      'minimax',
      'moonshot',
      'openai',
      'openrouter',
      'siliconflow',
      'zhipu',
    ].sort(),
  );

  for (const provider of providers) {
    assert.ok(provider.models.length >= 1, `${provider.id} 至少 1 个模型`);
    assert.match(provider.docsUrl, /^https?:\/\//, `${provider.id} 文档链接`);
    for (const model of provider.models) {
      assert.ok(model.contextWindow > 0, `${provider.id}/${model.id} contextWindow`);
      assert.ok(model.capabilities.length >= 1, `${provider.id}/${model.id} capabilities`);
      assert.ok(model.price.inputPerMTok >= 0);
      assert.ok(model.price.outputPerMTok >= 0);
    }
  }
});

test('自定义 provider 仅需配置即可加入（不改代码）', () => {
  const registry = loadProviderRegistry({ custom: [customProvider] });
  assert.equal(registry.list().length, 13);
  const added = registry.get('my-llm');
  assert.ok(added);
  assert.equal(added?.name, 'My LLM');
  assert.equal(registry.findModel('my-llm', 'my-model')?.contextWindow, 8192);
});

test('同 id 的 custom 覆盖内置配置，不产生重复', () => {
  const override = { ...customProvider, id: 'coze', name: 'Coze Override' };
  const registry = loadProviderRegistry({ custom: [override] });
  assert.equal(registry.list().length, 12);
  assert.equal(registry.get('coze')?.name, 'Coze Override');
});

test('能力反查：embedding 命中 OpenAI 的 embedding 模型', () => {
  const registry = loadProviderRegistry();
  const matched = registry.withCapability('embedding');
  assert.ok(matched.length >= 1);
  assert.ok(matched.some((item) => item.provider.id === 'openai'));
});

test('schema 完整性：缺文档链接 / 模型 id 重复会抛错', () => {
  assert.throws(() =>
    loadProviderRegistry({
      custom: [{ ...customProvider, docsUrl: 'not-a-url' }],
    }),
  );

  const duplicateModel = {
    ...customProvider,
    id: 'dup-models',
    models: [customProvider.models[0], customProvider.models[0]],
  };
  assert.throws(() => loadProviderRegistry({ custom: [duplicateModel] }), /重复模型 id/);
});

test('authStyle=header 时 authHeader 必填', () => {
  const headerWithoutName = {
    ...customProvider,
    id: 'header-no-name',
    authStyle: 'header',
  };
  assert.throws(
    () => loadProviderRegistry({ custom: [headerWithoutName] }),
    /authHeader 必填/,
  );

  const headerWithName = {
    ...customProvider,
    id: 'header-with-name',
    authStyle: 'header',
    authHeader: 'x-api-key',
  };
  const registry = loadProviderRegistry({ custom: [headerWithName] });
  assert.equal(registry.get('header-with-name')?.authHeader, 'x-api-key');
});

test('同一数组内重复 provider id 报错（不静默覆盖）', () => {
  const duplicate = { ...customProvider, id: 'dup-provider', name: 'A' };
  const duplicate2 = { ...customProvider, id: 'dup-provider', name: 'B' };
  assert.throws(
    () => loadProviderRegistry({ custom: [duplicate, duplicate2] }),
    /重复 provider id/,
  );
});

test('custom 的 docsUrl 指向仓库真实文档', () => {
  const registry = loadProviderRegistry();
  const custom = registry.get('custom');
  assert.equal(custom?.docsUrl, 'https://gitee.com/Tanyongquan/daex/blob/dev/docs/providers.md');
});
