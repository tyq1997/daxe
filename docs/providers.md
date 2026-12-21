# 模型 Provider 注册表

> 数据源：`packages/core/src/provider/catalog.json`；Schema 与加载逻辑：`packages/core/src/provider/registry.ts`。
> 新增厂商**只改配置**，不改核心代码。

## 1. 内置 12 家

| id | 名称 | baseUrl | 鉴权 | 文档 |
| --- | --- | --- | --- | --- |
| `openai` | OpenAI | `https://api.openai.com/v1` | Bearer | <https://platform.openai.com/docs> |
| `anthropic` | Anthropic | `https://api.anthropic.com/v1` | `x-api-key` | <https://docs.anthropic.com> |
| `google` | Google Gemini | `https://generativelanguage.googleapis.com/v1beta` | `x-goog-api-key` | <https://ai.google.dev/gemini-api/docs> |
| `deepseek` | DeepSeek | `https://api.deepseek.com/v1` | Bearer | <https://api-docs.deepseek.com> |
| `dashscope` | 阿里云百炼 | `https://dashscope.aliyuncs.com/compatible-mode/v1` | Bearer | <https://help.aliyun.com/zh/model-studio> |
| `zhipu` | 智谱 GLM | `https://open.bigmodel.cn/api/paas/v4` | Bearer | <https://open.bigmodel.cn/dev/api> |
| `moonshot` | Moonshot（Kimi） | `https://api.moonshot.cn/v1` | Bearer | <https://platform.moonshot.cn/docs> |
| `minimax` | MiniMax | `https://api.minimax.chat/v1` | Bearer | <https://platform.minimaxi.com/document> |
| `openrouter` | OpenRouter | `https://openrouter.ai/api/v1` | Bearer | <https://openrouter.ai/docs> |
| `siliconflow` | 硅基流动 | `https://api.siliconflow.cn/v1` | Bearer | <https://docs.siliconflow.cn> |
| `coze` | Coze（扣子） | `https://api.coze.cn/v3` | Bearer | <https://www.coze.cn/docs> |
| `custom` | 自定义 | 由使用方注入 | Bearer | 见 §3 |

## 2. 数据结构

```jsonc
{
  "id": "deepseek",              // 小写字母/数字/中划线，全局唯一
  "name": "DeepSeek",
  "baseUrl": "https://api.deepseek.com/v1",
  "authStyle": "bearer",          // bearer | header | query | none
  "authHeader": "x-api-key",      // authStyle=header 时必填
  "docsUrl": "https://api-docs.deepseek.com",
  "rateLimit": { "rpm": 600, "tpm": 1000000 },  // 可选
  "models": [
    {
      "id": "deepseek-chat",
      "name": "DeepSeek Chat",
      "contextWindow": 65536,
      "maxOutputTokens": 8192,     // 可选
      "price": { "inputPerMTok": 0.27, "outputPerMTok": 1.1 },
      "capabilities": ["stream", "tools", "json"]
    }
  ]
}
```

- `price` 单位：**美元 / 百万 token**（本地展示时再换算）。
- `capabilities` 取值：`stream` / `tools` / `vision` / `json` / `embedding`，每个模型至少 1 个。
- 校验规则（`catalogSchema`）：
  - provider `id` 唯一（**同一数组内重复直接报错**；跨来源覆盖只允许 内建 ← remote ← custom 的显式覆盖）；
  - 每个 provider 至少 1 个模型，模型 `id` 在 provider 内唯一；
  - `baseUrl` / `docsUrl` 必须是合法 URL（`custom` 的 baseUrl 允许空串）；
  - `authStyle=header` 时 `authHeader` 必填（superRefine 校验，有单测覆盖）；
  - 必填字段缺失、价格/上下文窗口非法会直接抛错。
- 构建：`pnpm build` 会把 `catalog.json` 复制到 `packages/core/dist/provider/`，生产产物不依赖 `src` 回退。

## 3. 新增自定义 Provider（仅配置）

`loadProviderRegistry({ custom })` 接收数组或 `{ providers: [...] }`，合并顺序：
**内置 catalog → 远程覆盖（remote）→ 本地自定义（custom）**，同 `id` 后者覆盖前者。

```ts
import { loadProviderRegistry } from '@daex/core';

const registry = loadProviderRegistry({
  custom: [
    {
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
          capabilities: ['stream'],
        },
      ],
    },
  ],
});
```

本地配置文件（例如 `~/.daex/providers.local.json`）可直接把同一结构传给 `custom`，
核心代码与内置 catalog 都不需要改。

### 远程覆盖

`remote` 与 `custom` 结构相同；用于从服务端下发最新的模型目录（新模型/改价），
客户端只需把远端 JSON 传给 `loadProviderRegistry({ remote })`。断网时继续用内置 catalog。

## 4. 查询 API

```ts
registry.list();                    // 全部 provider
registry.get('deepseek');           // 单个
registry.models('deepseek');        // 模型列表
registry.findModel('deepseek', 'deepseek-chat');
registry.withCapability('vision');  // 能力反查
```
