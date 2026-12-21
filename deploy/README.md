# Daex 部署资产（TAN-9885 / M6-2）

生产：`43.142.98.233` / `www.daxe.online`（Ubuntu 24.04，daxe systemd，Nginx TLS，PG16 + Redis7 Docker）。

本目录把线上 `/opt/daxe/ops` 的内容纳入仓库，便于评审与重建；**默认不安装任何系统单元**。

## 目录

| 文件 | 说明 |
| --- | --- |
| `docker-compose.yml` | PG16 + Redis7（仅回环端口、named volume、healthcheck、日志轮转） |
| `.env.example` | 复制为 `deploy/.env` 后填写（`POSTGRES_*`、备份参数、Redis URL） |
| `nginx.conf` | 站点配置（80→301、443 反代 127.0.0.1:5181、`/health` 直通、`/releases/`） |
| `nginx/admin.daxe.online.conf` | 管理后台子域 vhost 模板（80 ACME/301、443、`/` → `/#/admin/users`、`/api/` 反代 5181） |
| `scripts/setup-admin-subdomain.sh` | 安装 admin 子域 vhost + 证书（certbot webroot / 已有证书）+ 本机验收，带备份/回滚提示 |
| `scripts/backup-pg.sh` | `pg_dump -Fc` + sha256，保留 7 天（`DAEX_BACKUP_RETAIN_DAYS`） |
| `scripts/dnspod-add-admin.sh` | DNSPod 添加/校验 `admin` A 记录（凭据仅从 `DNSPOD_LOGIN_TOKEN` 环境变量读取） |
| `scripts/restore-verify.sh` | 最新 dump → 临时库还原 → canary/表数校验 → 删库 |
| `systemd/daxe.service` | 应用服务模板（current 发布目录 + 独立 MCP 开关） |
| `systemd/*.service|.timer` | 备份调度单元（**仅模板**，需显式安装，见下） |
| `scripts/mcp-release.sh` | MCP 预发布、远程开关与回滚脚本 |

## 部署到服务器（/opt/daxe/ops）

```bash
sudo mkdir -p /opt/daxe/ops
sudo cp -r deploy/* /opt/daxe/ops/
sudo cp /opt/daxe/ops/.env.example /opt/daxe/ops/.env   # 填真实值，权限 600
sudo chmod 700 /opt/daxe/ops/scripts/*.sh
```

## 定时备份（默认不装）

本仓库只提供模板；安装属于系统级变更，需运维显式执行：

```bash
sudo cp /opt/daxe/ops/systemd/daxe-pg-backup.service /etc/systemd/system/
sudo cp /opt/daxe/ops/systemd/daxe-pg-backup.timer   /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now daxe-pg-backup.timer
systemctl list-timers daxe-pg-backup.timer --no-pager
```

不装 systemd 时可用 root crontab：

```cron
20 3 * * * /opt/daxe/ops/scripts/backup-pg.sh && /opt/daxe/ops/scripts/restore-verify.sh
```

## 备份演练与 canary

`daxe_backup_canary` 是**仅用于恢复演练**的小表（`note`/`created_at`），部署方在 PG 里创建一次：

```sql
CREATE TABLE IF NOT EXISTS daxe_backup_canary (
  id serial primary key,
  note text not null,
  created_at timestamptz not null default now()
);
INSERT INTO daxe_backup_canary(note) VALUES ('restore-verify ' || now()::text);
```

恢复校验要求 canary ≥1 行或 public 表 ≥1 张，否则判定失败。**清理**（不再需要演练时）：

```sql
DROP TABLE IF EXISTS daxe_backup_canary;
```

## 官方 MCP 预发布与回滚（TAN-11001）

应用单元模板为 `systemd/daxe.service`，通过 `/opt/daxe/current` 指向当前发布目录。安装前确认
`daex` 用户、数据目录和 Node 路径与现网一致；模板不会自动安装。

```bash
sudo install -m 644 deploy/systemd/daxe.service /etc/systemd/system/daxe.service
sudo install -m 755 deploy/scripts/mcp-release.sh /opt/daxe/ops/scripts/mcp-release.sh
sudo cp deploy/nginx.conf /etc/nginx/sites-available/daxe
sudo nginx -t && sudo systemctl reload nginx
```

每个发布目录须包含已构建的 `apps/server/dist`。先部署但保持远程开关关闭：

```bash
sudo /opt/daxe/ops/scripts/mcp-release.sh deploy <release-id>
sudo /opt/daxe/ops/scripts/mcp-release.sh status
curl --fail https://www.daxe.online/ready
```

预发布验收通过后显式开启远程入口：

```bash
sudo /opt/daxe/ops/scripts/mcp-release.sh enable
curl --fail https://www.daxe.online/ready
```

回滚优先恢复上一个发布目录；如需紧急止血，可先关闭远程 MCP 再回滚代码：

```bash
sudo /opt/daxe/ops/scripts/mcp-release.sh disable
sudo /opt/daxe/ops/scripts/mcp-release.sh rollback
# 或指定已知良好版本：sudo ... rollback <release-id>
```

`/opt/daxe/mcp.env` 只保存发布开关，权限必须为 600。`AUTH_TOKEN`、`DAEX_AUTH_SECRET` 等敏感值继续放在
`/opt/daxe/.env`，不得写入仓库或命令历史。Nginx 已为 `/api/mcp` 与 `/api/agent-worker/mcp` 配置独立限流；
应用层仍保留全局 600 次/分钟限制。

## 证书（certbot / 腾讯云）

现网证书为腾讯云 TrustAsia DV（`daxe.online` + `www.daxe.online`，2027-02-25 到期），文件：

```
/etc/nginx/ssl/daxe.online/fullchain.crt
/etc/nginx/ssl/daxe.online/privkey.key
```

续期两条路径任选：

1. **腾讯云**：重新申请/下载 Nginx 格式 → 覆盖上面两个文件 → `nginx -t && systemctl reload nginx`。
2. **certbot**（若改用 Let's Encrypt）：
   ```bash
   apt-get install -y certbot python3-certbot-nginx
   certbot --nginx -d daxe.online -d www.daxe.online --non-interactive --agree-tos -m ops@daxe.online
   systemctl list-timers | grep certbot   # 自动续期
   ```

## 已知差异（勿误操作）

- 线上现有容器为 ad-hoc 启动（匿名 volume）；`docker-compose.yml` 用 named volume。**不要**直接 `docker compose up` 覆盖，先 `pg_dump` 再 `pg_restore` 迁移。
- 生产应用数据库仍是 SQLite `/opt/daxe/data/daex.db`；PG 供多租户迁移使用。