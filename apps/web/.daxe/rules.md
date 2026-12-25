# Daxe 管理后台 (admin.daxe.online) 开发约定（Daxe Studio）

## 项目概览

- 项目类型：`web`
- 运行适配器：`generic-web`
- 包管理器：`npm`
- 配置文件：`.daxe/project.yaml`
- 视觉规范：`.daxe/DESIGN.md`

## 常用命令

- 安装依赖：`npm install`
- 开发预览：`npm run dev`
- 类型检查：`npm run typecheck`
- 生产构建：`npm run build`

## AI 协作与安全规范

- 所有 UI 改动必须遵循 `.daxe/DESIGN.md` 与已有语义化 CSS Token。
- 严禁在 `.daxe/project.yaml` 或源码中写入明文 API Key / Token / 私钥；仅使用 `secret://` 引用。
- 预览页面运行在独立跨源沙箱代理中，禁止尝试访问宿主 `localStorage['daex.token']` 或 `window.daexDesktop`。
- 每次较大改动后建议执行类型检查与构建验证，并保持改动范围聚焦。
- 本规范文件位于 `.daxe/rules.md`，可按团队需要自由补充。

## AI 自主验证闭环（必须遵守）

- 标准闭环：**修改代码 → `studio_get_status` 等 HMR/预览就绪 → `studio_get_errors` 确认 0 错误 → `studio_capture_preview` 截图肉眼自检排版/白屏 → 如有用户批注则调 `studio_resolve_annotation` 核销**。
- 修改代码后必须调用 `studio_get_status`，确认 `phase=ready` 且 `hmrReady=true`（或对应的预览已重新就绪），再继续后续验证。
- 必须调用 `studio_get_errors` 并确认 `errorCount=0`；仍存在编译、控制台或网络错误时先修复，不得直接宣告完成。
- 必须调用 `studio_capture_preview` 获取截图并实际检查页面：确认不是白屏、布局没有溢出/重叠、关键文案与交互区域正常可见。
- 验收前先调用 `studio_list_annotations` 拉取 `pending` 批注；逐条修复后调用 `studio_resolve_annotation` 写入核销说明，未核销的批注视为未完成。
- 若工具返回中文参数错误、权限确认单或构建失败，先按提示处理或请求授权；不得伪造截图、错误数或核销结果。
