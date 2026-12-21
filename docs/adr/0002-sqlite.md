# ADR-0002：本地持久化用 SQLite

- 状态：Accepted
- 日期：2026-11-25
- 决策人：daxe M0-7

## 背景

daxe 需要保存任务、智能体、运行记录、事件与设置；数据属于用户本机，要求：

- 单机、零运维、可直接备份/删除；
- 支持事务与并发读，写入量中等（任务/事件，不是高频时序）；
- 跨 Windows/macOS/Linux，安装依赖尽量少；
- 密钥**不得**进数据库（见 ADR-0004）。

## 选项

| 方案                          | 优点                                | 代价                                   |
| ----------------------------- | ----------------------------------- | -------------------------------------- |
| A. `node:sqlite`（Node 内置） | 零原生依赖、随 Node 升级            | API 仍偏新；不同 Node 小版本行为需验证 |
| B. `better-sqlite3`           | 同步 API 简单、WAL/事务成熟、生态广 | 原生模块，需 prebuild/构建工具         |
| C. libSQL/Turso               | 可演化为远端                        | 引入服务依赖，违背本地优先             |

## 决策

采用 **B：`better-sqlite3` + WAL**，由 `apps/server` 独占访问。

- 数据库路径：Windows `%APPDATA%/daxe/daex.db`；macOS `~/Library/Application Support/daxe/daex.db`；Linux `~/.local/share/daex/daex.db`。
- 打开参数：`journal_mode=WAL`、`synchronous=NORMAL`、`foreign_keys=ON`、`busy_timeout=5000`。
- 迁移：`apps/server/src/db/migrations/*.sql`，用 `PRAGMA user_version` 顺序执行；迁移只前进，不自动回滚。
- 仓储层：每个聚合一个 repository（tasks/agents/runs/events/settings），SQL 不散落在路由里。
- 备份：停止写入后复制 `daex.db` + `-wal`/`-shm`；或提供 `VACUUM INTO` 导出。
- 若目标机器无法构建原生模块，允许**临时**回退 `node:sqlite`，但需在 issue 记录并以同一仓储接口隔离。

## 后果

- 正面：单文件、事务可靠、离线可用；备份/删除就是文件操作。
- 负面：多进程写会锁；必须保持**单 server 进程**写库；CI 需要 prebuild 或构建工具。
- 约束：不把大文件/图片存 SQLite（走文件系统/对象存储）；不存密钥；不跨网络共享 DB 文件。
- 测试：仓储测试用临时目录 DB，禁止碰用户真实数据。
