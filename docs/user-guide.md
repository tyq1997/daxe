# daxe 用户指南（v0.1.0）

本指南面向「第一次把 daxe 跑起来」的使用者。安装与命令速查见 [README](../README.md)。

## 1. 前置条件

| 项       | 要求                        | 检查                                  |
| -------- | --------------------------- | ------------------------------------- |
| Node     | ≥ 22.13                     | `node -v`                             |
| pnpm     | 10.x                        | `pnpm -v`（没有就 `corepack enable`） |
| 操作系统 | Windows 10+/macOS 13+/Linux | —                                     |
| 浏览器   | Chrome / Edge 最新版        | 需要 `localStorage` 与 SSE            |

不需要 PostgreSQL/Redis/Docker：数据在本地 SQLite。

## 2. 安装与首次启动

```bash
git clone https://gitee.com/Tanyongquan/daex.git
cd daex
corepack enable
pnpm install --frozen-lockfile
pnpm db:migrate        # 建表（也可跳过，首次启动自动迁移）
pnpm db:seed           # 可选：演示团队 team-daex / 8 条 issue（写入 .data/daex.db）
AUTH_TOKEN=dev-token pnpm dev
```

看到下面两行说明成功：

```text
[daex] web  http://127.0.0.1:5180
[daex] api  http://127.0.0.1:5181
```

浏览器打开 <http://127.0.0.1:5180>。

> Windows PowerShell 写法：`$env:AUTH_TOKEN = 'dev-token'; pnpm dev`（`VAR=值 命令` 只在 bash 可用）。

### 实测记录（seed → dev → 建 issue）

```text
pnpm db:migrate   → 已应用 .data/daex.db
pnpm db:seed      → issues=8 states=6 priorities=4
pnpm dev          → web 5180 / api 5181
POST /api/issues {teamId:"team-daex"} → 201 {"identifier":"DCL-9", ...}
```

左侧栏 `Settings` 进入 Provider 设置页（`/#/settings/providers`）。

## 3. 第一次配置 Key

1. 设置页顶部「访问令牌」填 `AUTH_TOKEN` 的值（例如 `dev-token`），点「保存令牌」。
   - 令牌存在浏览器 `localStorage['daex.token']`，只发给同源 `/api/*`。
2. 选择 provider（OpenAI / DeepSeek / Anthropic / … / 自定义），点「添加 Key」。
3. 填 **API Key**；`Base URL 覆盖` 与 `默认模型` 按需填；点「保存」。
   - 保存会先做一次服务端连通性测试，失败也可保存（状态显示「失败」+ 可读原因）。
4. 卡片右上显示 `可用 · 210ms`，Key 只显示掩码（如 `sk-a…3456`）。
5. 刷新页面：掩码、状态、延迟、默认标记都会从服务端恢复。

> 明文 Key 只出现一次（提交给保险库）；本地数据库存的是 AES-256-GCM 密文，主密钥在 `~/.daex/master.key`。

### 官方 MCP 连接

左侧栏「MCP 连接」（`/#/settings/connection`）用于授权桌面客户端：

1. 选择客户端、本机或远程地址、读取/写入权限，点「授权并生成配置」。
2. 复制 `mcpServers` 配置到客户端，并将一次性凭据保存到客户端环境变量；不要提交到仓库。
3. 页面重启后会从服务端恢复连接列表、端点和权限。桌面端凭据由 OS 安全存储保存；浏览器刷新后需重新授权。
4. 「撤销授权」会立即吊销服务端凭据，旧令牌下一次请求即被拒绝。

远程地址要求 HTTPS，且服务端必须开启 `DAEX_MCP_REMOTE_ENABLED=1`。部署与回滚见 [部署说明](../deploy/README.md)。

### 常见错误

| 提示                        | 原因                                 | 处理                           |
| --------------------------- | ------------------------------------ | ------------------------------ |
| `401：缺少或错误的访问令牌` | 页面令牌没填或与 `AUTH_TOKEN` 不一致 | 重填令牌后刷新                 |
| `Key 无效或已过期（401）`   | Key 错/被吊销                        | 到厂商控制台重新生成           |
| `触发限流或配额不足（429）` | 余额或 RPM 限制                      | 充值或稍后重试                 |
| `连接超时（>10s）`          | 服务器出网被拦                       | 检查代理/防火墙，或换 Base URL |

## 4. 任务（Issue）

界面外也可以直接用 API：

```bash
TOKEN=dev-token
# 新建（team-daex 是 seed 的团队）
curl -s -X POST http://127.0.0.1:5181/api/issues \
  -H "x-daex-token: $TOKEN" -H 'content-type: application/json' \
  -d '{"teamId":"team-daex","title":"写用户指南","priority":"high"}'

# 列表（cursor 分页）
curl -s 'http://127.0.0.1:5181/api/issues?limit=20' -H "x-daex-token: $TOKEN"

# 修改（必须带当前 version，冲突返回 409 + currentVersion）
curl -s -X PATCH http://127.0.0.1:5181/api/issues/<id> \
  -H "x-daex-token: $TOKEN" -H 'content-type: application/json' \
  -d '{"version":1,"state":"todo"}'

# 归档（软删）；?hard=1 物理删除
curl -s -X DELETE 'http://127.0.0.1:5181/api/issues/<id>' -H "x-daex-token: $TOKEN"
```

- 编号 `DCL-1`、`DCL-2`… 按团队递增，并发安全。
- 活动记录在 `activities`：`created/updated/state_changed/priority_changed/assignee_changed`。
- 状态迁移受限：`backlog → todo/in_progress/in_review/done/canceled` 之外会被拒绝（以代码里的迁移表为准）。

## 5. 数据与备份

| 数据   | 位置                                                             |
| ------ | ---------------------------------------------------------------- |
| SQLite | `.data/daex.db`（`DB_PATH` 可改；生产默认 `~/.daex/daex.db`）    |
| 主密钥 | `~/.daex/master.key`（**丢了密文就解不开，请与数据库分开备份**） |
| 日志   | stdout（结构化 JSON；开发态 pino 彩色输出）                      |

```bash
pnpm db:backup     # 生成时间戳快照
pnpm db:migrate    # 升级后跑一次
```

恢复：停服务 → 用备份覆盖 `.data/daex.db` → 启动。**主密钥必须与原库配对**。

## 6. 升级

```bash
git pull
pnpm install --frozen-lockfile
pnpm db:migrate
pnpm verify        # 确认本机环境健康
```

## 7. 故障排查

| 现象                     | 排查                                                                   |
| ------------------------ | ---------------------------------------------------------------------- |
| 启动报 `AUTH_TOKEN 为空` | 设置 `AUTH_TOKEN`；仅本地调试可 `DAEX_ALLOW_NO_AUTH=1`                 |
| 端口占用                 | `PORT=5182 pnpm --filter @daex/server dev`，Web 端 `API_TARGET` 对应改 |
| 页面 404                 | 先 `pnpm --filter @daex/web build`，或直接 `pnpm dev`（会先构建）      |
| `pnpm verify` 失败       | 按 typecheck → lint → test → build 顺序定位；贴退出码                  |
| SSE 断开                 | 浏览器自动重连并带 `Last-Event-ID`；检查 `/events` 是否被代理缓冲      |

## 8. 隐私

- 所有任务、消息、密钥都在本机；daxe 不上传遥测。
- 密钥仅通过同源 `/api/*` 传给本机服务端；浏览器不直连厂商。
- 删除 provider 会同时删除其密钥（写审计）与设置。
