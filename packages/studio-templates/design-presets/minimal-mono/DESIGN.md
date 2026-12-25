# Minimal Mono（极简黑白）设计规范

## 1. 设计理念与视觉基调

追求**零装饰噪音**的高对比度黑白视觉语言：用留白、字重对比和 1px 细线边框替代大面积渐变与重阴影，让内容与交互状态一目了然。

- 气质关键词：冷静、精准、建筑感、克制。
- 适用场景：开发工具、文档站点、极简官网、轻量效率应用。
- 层次原则：通过 `background` → `secondary/muted` → `border` 三级灰阶建立层级，避免堆叠彩色块。

## 2. 语义化色板表

| Token | 浅色值 | 用途 |
| --- | --- | --- |
| `background` | `#ffffff` | 页面主画布背景 |
| `foreground` | `#0a0a0a` | 主标题与正文文字 |
| `surface` | `#ffffff` | 卡片、弹层与工具栏表面 |
| `primary` | `#111111` | 主按钮、关键激活状态 |
| `primary-foreground` | `#ffffff` | 主色上的反白文字 |
| `secondary` | `#f4f4f5` | 次按钮、轻量信息块 |
| `secondary-foreground` | `#18181b` | 次级表面文字 |
| `muted` | `#f4f4f5` | 表格表头、禁选/弱化容器 |
| `muted-foreground` | `#71717a` | 辅助说明、占位符、元数据 |
| `accent` | `#e4e4e7` | 悬停态与轻强调背景 |
| `accent-foreground` | `#09090b` | 强调态文字 |
| `border` | `#e5e5e5` | 分割线、卡片与输入框描边 |
| `destructive` | `#dc2626` | 删除、危险操作与错误提示 |
| `destructive-foreground` | `#ffffff` | 危险色按钮文字 |

## 3. 字体与排版层级

- 正文字体：`Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif`
- 等宽字体：`"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`
- 基准字号：`14px`，正文行高 `1.6`；数值列与代码片段使用 `tabular-nums`。
- 标题紧收字距：`h1` `2.25rem~3rem`（`-0.03em`），`h2` `1.5rem~2rem`（`-0.02em`），字重 `600`。

## 4. 间距、圆角与边框规则

- 间距遵循 `4px` 基栅格，组件内边距偏好 `12px / 16px / 24px`，区块间留白充足（`48px~96px`）。
- 圆角统一以 `0.375rem`（`6px`）为基准：`sm: 4px`, `md: 6px`, `lg: 8px`。
- 默认采用 `1px solid var(--color-border)` 描边区分容器，阴影仅用于下拉菜单与模态弹窗。

## 5. 核心组件样式规范

- **按钮**：主按钮黑底白字（hover 略提亮至 `#27272a`），次按钮灰底细描边，幽灵按钮仅 hover 显示 `accent`。
- **卡片**：纯白背景 + `1px` `border` 边框，无厚重阴影；卡片标题与描述对比度保持 ≥ 4.5:1。
- **表单与输入**：统一 `36px` 高度，聚焦态采用 `#111111` 描边与 `2px` 微弱外环。
- **标签与徽章**：默认 `secondary` 灰底或透明细框，语义错误仅在必要处使用 `destructive`。

## 6. AI 编码 Do's & Don'ts

- **Do**：始终引用语义化 CSS Token（`bg-background`、`text-foreground`、`border-border`、`bg-primary`）。
- **Do**：用对齐、字号与 1px 分割线组织信息密度，确保浅色/暗色切换时保持高对比度。
- **Don't**：禁止随意引入高饱和度渐变、大面积荧光阴影或多重嵌套描边卡片。
- **Don't**：禁止在页面上硬编码 `#000`/`#fff` 替代语义 Token。
