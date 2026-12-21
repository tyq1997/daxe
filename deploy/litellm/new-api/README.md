# TAN-11041 New API 替代路径

固定 New API v1.0.0-rc.52 和官方镜像摘要。该版本的 Linux 程序已在隔离 WSL 环境完成两账号、模型白名单、无效密钥、额度和撤销验收。模型响应由本地模拟上游提供，Compose 部署尚未实跑。

## 1. 固定版本与部署

```bash
# 在可访问 Docker Hub 的部署机
docker buildx imagetools inspect calciumion/new-api:v1.0.0-rc.52
cd deploy/litellm/new-api
cp env.example .env          # 填入真实凭据，权限 600
docker compose up -d
```

## 2. 四个上游与白名单对照

New API 的上游以「渠道」形式在管理页/API 配置，不写 YAML。四个上游对齐同一组占位：

| 上游 | New API 渠道类型 | base URL | 凭据占位 |
|---|---|---|---|
| OpenAI | OpenAI | `https://api.openai.com/v1` | `sk-test-openai-placeholder` |
| Anthropic | Anthropic | 官方默认 | `sk-test-anthropic-placeholder` |
| DeepSeek | OpenAI 兼容 | `https://api.deepseek.com/v1` | `sk-test-deepseek-placeholder` |
| 火山方舟 | OpenAI 兼容 | `https://ark.cn-beijing.volces.com/api/v3` | `sk-test-ark-placeholder`，模型取 `ARK_MODEL` |

白名单差异：LiteLLM 在 `config.yaml` 的 `model_list` 与密钥 `models` 两层限制；New API 由渠道模型列表 + token 的模型限制实现，属于不同控制面，已验证两套账号与独立令牌的模型隔离。

## 3. 可撤销 token / 团队限额对照

```bash
# New API：创建 token（替代 /key/generate），额度与模型限制在请求体里
curl -sS -X POST http://127.0.0.1:3000/api/token/ \
  -H "Authorization: Bearer $NEW_API_DASHBOARD_TOKEN" -H "New-Api-User: $NEW_API_USER_ID" -H 'content-type: application/json' \
  -d '{"name":"team-a","model_limits_enabled":true,"model_limits":"daex-openai,daex-deepseek",
       "remain_quota":100000,"expired_time":0}'

# 撤销（替代 /key/delete）
curl -sS -X DELETE http://127.0.0.1:3000/api/token/<TOKEN_ID> \
  -H "Authorization: Bearer $NEW_API_DASHBOARD_TOKEN" -H "New-Api-User: $NEW_API_USER_ID"
```

LiteLLM 的 `max_budget`/`rpm_limit` 与 New API 的 `remain_quota`/分组额度不是同一套语义；两边已分别验证拒绝超额和其他身份仍可调用。New API 证据覆盖令牌额度，LiteLLM 证据同时覆盖团队额度。

## 4. 两条入网关路径（同组样例）

- **Daxe 入网关**：连接 `protocol: "openai-compatible"`，`baseUrl: "https://newapi.example.invalid/v1"`，`credential: "sk-test-team-a-placeholder"`，`modelAliases` 同 LiteLLM 样例。Daxe 侧无需改代码。
- **CLI 入网关**：`export OPENAI_BASE_URL=https://newapi.example.invalid/v1` + `OPENAI_API_KEY=sk-test-team-a-placeholder`。Anthropic 风格 `ANTHROPIC_BASE_URL` 兼容随 New API 版本变化，**未验证**。

TLS/反代直接复用上级 `nginx.conf`，把 `proxy_pass` 改成 `http://new-api:3000`；日志脱敏规则不变。

## 5. 与本轮 LiteLLM 试点的差异与未验证项

1. 隔离回归已通过账号隔离、无效密钥、禁用模型、超额和撤销，生产 Compose 与真实厂商路径待验证。
2. registry 回读确认了固定版本镜像摘要，并校验了实测使用的镜像程序层。
3. New API 的额度层级为实际测试令牌。它的额度单位需要按部署配置和模型价格校准。
4. Anthropic 兼容端点在 New API 上是否可用随版本变化，未验证。
5. 本目录所有凭据均为 `sk-test-*` 占位；未访问生产、未读取生产 `.env`。
