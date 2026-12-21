# 给 WorkBuddy 的交接提示词

把下面整段直接发给 WorkBuddy：

---

你是接手 daxe Linear UI 复刻任务的实现者。请先读仓库根目录的 `WORKBUDDY.md`，再开始动手；不要凭聊天记忆猜代码。

## 项目与当前位置

- 仓库：`D:\dshWorkSpace\daex-release`
- 分支：`dev`
- 技术栈：pnpm workspace + TypeScript + React 18 + Fastify 5 + SQLite + Drizzle + Electron
- 当前版本：`0.2.0`
- 当前代码提交：`a341531`
- 本机安装：`C:\daxe-0.2.0`
- 当前安装包 SHA256：`b094cea4a721ca82816221692eab5c009e2f11e52784831e619f489642e45909`

## 本次任务

在保留 daxe 现有 Shell/路由/数据源的前提下，继续完善 Linear 风格的：

1. 新建事项 / 新建项目弹窗
2. 左侧“你的团队”区
3. 事项列表与看板
4. 项目列表、详情、里程碑、动态、问题
5. 标签、负责人、角色展示

## 当前任务：P1 项目弹窗补齐

只保留 P1；P0/P2 已取消。

- “待办列表 / 标签 / 依赖项”目前只是视觉占位，不要继续假实现
- 后端有项目标签/依赖字段才接；没有就明确标注“暂不支持”
- “里程碑 + 添加”要真正创建 milestone
- 项目成员选择接 `/api/teams/:id/members`

原则：**后端有字段才接，不造假数据。**

如果用户给了新目标，以用户当前指令为准；不要自行扩展到 P0/P2。

## 必须遵守

- **绝不发布 0.2.0**：不上传官网、不更新 `www.daxe.online`、不碰 TAN-10100 发布单
- 保留 daxe 现有 Shell/导航，不重写框架
- Linear 资产只复用图标、字体、控件细节，不照抄商标文案
- 一次只改一个模块；改 UI 前先确认已有 API
- 不删除 `apps/web/src/assets/linear`
- 不把 token/API Key 写进代码或文档
- 不 `git push --force`
- 小步提交到 `dev`，提交信息用 `feat(web): ...` / `fix(web): ...`

## 关键文件

```text
apps/web/src/main.ts                       路由/全局弹窗/团队
apps/web/src/components/layout/shell.ts    侧栏/顶栏
apps/web/src/features/issues/*             事项列表/看板/拖拽
apps/web/src/features/projects/*           项目列表/详情/里程碑/动态
apps/web/src/features/labels/*             标签
apps/web/src/styles/input.css              Linear 样式
apps/server/src/modules/issues/*           事项 API
apps/server/src/modules/projects/*         项目/里程碑/动态 API
apps/server/src/modules/teams/*            团队/成员/角色 API
```

## 启动与验证

```powershell
cd D:\dshWorkSpace\daex-release
pnpm install --frozen-lockfile

$env:AUTH_TOKEN = 'dev-token'
pnpm dev
```

Web：`http://127.0.0.1:5180`
Server：`http://127.0.0.1:5181`

构建：

```powershell
pnpm --filter @daex/web typecheck
pnpm --filter @daex/server typecheck
pnpm --filter @daex/web build
pnpm lint
```

注意：`pnpm verify` 可能卡住，不要把它当“全部通过”；用上面的分步命令 + 目标测试。

## 交付格式

每次回复必须写清：

```text
1. 改了什么
2. 改了哪些文件
3. 怎么验证
4. 验证结果（命令输出/截图/HTTP）
5. 哪些没验证
```

禁止只写“已完成”。

如果真实登录/真实服务器无法验证，明确写“未验证”，不要用 mock 结果冒充端到端。

---

## 备注

- 更完整的项目说明、架构、迁移、已踩坑和验收清单都在 `WORKBUDDY.md`。
- 先读文档，再改代码。
