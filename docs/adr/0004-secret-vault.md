# ADR-0004：密钥保险库

- 状态：Accepted
- 日期：2026-11-25
- 决策人：daxe M0-7

## 背景

daxe 需要保存模型 API Key、MCP 服务凭据等。最高危资产不能：

- 明文进 SQLite/配置文件；
- 出现在日志、错误体、前端响应；
- 由前端直接持有（前端只应看到"已配置/未配置"）。

M0 当前没有密钥实现；本 ADR 定稿接入方式。

## 选项

| 方案                                                  | 优点               | 代价                                   |
| ----------------------------------------------------- | ------------------ | -------------------------------------- |
| A. 只读环境变量                                       | 简单、适合 CI      | 桌面用户难管理；进程环境可能被同机读取 |
| B. 加密文件 + 用户口令                                | 可移植、可备份     | 每次启动要口令；口令丢失=数据丢失      |
| C. OS 密钥库（Credential Manager/Keychain/libsecret） | 系统级保护、无口令 | 跨平台依赖；CI 需替代实现              |

## 决策

采用 **C 为主、A 为辅、B 作为显式导出**：

- 主存储：`@napi-rs/keyring`（Windows Credential Manager / macOS Keychain / Linux libsecret）。
- 记录结构：`secret://<provider>/<name>` 引用；数据库只存引用，不存值。
- 读取：server 启动时按需读取，注入 `SecretVault` 接口；适配器/MCP 只拿到内存中的短期值。
- CI/无桌面环境：仅允许 `DAEX_*_KEY` 环境变量，且启动日志明确警告；测试用 `InMemorySecretVault`。
- 导出/备份：默认不导出明文；如用户显式导出，使用口令派生密钥（scrypt/Argon2）+ AES-256-GCM，并标注"含密钥，妥善保管"。
- 日志红线：统一 `redact()`；禁止打印 header/body 中的 `authorization`、`api_key`、`token`、`secret`。
- 删除：删除引用 + keyring 条目；审计只记录"删除某引用"，不记录值。

## 后果

- 正面：密钥不落业务库/仓库；系统级保护；前端零密钥。
- 负面：Linux 需要 libsecret/gnome-keyring；无桌面 CI 只能走环境变量；用户换机不能直接复制 DB 迁移密钥。
- 约束：`packages/core`/`protocol` 不依赖 keyring；keyring 只在 server 的基础设施层。
- 回滚：如某平台 keyring 不可用，降级为"每次启动从环境变量读取"，不静默写明文文件。
