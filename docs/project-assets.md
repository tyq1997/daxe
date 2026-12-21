# 项目概览清单项与资源（TAN-11017）

项目概览里的「待办清单」与「资源」是可持久化的子资源，和正式事项（issue）完全分开。

## 1. 清单项 ≠ 正式事项

|      | 概览清单项                   | 正式事项                                 |
| ---- | ---------------------------- | ---------------------------------------- |
| 存储 | `project_checklist_items`    | `issues`                                 |
| 标识 | 随机 UUID                    | 团队级 `DCL-N` 编号                      |
| 状态 | 只有 `is_done` 勾选位        | 工作流状态、优先级、负责人、周期、里程碑 |
| 归属 | 仅属于某个项目概览           | 属于团队，可挂到项目                     |
| 权限 | 项目参与团队的 `issue.write` | 事项自身的读写规则                       |

清单项不进入 `/api/issues`，不会出现在事项列表/看板/搜索里，也不会被自动派单领取。
创建项目弹窗里填写的「待办清单」会在项目创建成功后逐条写入清单项；这一步失败会明确提示并可重试，已成功的条目不会重复创建。

## 2. 资源模型

`project_resources` 一行代表一个资源，`kind` 决定来源：

- `external_link`：外部链接。`url` 必填，**只接受 `http` / `https`**，`javascript:`、`data:`、`ftp:`、缺主机名的字符串一律 400。
- `kb_document`：关联 **Daxe 知识库已有文档**。`kb_document_id` 必填，写入时校验 `kb_documents` 中确实存在该文档。

### Daxe 知识库已有文档如何关联

1. 前端通过 `GET /api/projects/:id/resources/kb-documents` 拉取可选文档（只有 `id / title / sourcePath / collectionId`，**不拷贝正文**）。
   带 `x-daex-team` / `x-daex-team-id` 时按 `kb_collection_acl` 过滤，只列出该团队有权访问的集合下的文档。
2. 提交 `{ kind: 'kb_document', kbDocumentId, title? }`，服务端 join `kb_documents` + `kb_sources`，
   把文档标题（可被 `title` 覆盖）与源文件路径快照 `kb_source_path` 存进资源行。
3. 关联是**引用**而不是复制：`kb_document_id` 上没有外键，`DELETE /api/projects/:id/resources/:resourceId`
   只删除项目侧关联行，`kb_sources` / `kb_documents` 里的源文档保持原样，仍可被其它项目再次关联。

### 来源与链接状态

`GET /api/projects/:id/resources` 为每个资源派生：

- `source`：`kb`（知识库文档）或 `external`（外部链接）；
- `linkStatus`：
  - `linked`：外部链接格式合法，或引用的知识库文档当前存在；
  - `source_missing`：引用的知识库文档已被删除（源文档失效，但资源行与路径快照保留，便于追溯）；
  - `invalid`：存量资源里的外部链接格式非法（写入接口不会产生这种数据）。

> 服务端只校验 URL 语法，**不主动发 HTTP 探测可达性**，因此 `linked` 表示「格式/引用有效」，不代表目标站点当前可访问。

## 3. 权限、排序与并发

- 读：项目对该身份可见即可（与项目详情同一套 `assertProjectAccess`）。
- 写：要求项目参与团队具备 `issue.write`（`owner` / `admin` / `member` 可，`viewer` 返回 403）。
  列表响应带 `canWrite`，前端据此隐藏编辑入口；服务端仍会二次校验。
- 排序：`position` 升序；`PUT .../order` 提交**完整顺序** + 每项 `version`，服务端在单事务内逐项比对。
- 并发：所有 PATCH / DELETE / 重排都带 `version` 乐观锁（`WHERE version = ?`）。
  版本过期返回 **409 CONFLICT**，`details` 带 `currentVersion` 或 `currentItems`，前端提示「请刷新后重试」并自动回读最新列表。
  删除也带版本，避免协作者在过期视图上静默删掉别人的改动。
- 异常：标题为空、URL 非法、知识库文档不存在、顺序与当前列表不一致都返回 400 `VALIDATION`；
  不存在的资源返回 404；权限不足返回 403。

## 4. API

| 方法           | 路径                                       | 说明                              |
| -------------- | ------------------------------------------ | --------------------------------- |
| GET / POST     | `/api/projects/:id/checklist`              | 列出 / 新增清单项                 |
| PUT            | `/api/projects/:id/checklist/order`        | 重排（完整顺序 + version）        |
| PATCH / DELETE | `/api/projects/:id/checklist/:itemId`      | 勾选、改标题、删除（`?version=`） |
| GET / POST     | `/api/projects/:id/resources`              | 列出 / 添加资源                   |
| GET            | `/api/projects/:id/resources/kb-documents` | 可关联的知识库文档清单            |
| PUT            | `/api/projects/:id/resources/order`        | 资源重排                          |
| PATCH / DELETE | `/api/projects/:id/resources/:resourceId`  | 编辑 / 移除（`?version=`）        |

迁移：`apps/server/drizzle/0042_project_checklist_resources.sql`，由 server 启动时自动按文件名顺序应用。

## 5. 已知限制

- 本次只落地 SQLite（桌面/本地）侧；`drizzle/pg` 的云端 schema 未同步这两张表，云端部署前需补 PG 迁移。
- 不做外部链接的可达性探测，也不缓存 HTTP 状态；`linked` 只表示格式/引用有效。
- 知识库文档资源编辑只允许改显示名；更换源文档需先移除再重新添加（避免误改引用）。
- 清单项不支持转成正式事项，也不支持子任务/截止日期/负责人——这些属于 `issues` 模型，本事项刻意不混入。
