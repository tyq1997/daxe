# `/settings/providers` · API Key 设置页（TAN-9862）

路由：`http://127.0.0.1:5180/#/settings/providers`（`main.ts` 的 hash 路由挂载；侧栏 Settings 直达）。

## 架构

```
浏览器  ──同源 /api/*──▶  Fastify(5181)  ──▶  @daex/core 注册表（12 家 provider）
                                   ├─▶  secret_keys（M4-2 保险库，只回 masked/last4）
                                   └─▶  provider_settings（默认标记 / 模型 / 备注 / 最近测试）
                                   └─▶  服务端代理 GET {baseUrl}/models（测试连接）
```

- 浏览器**不直连**厂商：避免 CORS 与页面上下文泄露 Key。
- provider 元数据来自 `@daex/core` 的 `loadProviderRegistry()`（与 TAN-9860 同源）。
- 列表读服务端：刷新后掩码、状态、延迟、默认标记全部恢复。

## 文件

| 文件 | 作用 |
|---|---|
| `index.ts` | 渲染 + `mountProviderSettings(root)`：分组卡片、搜索（只重绘列表，不丢焦点）、添加/替换、测试、设默认、删除确认 |
| `api.ts` | 同源 `/api/providers`、`/api/keys` 封装 + 前端轻校验 |
| `types.ts` | 服务端视图类型 |
| `settings.test.mts` | 7 个单测（校验、过滤、渲染、同源调用、错误映射、挂载约束） |
| `README.md` | 本文件 |

服务端：`apps/server/src/modules/providers/{routes,probe,settingsStore}.ts`，迁移 `drizzle/0003_provider_settings.sql`。

## 验收对应

1. 测试成功显示延迟与模型名 → `POST /api/providers/:id/test` 返回 `{ok,latencyMs,model}`，卡片用 `kv-test-ok` 展示。
2. 错误 Key 显示 401 可读提示且不泄露 → 服务端 `describeStatus(401)` 文案 + 只回 `masked`；单测断言响应不含明文。
3. 保存后刷新仍显示掩码与状态 → 列表读 `secret_keys.masked` + `provider_settings.status`。

## 安全

- 明文只在 `POST /api/keys` 请求体出现一次；列表/详情只有掩码。
- 删除 provider 会清掉其全部密钥（保险库写审计）与设置。
- `baseUrl` 支持覆盖，但只用于服务端出站请求。

## 本地验收

```bash
corpack pnpm verify                      # typecheck + lint + test + build
node apps/server/src/modules/providers/providers.test.ts
node apps/web/src/features/settings/providers/settings.test.mts
# 起服务后打开 http://127.0.0.1:5180/#/settings/providers
```