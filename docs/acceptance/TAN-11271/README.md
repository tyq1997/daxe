# TAN-11271 验收记录 · Studio S9 用户模板上传、管理与模板市场

## 交付范围

- 数据层：`studio_templates` / `studio_template_versions` / `studio_template_registries` / `studio_design_presets`
  四表，SQLite 迁移 `0105_studio_templates.sql` 与 PG 迁移 `0009_studio_templates.sql` 对齐；PG 租户边界豁免说明见 `tenant-check.ts`。
- 受控本地存储：模板文件快照以 JSON（base64）落在 `~/.daex/studio-template-store/archives/<archiveId>.json`
  （或 `DAEX_STUDIO_TEMPLATE_DIR` / 测试注入目录），不写入用户项目目录之外的任意路径。
- 后端：`apps/server/src/modules/studio/templates/`
  - `TemplateSourceResolver` 扩展：`upload_zip`、`local_project`、`git_repo`、`registry_remote`，接入 S2 脚手架引擎。
  - 市场列表/详情、ZIP 上传（multipart / 原始 `application/zip` / JSON base64）、项目另存为、Git 登记、PATCH/DELETE、
    模板版本、registry.json 源 CRUD + 同步、自定义 DESIGN.md 新增/删除。
  - 权限：读写按 `ownerId` / `teamId` / `visibility` 校验；修改/删除/上传新版本/同步市场源仅所有者或管理员；
    官方内置模板普通用户只读，仅管理员可 `status=disabled` 禁用（删除请求等价于禁用）。
- 前端：`apps/web/src/features/studio/templates/`
  - 模板市场：按项目类型/来源/可见性/标签/关键词/热度筛选、搜索、卡片与详情（目录树、变量、依赖/脚本声明、版本历史）、一键「使用此模板新建」。
  - 我的/团队模板：可见性调整、删除；ZIP 拖拽上传弹窗、Git 地址登记弹窗。
  - 市场源：registry.json 订阅、同步、删除。
  - 视觉风格：上传/粘贴自定义 DESIGN.md，设置团队可见性并可删除。
  - 工作台顶部「另存为模板」（`SaveAsTemplateDialog`）。

## 主要 API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/studio/templates` | `projectType/sourceType/visibility/tag/q/sort/limit/cursor/mine/status` 筛选分页 |
| GET | `/api/studio/templates/:id` | 清单 + 文件列表 + fileTree + variables + declarations + versions |
| POST | `/api/studio/templates/upload` | ZIP 上传（`application/zip`、`multipart/form-data` 或 `{fileName,contentBase64}`）；缺 `template.json` 自动探测 |
| POST | `/api/studio/templates/from-project` | `{sourceProjectId|sourcePath}` 另存为模板（自动剥离敏感/忽略文件） |
| POST | `/api/studio/templates/from-git` | `{repoUrl,ref,subdir}` 登记 Git 仓库模板 |
| PATCH | `/api/studio/templates/:id` | 名称/描述/可见性/状态/标签/团队/项目类型 |
| DELETE | `/api/studio/templates/:id` | 用户模板删除；官方内置仅禁用 |
| POST | `/api/studio/templates/:id/versions` | 新增版本（ZIP 或来源描述符） |
| GET/POST | `/api/studio/registries` | 市场源列表 / 订阅 |
| DELETE | `/api/studio/registries/:id` | 删除市场源及同步出的模板 |
| POST | `/api/studio/registries/:id/sync` | 兼容 `templates[]` 与 shadcn `items[]` 的 registry.json 同步 |
| POST/DELETE | `/api/studio/design-presets` | 自定义 DESIGN.md 新增/删除（JSON 或原始 `text/markdown`） |

调用方兼容字段：`from-project` 支持 `projectId/studioProjectId/dirPath/path` 别名；`from-git` 支持 `url/branch/tag/dir` 别名。

## 安全防线

- ZIP 路径：在 JSZip 加载前直接校验原始中央目录条目名，拒绝 `..`、绝对路径、盘符与 NUL/控制字符（防 Zip Slip；JSZip
  v3 自身会清洗 `../`，因此不能只在加载后校验）。
- 拒绝符号链接条目（UNIX mode 链接位检测）；限制条目数 3000、单文件 5 MB、解压总量 30 MB、上传 ZIP 10 MB。
- 强制过滤 `.env` / `.env.*`、`.npmrc`、`.pypirc`、`.netrc`、`id_rsa*` / `id_ed25519*`、`*.pem` / `*.key` / `*.p12` / `*.pfx` /
  `*.ppk`、`secrets.json` / `credentials.json`，以及含 `-----BEGIN ... PRIVATE KEY-----` 内容的文本文件和 `_authToken`。
- 项目导出额外跳过 `node_modules` / `.git` / `.svn` / `.hg` / `dist` / `build` / `.next` / `.vite` / `coverage` 等目录。

## 本轮实际验证（隔离临时 SQLite / 本地 mock HTTP / 本地 Git 仓库）

- `corepack pnpm --filter @daex/server typecheck` — 通过（exit 0）。
- `corepack pnpm --filter @daex/web typecheck` — 通过（exit 0）。
- `node --import tsx --test apps/server/src/modules/studio/templates/templates.test.ts` — 6 个用例全部通过：
  ZIP 安全（Zip Slip/绝对路径/符号链接/大小/敏感过滤）、multipart 与字段别名、ZIP 上传→市场→建站、另存为模板→剥离→重建、
  Git 登记 + 本地 Git 真实浅克隆、本地 mock registry.json（templates[] + shadcn items[] + 幂等同步）→ 远程建站、
  跨团队/非所有者越权拦截、内置模板管理员禁用、自定义 DESIGN.md 团队共享与跨团队隔离。
- `node --import tsx --test apps/web/test/tan11271-templates.test.ts`（带 `TSX_TSCONFIG_PATH=apps/web/tsconfig.json`）— 3 个用例全部通过，
  含模板市场上传 ZIP（团队可见）→ 详情依赖/脚本声明 → 使用模板进入向导默认选中 → 创建 → 工作台自动启动壳内预览 iframe 的 DOM 流程。
- `node --import tsx --test apps/server/src/modules/studio/scaffolder/scaffolder.test.ts` — 原有 S2 10 个用例通过（无回归）。
- `node --import tsx --test apps/server/src/db/db.test.ts apps/server/src/db/pg/migrate.test.ts apps/server/src/db/pg/tenant-check.test.ts apps/server/src/db/pg/schema-consistency.test.ts` — 25 个用例通过。
- 针对性 ESLint（新增/修改的 Studio 文件）— 0 error。

## 未运行 / 已知限制

- 按任务要求未运行全仓 `pnpm verify` / 完整构建 / 全量测试（统一验证由用户在轮巡结束后发起）。
- 未启动真实浏览器跑 Playwright 全链路：前端链路使用 jsdom + 真实 React DOM 事件/组件与 mock API 验证；服务端链路使用真实 Fastify inject +
  SQLite + 本地 HTTP mock + 本地 Git 仓库验证。真实浏览器上传/预览 E2E 留待统一验证阶段。
- 从现有项目导出后新建的集成测试验证了脚手架产物、`.daxe/project.yaml` 与安全剥离；未在测试中重新执行 `pnpm install && vite build`
  （避免本次局部验证触发完整依赖安装/构建）。
- Git 登记依赖运行环境中的 `git` 可执行文件；私有仓库授权沿用用户本机 Git 凭证，不在平台内保存明文凭据。
