# CHANGELOG

本文件记录对外可见的变化。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循 SemVer。

## [Unreleased]

- **项目 × 模型效率与 Paperclip 式预算硬拦截（TAN-11200）**：用量记录自动回写事项、项目、智能体、耗时与返修数；新增 `GET /api/usage/efficiency`，按团队/项目/时间/币种输出完成事项、首次通过率、平均耗时、平均成本、总成本、Token 与按日趋势，未配置单价的模型显式标记「估算值」。预算策略扩展到团队/项目/智能体三作用域（月度或自定义周期），80% 写站内通知与审计，100% 拒绝手动派单与轮巡新派单并自动生成追加额度/临时放行审批单；审批通过立即恢复，所有变更/告警/拦截/审批进入哈希链审计账本并支持 CSV 导出。详见 [用量效率与预算硬拦截](docs/usage-budget-efficiency.md)。

- 服务端项目、团队、事项与里程碑补齐持久化与版本控制：项目成员角色、事项关系、评论、归档/删除标记；业务写入与变更账本（`entity_changes`）同事务提交，旧版本写入返回冲突、`latestVersion` 与最新快照；新增 `db:rollback` 与 0078 回滚脚本，迁移可回滚后重新应用。
- 设备配对新增持久化在线租约：隧道连接与心跳分开记录，旧连接不能覆盖新租约，进程重启清理孤儿租约；重新配对/解绑立即轮换 token、断开旧隧道。PC 经心跳上报智能体能力与可选模型，电脑在线但智能体掉线时状态与权限立即收紧；设备与 Agent 列表按服务端成员团队过滤，离线探测返回 409 `DEVICE_OFFLINE`。
- 轮巡合并验证按仓库、基线、交付提交、合并树、锁文件、工具链、平台与验证命令隔离缓存：相同内容复用完整验证结果与编译产物，失败/过期/损坏/并发写回退冷启动；依赖下载复用 pnpm 内容寻址 store。提供冷/热耗时与命中率日志、`/verification-cache` 观测接口。详见 [TAN-11165 验证缓存](docs/acceptance/TAN-11165-verification-cache.md)。
- 移动端登录、刷新与当前身份返回服务端成员关系推导的团队列表；会话列表标注 Android/iOS/桌面平台，支持按设备吊销，跨账号、伪造团队、已撤销会话和已移出成员统一拒绝。
- Windows 桌面版按本机 DSH CLI 可用性判断连接状态，并从实际 DSH 数据目录列出已授权的原生会话，兼容旧启动配置和旧会话文件。
- 轮巡阻塞按稳定原因码区分自动恢复、等待依赖与人工处理：网络瞬断退避 30 秒/2 分钟/5 分钟，限流遵循服务端等待时间，权限与凭据问题直接提示；保留原始与最近一次失败、下次恢复时间和已尝试次数。
- 轮巡单轮时限统一为 90 分钟，到点仍在正常执行就继续原会话，只有完全没有有效进展才中止；DSH 空闲看门狗同步到 90 分钟，WorkBuddy 不再固定 25 分钟。
- 轮巡按接收、首个响应、有效工具进展、验证子进程与最后活动识别卡死：心跳与重复回执不续期；停止确认前不开第二会话，丢回执时先核实工作树并补收干净提交，用户取消不自动恢复。详见 [TAN-11162 卡死识别](docs/acceptance/TAN-11162-stuck-detection.md)。
- 轮巡按智能体、供应商、账号和模型维护线路健康，只依据实际回执记录限流、额度、凭据与网络故障；冷却期内跳过并在成功后解除，恢复探测次数有限。仅在用户已授权且未锁定的备选范围内切换模型，锁定模型与 WorkBuddy 未授权付费线路不会静默切换。
- PC 轮巡执行器以配对设备身份领取云端租约与启停命令，复用本机 `automation-patrol`
  调度器执行，并回传实际角色、会话、事项进度、阻塞、返修与脱敏日志；暂停只停后续派发，
  在途回合保留，重连和重复日志不重复派单。详见 [AND-21 执行器](docs/acceptance/AND-21-patrol-executor.md)。
- 云端会话新增线程事件 SSE：accepted/running/delta/final/failed/cancelled 在线程内单调编号，支持 `Last-Event-ID`/`afterSeq` 断线重放、慢连接与超额订阅 429、保留窗口外 410；撤权后主动关闭订阅。PC 上报的 running/delta/final/failed 幂等落执行回执，终态唯一。详见 [AND-16 实时订阅](docs/acceptance/AND-16-cloud-stream.md)。
- 云聊原生线程契约扩展 dsh / workbuddy / codex / antigravity / external（`desktop` 兼容保留），PC 云桥按智能体适配器复用本机会话能力执行：手机首发可预建或延迟绑定原线程，增量与最终回复只回传用户可见文本；手机取消转成原生中止信号，external 离线/CLI 未登录/额度不足回传可读错误且单回合失败不阻塞其它智能体。详见 [TAN-11182 多适配器云桥](docs/acceptance/TAN-11182-cloud-multi-adapter.md)。

## [0.2.4] - 2026-12-10

- 事项看板和列表自动更新轮巡中的事项状态，DSH 开始调用工具后即可将事项移至进行中。
- WorkBuddy 会话和轮巡默认复用本机 CLI，远程部署可选网关。轮巡保留各事项的独立工作目录、模型回执和原会话绑定。
- 修复 DSH 账号模型的轮巡选型，按所选模型和推理档位在原生会话中校验配置。
- 同仓库的轮巡合并串行执行，测试通过后推送。合并问题发回原会话，连续两次失败后进入阻塞区。

## [0.2.3] - 2026-12-08

- 事项详情支持独立链接、标签、优先级、评论与活动。看板支持键盘操作，关闭详情后恢复原卡片焦点和滚动位置。
- 项目与里程碑新增关联事项筛选、进度和动态。桌面工作区统一侧栏、图标与主要操作。
- 智能体管理接入 Codex、WorkBuddy 本地 CLI 和 DeepSeekHarness，支持通过 Daxe MCP 操作授权事项，以及在配置后使用 Honcho 和调度。
- 注册页支持邮箱验证码、表单校验与验证后登录。首次使用可以直接进入个人工作区。
- Windows 安装器为程序使用专用安装目录，保护同目录中的其他文件。DSH 安装器独立分发。

### Added

- **项目里程碑联动**：详情页可新增、编辑、重排和删除里程碑；事项可在里程碑与「未分配」之间移动，取消事项不计入进度分母，删除里程碑保留事项。
- **项目概览清单项与资源（TAN-11017）**：创建项目弹窗的「待办清单」现在真正落库；概览支持清单项勾选、排序与标题编辑。
  新增 `project_resources`，可关联 Daxe 知识库已有文档或登记外部链接，展示来源与链接状态；移除链接保留源文档。
  两类子资源均带 `version` 乐观锁（冲突 409）、`issue.write` 权限门禁与 URL 校验；详见 [项目概览清单项与资源](docs/project-assets.md)。
- **Agent 团队记忆连接（TAN-11026）**：添加带团队的 Agent 时自动绑定统一 Honcho 服务与团队工作区映射，每个 Agent 保留独立来源身份；新增 `/api/agents/:id/memory*` 的查看、绑定、检测、停用与重连接口。停用后 REST 与 MCP 记忆访问统一被拒绝；Honcho 超时（504）、权限（403）与其他故障（502）分开返回并记录检测结论，主密钥仍只存于服务端环境变量。
- **官方 MCP 连接设置**：设置页展示本机/远程端点、状态与权限，支持授权、测试、重连和立即撤销；桌面凭据使用 OS 安全存储。
- **线上 MCP 发布资产**：HTTPS 入口、独立限流、数据库就绪检查、远程发布开关及原子发布/回滚脚本。
- **官方 MCP 客户端兼容记录（TAN-11002）**：新增 8 款客户端的传输/授权矩阵、最小权限与故障指南，以及可复现的协议冒烟脚本和发布回滚记录；未实测能力一律标注未验证。
- **事项模板（TAN-11012）**：团队/工作区模板的创建、复制、编辑、停用、默认值与权限；支持预填标题、描述、优先级、负责人、标签、项目和自定义表单。
- 建单弹窗可应用/切换模板并修改预填内容，项目上下文与团队允许字段由服务端合并；字段归档、换团队或必填缺失时给出可恢复提示与明确校验。

### Planned

- 智能体运行的 HTTP/SSE 触发入口（当前为库 API）
- 跨进程 run 恢复
- 用量与成本看板

## [0.1.0] - 2026-11-27

首个可安装、可二次开发的版本。

### Added

- **工作台 UI**：三栏外壳、可折叠侧栏（localStorage 持久化）、深浅色主题、Issue 列表与详情抽屉、Provider 设置页（`#/settings/providers`）。
- **Issue**：`POST/GET/PATCH/DELETE /api/issues`，cursor 分页、`version` 乐观锁（409 带 `currentVersion`）、团队级 `DCL-N` 编号、活动审计（created/updated/state_changed/priority_changed/assignee_changed）。
- **密钥保险库**：`/api/keys` CRUD，AES-256-GCM 加密，响应仅含 `masked/last4`；主密钥首次启动生成于 `~/.daex/master.key`。
- **Provider**：12 家内置元数据（`@daex/core` 注册表），默认模型/备注/最近测试状态，服务端代理测试连接（401/429/超时归一为可读提示）。
- **适配器（6 类）**：DSH、Codex CLI、Claude Code、Gemini CLI、Coze Bot、自定义 CLI；`AgentSupervisor` 并发/超时/取消/进程树 kill/事件持久化；Windows `.cmd` 经 `cmd.exe` 且 prompt 走 stdin。
- **可观测**：结构化日志与请求 ID、`/health` `/ready`、SSE `/events`（`Last-Event-ID` 重放）。
- **文档**：README、用户指南、6 家接入指南、架构/ADR、开发 Runbook、贡献指南、MIT LICENSE。
- **工程**：`pnpm verify`（typecheck → lint → test → build）、`db:migrate/seed/backup`、SQLite 迁移与种子。

### Known limitations

- 智能体运行尚未接 HTTP 入口；v0.1.0 通过 `AgentSupervisor` 库 API 触发。
- 跨进程 run 恢复未实现（仅同进程断线重连）。
- 真实 CLI（codex/claude/gemini/dsh）与 Windows 进程树 kill 需在目标机器复验。
- 仓库尚无 `v0.1.0` tag；由发布负责人在合并到 `main` 后创建。

[Unreleased]: https://gitee.com/Tanyongquan/daex/compare/v0.1.0...dev
[0.1.0]: https://gitee.com/Tanyongquan/daex/releases/tag/v0.1.0
