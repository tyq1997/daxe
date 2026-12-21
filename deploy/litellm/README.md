# TAN-11041 中转网关试点：LiteLLM 固定版本模板

> 所有示例密钥均为 `sk-test-*` 占位。本目录不含任何真实凭据；`.env` 与生成的密钥文件不入库。
> 本轮本机**没有 Docker**，因此 compose 未在本机运行；控制面四项验收用 pip 固定版本 `litellm==1.112.1` + 本地 mock 上游完成，详见 `docs/acceptance/TAN-11041-litellm.md`。

## 1. 固定版本

| 项 | 值 |
|---|---|
| LiteLLM 版本 | `1.112.1`（pip 固定） |
| Docker 镜像 | `ghcr.io/berriai/litellm:v1.112.1` |
| 镜像 digest | `sha256:2a7674629d3fe9307c7906a2d72488de6a875e27228fbe0332756753ec4d24b2` |
| 反代 | `nginx:1.27-alpine`（部署时同法补 pin digest） |

镜像 digest 由 GHCR registry manifest 查询得到（本轮已解析）。升级必须同时改 `docker-compose.yml` 的 tag 与 digest，禁止浮动 tag。

## 2. 部署步骤（有 Docker 的环境）

```bash
cd deploy/litellm
cp env.example .env          # 填入真实上游凭据与 master/salt key，文件权限 600
mkdir -p certs               # 放 tls.crt / tls.key，或生成自签名证书（仅测试）
docker compose config        # 校验模板
docker compose up -d
docker compose ps            # litellm healthy、nginx up
```

自签名证书（仅测试环境）：

```bash
openssl req -x509 -newkey rsa:2048 -nodes -days 30 \
  -keyout certs/tls.key -out certs/tls.crt -subj "/CN=gateway.example.invalid"
```

本机等价部署（无 Docker 时的实测路径）：

```bash
python -m venv .venv-litellm
.venv-litellm/Scripts/python -m pip install -i https://mirrors.aliyun.com/pypi/simple/ "litellm[proxy]==1.112.1"
# 用 mock 配置实测见 scripts/acceptance-tan11041.mjs
```

## 3. 四个上游与模型白名单

`config.yaml` 的 `model_list` 定义四个对外别名，即**全局白名单**：

| 别名 | 上游 | 凭据环境变量 | 备注 |
|---|---|---|---|
| `daex-openai` | OpenAI `gpt-4o` | `OPENAI_API_KEY` | `OPENAI_API_BASE` 可选 |
| `daex-anthropic` | Anthropic `claude-sonnet-4-5-20250929` | `ANTHROPIC_API_KEY` | 原生 Messages 协议 |
| `daex-deepseek` | DeepSeek `deepseek-chat` | `DEEPSEEK_API_KEY` | OpenAI 兼容端点 |
| `daex-ark` | 火山方舟 `ARK_MODEL` | `ARK_API_KEY` | OpenAI 兼容端点 |

`model_name` 未列出的模型一律被 LiteLLM 拒绝；虚拟密钥再用 `models` 做**二次白名单**，两层取交集。方舟接入点通过 `ARK_MODEL=openai/<endpoint id>` 注入，不写死在仓库。

## 4. 可撤销虚拟密钥、团队限额

管理面调用必须带 `LITELLM_MASTER_KEY`，业务请求只带生成的虚拟密钥。

```bash
# 生成团队 A 密钥：只允许两个别名，30 天预算 10 单位，每分钟 60 次
curl -sS -X POST http://127.0.0.1:4000/key/generate \
  -H "Authorization: Bearer $LITELLM_MASTER_KEY" -H 'content-type: application/json' \
  -d '{"key_alias":"team-a","team_id":"team-a",
       "models":["daex-openai","daex-deepseek"],
       "max_budget":10,"budget_duration":"30d","rpm_limit":60}'

# 团队 B：只允许 Anthropic / 方舟，预算独立
curl -sS -X POST http://127.0.0.1:4000/key/generate \
  -H "Authorization: Bearer $LITELLM_MASTER_KEY" -H 'content-type: application/json' \
  -d '{"key_alias":"team-b","team_id":"team-b",
       "models":["daex-anthropic","daex-ark"],
       "max_budget":10,"budget_duration":"30d","rpm_limit":60}'

# 撤销（立即生效，无需重启 LiteLLM）
curl -sS -X POST http://127.0.0.1:4000/key/delete \
  -H "Authorization: Bearer $LITELLM_MASTER_KEY" -H 'content-type: application/json' \
  -d '{"key_alias":"team-a"}'
```

生成的 `key` 只写进运维本地的 `keys.local.json`（权限 600，不入库）。团队级预算还可用 `/team/new` + `team_id` 统一管理；密钥级 `max_budget`/`rpm_limit` 与本模板等价。预算计数依赖模型成本：内置模型走 LiteLLM 成本表，mock/自定义模型需在 `model_info` 显式给 `input_cost_per_token`/`output_cost_per_token`。

## 5. TLS、反代与日志脱敏

- 公网只开 `443`，由 `nginx.conf` 终止 TLS 后转发到 `127.0.0.1:4000` 的 LiteLLM；管理面端口只绑回环。
- nginx `log_format a03_safe` 只记方法、URI、状态码、字节数、耗时，**不记录** `Authorization`、`x-api-key`、Cookie、请求体。
- LiteLLM 侧 `LITELLM_LOG=WARNING` + `set_verbose: false`，避免 prompt/响应/密钥进日志；密钥在 DB 中用 `LITELLM_SALT_KEY` 加密。
- `proxy_buffering off` 保证 SSE 流式逐帧到达。

## 6. 两条入网关路径

### 6.1 Daxe 入网关（走 A02 的 `model_connections`）

Daxe 不需要改代码：A02 已支持 `protocol: "openai-compatible"` 连接 + `x-daex-connection` 头。

```bash
# 必须用真实 JWT，且 scope=team 必须带合法 x-daex-team（A02 返修后的约束）
curl -sS -X POST http://127.0.0.1:3000/api/model-connections \
  -H "Authorization: Bearer <TEAM_A_JWT>" -H 'x-daex-team: team-a' \
  -H 'content-type: application/json' \
  -d '{"name":"litellm-team-a","scope":"team","protocol":"openai-compatible",
       "baseUrl":"https://gateway.example.invalid/v1",
       "credential":"sk-test-team-a-placeholder",
       "modelAliases":{"daex-openai":"daex-openai","daex-deepseek":"daex-deepseek"}}'
```

之后 `/v1/chat/completions` 带 `x-daex-connection: litellm-team-a` + `x-daex-team: team-a` + JWT；`owner_key` 由服务端从 JWT/团队头推导，客户端不能自带。注意 A02 规则：`http://` 明文只允许回环或 `DAEX_MODEL_CONNECTION_TRUSTED_HOSTS` 声明的可信主机，因此跨机必须 HTTPS。

### 6.2 CLI 入网关（OpenAI 兼容 / Anthropic 兼容）

```bash
# OpenAI 风格 CLI（含 Daxe 自己的 SDK 调用）
export OPENAI_BASE_URL=https://gateway.example.invalid/v1
export OPENAI_API_KEY=sk-test-team-a-placeholder
curl -sS "$OPENAI_BASE_URL/chat/completions" -H "Authorization: Bearer $OPENAI_API_KEY" \
  -H 'content-type: application/json' \
  -d '{"model":"daex-openai","messages":[{"role":"user","content":"ping"}]}'

# Anthropic 风格 CLI（Claude Code 等）
export ANTHROPIC_BASE_URL=https://gateway.example.invalid
export ANTHROPIC_API_KEY=sk-test-team-b-placeholder
```

Anthropic 兼容端点在固定版本模板中声明，但**本轮未用真实 Anthropic 凭据实测**，标记为未验证。

## 7. 固定版本模板与切回步骤

切回目标是「不依赖中转网关」且**不触碰生产**：

1. **Daxe 侧**：`POST /api/model-connections/<id>/disable`（或 `DELETE`）；A02 网关在连接不可用时自动回落 `provider_settings` + vault 直连。
2. **CLI 侧**：`unset OPENAI_BASE_URL OPENAI_API_KEY ANTHROPIC_BASE_URL ANTHROPIC_API_KEY`（或指向原直连端点）。
3. **凭据侧**：`POST /key/delete` 撤销所有试点虚拟密钥；保留 master key 轮换记录。
4. **网关侧**：备份 `litellm_data` 卷（含虚拟密钥/预算账本）后 `docker compose down`；恢复.compose 中上一版固定 tag+digest 再 `up` 即为版本回滚。
5. 本事项不发布生产、不访问 `43.142.98.233`、不改生产库；上述步骤均为试点环境操作。

## 8. New API 对照

同组样例的等价模板在 `new-api/`，差异与未验证项见 `new-api/README.md`。简要对照：

| 维度 | LiteLLM（本事项试点） | New API（等价模板，未部署实测） |
|---|---|---|
| 部署 | 固定镜像 + digest，或 pip 固定版本 | 固定镜像 tag + digest（本机无法解析，见说明） |
| 上游白名单 | `config.yaml` 的 `model_list` + 密钥 `models` | 渠道配置 + token 的 `models` 限制 |
| 虚拟密钥 | `/key/generate`，`/key/delete` 撤销 | `/api/token/` 创建/删除 token |
| 团队限额 | 密钥/团队 `max_budget`、`rpm_limit` | token 额度 + 用户分组额度 |
| 反代/TLS | 自带 nginx 模板 | 同样复用 nginx 模板 |
| Daxe 路径 | `openai-compatible` 连接 | 同为 OpenAI 兼容，baseUrl 换 New API |
| CLI 路径 | `OPENAI_BASE_URL` / `ANTHROPIC_BASE_URL` | `OPENAI_BASE_URL`（Anthropic 兼容随版本，未验证） |

## 9. 所需凭据与权限

- 四个上游的 API Key（只写入受控 `.env`，本仓库只有占位符）；OpenAI/方舟/DeepSeek 的 base URL 与方舟 endpoint id。
- LiteLLM `LITELLM_MASTER_KEY` / `LITELLM_SALT_KEY` 的管理权限；虚拟密钥生成/撤销权限。
- 部署机的 Docker/Compose 或 Python venv、443 端口与 TLS 证书、持久化卷写权限。
- Daxe 侧：有效 JWT + 目标团队成员身份，才能创建 `scope=team` 连接。
