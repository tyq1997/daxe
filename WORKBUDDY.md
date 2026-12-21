# daxe 交接文档（给 WorkBuddy）

更新时间：2026-11-30（Asia/Shanghai）
仓库：`D:\dshWorkSpace\daex-release`
远端：`https://gitee.com/Tanyongquan/daex.git`
分支：`dev`
当前代码提交：`a341531 feat(web): team sidebar and guided team creation in issue dialog`
交接文档提交：`5184a30 docs: add WorkBuddy handoff guide`
当前版本：`0.2.0`（**未发布**）

---

## 1. 项目是什么

daxe 是**本地优先的多智能体协同工作台**：

- 浏览器 UI + Node/Fastify 服务端
- SQLite 本地数据库
- 管理 DSH / Codex / Claude Code / Gemini / Coze / 自定义 CLI 等 agent
- 事项（issue）、项目、里程碑、标签、角色、运行控制台
- 凭据本地加密存储（AES-256-GCM）

当前任务不是重做 daxe，而是：

> **保留现有 daxe Shell/页面框架，用 Linear 1.32.8 的图标、字体、控件细节、布局和交互，把事项/项目/里程碑/标签/角色做到接近 1:1。**

Linear 资产目录（购买/设计参考）：

```text
D:\dshWorkSpace\linear-ui-assets
```

已复制到仓库的资产：

```text
apps/web/src/assets/linear/icons/      # Linear SVG
apps/web/src/assets/linear/fonts/      # InterVariable.woff2
```

**不要把 Linear 的商标文案直接抄进产品**；只复用图标、字体和视觉细节。

---

## 2. 当前硬约束（必须先读）

1. **不要发布 0.2.0**
   - 不上传官网
   - 不更新 `www.daxe.online` 的 0.1.3
   - 不自动派发/执行 TAN-10100 发布单
   - 只有用户明确说“可以发布”后才能动发布流程

2. **保留现有框架**
   - 不重写整体 Shell/导航
   - Linear 只用于图标、字体、控件细节、空状态、视觉对齐
   - 不为了“像 Linear”破坏 daxe 现有路由和 API

3. **一次只改一个模块**
   - 事项：`apps/web/src/features/issues`
   - 项目：`apps/web/src/features/projects`
   - 标签：`apps/web/src/features/labels`
   - Shell/侧栏：`apps/web/src/components/layout/shell.ts`
   - 全局弹窗/路由：`apps/web/src/main.ts`
   - 全局样式：`apps/web/src/styles/input.css`
   - 服务端：`apps/server/src/modules/*`
   - 改 UI 前先确认是否已有对应 API，不要造第二套数据源

4. **不要 `git push --force`，不要改别人的分支**
   - 在 `dev` 上小步提交
   - 提交信息用 `feat(web): ...` / `fix(web): ...` / `feat(projects): ...`

---

## 3. 快速启动

### 3.1 依赖

```text
Node >= 22.13（需要 node:sqlite）
pnpm 10
```

### 3.2 安装

```powershell
cd D:\dshWorkSpace\daex-release
pnpm install --frozen-lockfile
```

### 3.3 开发模式（Web 5180 + Server 5181）

```powershell
$env:AUTH_TOKEN = 'dev-token'
pnpm dev
```

打开：

```text
http://127.0.0.1:5180
```

服务端：

```text
http://127.0.0.1:5181/health
http://127.0.0.1:5181/ready
```

浏览器侧的写接口 token 存在：

```text
localStorage['daex.token']
```

当前开发默认 token 为 `dev-token`。

### 3.4 只构建 Web

```powershell
pnpm --filter @daex/web typecheck
pnpm --filter @daex/web build
```

构建产物：`apps/web/dist`

### 3.5 只构建/检查服务端

```powershell
pnpm --filter @daex/server typecheck
pnpm --filter @daex/server build
node --test --test-force-exit apps/server/src/modules/projects/projects.test.ts
```

### 3.6 打包安装包

```powershell
node scripts/package.mjs
```

产物：

```text
apps/desktop/dist/daxe-0.2.0-x64-setup.exe
```

本机已安装位置：

```text
C:\daxe-0.2.0
```

本机数据库（Electron 用户数据）：

```text
C:\Users\快特的皮乐\AppData\Roaming\@daex\desktop\data\daex.db
```

**改完 Web 若要快速在本机应用里看效果**，可把 `apps/web/dist/*` 复制到：

```text
C:\daxe-0.2.0\resources\web
```

然后重启 `C:\daxe-0.2.0\daxe.exe`。但这只是本机预览；正式验收仍应重新打包安装。

---

## 4. 架构

```text
apps/web        Vite/esbuild 打包的浏览器 UI
apps/server     Fastify API + SQLite + Drizzle migrations
apps/desktop    Electron 主进程，内置 server，加载 web
packages/core   provider 注册表/核心模型
packages/adapters  DSH/Codex/Claude/Gemini/Coze/自定义 CLI
packages/protocol  共享协议
```

### 前端关键入口

| 文件 | 作用 |
| --- | --- |
| `apps/web/src/main.ts` | 路由、全局弹窗、团队切换、新建事项/项目/团队 |
| `apps/web/src/components/layout/shell.ts` | 侧栏、顶栏、页面骨架 |
| `apps/web/src/features/issues/IssueListView.tsx` | 事项列表/看板、筛选、拖拽、标签 popover |
| `apps/web/src/features/issues/IssueBoardView.tsx` | 看板卡片、列、拖拽 |
| `apps/web/src/features/projects/view.ts` | 项目列表/详情、里程碑、动态、成员角色 |
| `apps/web/src/features/projects/api.ts` | 项目/里程碑/更新 API 客户端 |
| `apps/web/src/features/labels/*` | 标签选择器、标签管理 |
| `apps/web/src/styles/input.css` | 全局样式（Linear 视觉大多在这里） |
| `apps/web/src/assets/linear/*` | Linear SVG / Inter 字体 |

### 服务端关键入口

| 文件 | 作用 |
| --- | --- |
| `apps/server/src/modules/issues/*` | 事项 CRUD、状态、优先级、标签、过滤 |
| `apps/server/src/modules/projects/*` | 项目/里程碑/成员/更新 |
| `apps/server/src/modules/teams/*` | 团队、成员、邀请、角色 |
| `apps/server/src/modules/labels/*` | 标签 CRUD、合并 |
| `apps/server/src/db/schema.ts` | Drizzle schema |
| `apps/server/drizzle/*.sql` | SQL migrations |

### 当前数据库迁移

```text
0024_project_priority.sql
0025_project_health.sql
0026_project_updates.sql
```

`project_updates` 字段：

```text
id, project_id, body, health, author_id,
created_at, updated_at, version
```

项目动态 API：

```text
GET  /api/projects/:id/updates
POST /api/projects/:id/updates
```

---

## 5. 当前已完成的 Linear 化

### 事项

- 7 列列表：ID / 状态 / 标题 / 标签 / 优先级 / 负责人 / 更新时间
- 表头、列对齐、状态、优先级 badge、标签名、负责人名
- 看板列/卡片/拖拽
- 标签 popover、标签管理
- 字号/间距/边框/浅色 Linear 风格

### 项目

- Linear 风格项目表格
- 项目详情：概览 / 动态 / 问题
- 属性：状态、健康度、优先级、负责人、成员、目标日期、问题数
- 里程碑 + Progress
- 项目动态 GET/POST + 发布表单
- 成员/负责人真实姓名与 owner/member 角色

### Shell

- Linear 图标 + Inter 字体
- 右侧智能体栏贴顶（`top: 0`）
- 顶栏去掉旧的蓝色“活跃/待办/看板”tabs，改为显示当前页面标题
- 左侧新增“你的团队”区：

```text
你的团队
TAN  Tanyq
主页 / 事项 / 项目 / 视图
```

### 新建事项 / 新建项目

两个弹窗已统一为同一套 Linear 风格：

- 900px 宽
- 同款头部、图标、大标题、描述区
- 内联 chips：团队 / 状态 / 优先级 / 负责人 / 项目 / 标签
- 新建事项底部：创建更多 / 创建事项
- 新建项目底部：取消 / 创建项目
- 新建事项已删除回形针附件图标
- 中文化：

```text
事项标题
添加描述…
项目名称
添加简短说明…
使用智能体创建
写描述、项目简介或收集想法…
```

### 团队

- 新建事项支持选择团队
- 没有团队时显示：

```text
还没有团队，请点击“+ 新建团队”创建
```

- `+ 新建团队` 打开新建团队弹窗
- 左侧栏 `+` 也能新建团队
- 创建团队调用 `POST /api/teams`（Bearer token）

---

## 6. 已知问题 / 不要误判

1. **`pnpm verify` 可能卡住**
   历史上测试结束后进程不退出；不要把它当成“全部通过”。
   推荐分别跑：
   - `pnpm --filter @daex/web typecheck`
   - `pnpm --filter @daex/server typecheck`
   - `pnpm --filter @daex/web build`
   - 目标 `node --test --test-force-exit ...`
   - `pnpm lint`

2. **新建项目里的「待办列表」已由 TAN-11017 接上真实 API**
   待办清单写入 `project_checklist_items`，项目概览支持勾选、重排、编辑；详见 [项目概览清单项与资源](docs/project-assets.md)。
   标签已接 `/api/project-labels`；创建弹窗里的「依赖项」仍标注「暂不支持」。
   优先级 / 负责人 / 开始 / 目标 / 名称 / 描述是可用的。

3. **新建项目/事项的真实登录端到端未完全验收**
   已用 mock API 验证：
   - 新建事项提交体带 `teamId`
   - 弹窗关闭
   仍需用户真实账号 + 真实 server 验收。

4. **团队接口的鉴权**
   `/api/teams` 需要 `Authorization: Bearer <accessToken>`；
   浏览器写接口用 `localStorage['daex.token']`。
   如果团队列表为空，先检查登录态，不要直接改成“无团队”硬编码。

5. **项目动态、成员、角色依赖 API**
   不要在 `view.ts` 里写死演示数据；已有 API 优先。

---

## 7. 验收标准

改完必须自己验证，并把证据贴在回复里。

### 事项

- [ ] 打开 `#/issues` 能看到列表表头 + 行
- [ ] 标签显示名称（不是 `l1`）
- [ ] 负责人显示姓名（不是 `w2/u1`）
- [ ] 看板列、卡片、拖拽正常
- [ ] 拖拽后刷新仍保留状态

### 项目

- [ ] `#/projects` 表格显示名称/健康度/优先级/负责人/目标日期/问题/状态
- [ ] `#/project/:id` 概览、动态、问题 tab 可切换
- [ ] 里程碑和 Progress 正常
- [ ] 项目成员/角色显示
- [ ] 项目动态发布后重新加载仍存在

### 新建弹窗

- [ ] 新建事项：无回形针；团队可选择；标题/描述/状态/优先级/负责人/项目/标签可用
- [ ] 新建项目：Linear 布局；名称/摘要/描述/优先级/负责人/日期可用
- [ ] 无团队时出现新建团队引导
- [ ] 提交后不报 `teamId: Invalid input`

### 尺寸

- [ ] 1440×900
- [ ] 1280×800

---

## 8. 当前任务：P1 项目弹窗补齐

只保留 P1；P0/P2 已取消。

- 待办清单已由 TAN-11017 接上真实 API（见 `docs/project-assets.md`）；标签已接 `/api/project-labels`
- 依赖项仍标注「暂不支持」，后端字段就绪后再接
- “里程碑 + 添加”要真正创建 milestone
- 项目成员选择接 `/api/teams/:id/members`

原则：**后端有字段才接，不造假数据。**

如果用户给了新目标，以用户当前指令为准；不要自行扩展到 P0/P2。

## 9. 交付格式

每次改完回复：

```text
改了什么
改了哪些文件
怎么验证
验证结果（命令输出/截图/HTTP）
还没验证什么
```

不要只写“已完成”。

---

## 10. 当前本机状态

```text
仓库：D:\dshWorkSpace\daex-release
分支：dev
最新提交：5184a30（代码 a341531）
本机安装：C:\daxe-0.2.0
本机应用：运行中
官网：0.1.3（未更新）
0.2.0：未发布
```

当前安装包 SHA256（团队/新建事项版本）：

```text
b094cea4a721ca82816221692eab5c009e2f11e52784831e619f489642e45909
```

> 注意：如果后续又改了源码，必须重新 `node scripts/package.mjs`，不要拿旧安装包冒充最新版。

---

## 11. 禁止事项

- 不发布 0.2.0
- 不上传官网
- 不自动派发 TAN-10100
- 不重写整个 Shell
- 不删除 `apps/web/src/assets/linear`
- 不把 token/API Key 写进代码或文档
- 不在主分支强推
- 不把“mock UI 通过”写成“真实端到端通过”

---

## 12. 相关文档

- 现有验收报告：`docs/linear-ui-acceptance.md`
- 本文件：`WORKBUDDY.md`
