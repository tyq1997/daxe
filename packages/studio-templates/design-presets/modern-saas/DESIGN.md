# Modern SaaS（现代 SaaS）设计规范

## 1. 设计理念与视觉基调

明亮通透、节奏清晰的现代云产品设计系统：以冷静的冷灰背景托举高识别度的靛蓝主色（`#4f46e5`），搭配舒展的圆角与克制的柔和阴影，传达专业、可靠且富有活力的产品体验。

- 气质关键词：清晰、可信、现代、轻盈。
- 适用场景：SaaS 官网、产品落地页、客户门户、协作工作台。
- 视觉重心：全屏中仅核心 CTA 与激活导航使用 `primary`，其余面积保持中性冷灰白。

## 2. 语义化色板表

| Token | 浅色值 | 用途 |
| --- | --- | --- |
| `background` | `#fcfcfd` | 全局浅冷白画布 |
| `foreground` | `#0f172a` | 标题、核心文案与数据数字 |
| `surface` | `#ffffff` | 卡片、导航条与浮层表面 |
| `primary` | `#4f46e5` | 核心操作按钮、高亮指示器 |
| `primary-foreground` | `#ffffff` | 靛蓝主色上的文字 |
| `secondary` | `#f1f5f9` | 次要按钮、信息容器 |
| `secondary-foreground` | `#1e293b` | 次级表面文字 |
| `muted` | `#f1f5f9` | 区块弱背景、骨架占位 |
| `muted-foreground` | `#64748b` | 描述文案、元信息、时间标签 |
| `accent` | `#eef2ff` | 轻量高亮徽章、选中态底色 |
| `accent-foreground` | `#3730a3` | 强调背景上的文字 |
| `border` | `#e2e8f0` | 细线边框、分割线 |
| `destructive` | `#e11d48` | 危险操作与校验错误 |
| `destructive-foreground` | `#ffffff` | 危险按钮文字 |

## 3. 字体与排版层级

- 正文字体：`Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif`
- 等宽字体：`"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`
- 基准字号：`14px`，Hero 主标题 `2.5rem~3.5rem`，行高 `1.12`，字重 `700`。
- 段落正文最大宽度建议控制在 `62ch` 以内，提升阅读扫描效率。

## 4. 间距、圆角与边框规则

- 卡片与主要交互圆角统一 `0.625rem`（`10px`），徽章/胶囊可用 `9999px`。
- 阴影以超轻量冷灰投影为主（如 `0 1px 2px rgba(15, 23, 42, 0.05)`），并辅以 `1px solid border`。
- 落地页各 Section 纵向间距保持 `64px~96px`，卡片网格间距 `20px~24px`。

## 5. 核心组件样式规范

- **按钮**：主按钮使用 `bg-primary text-primary-foreground` 与轻微阴影；次按钮使用 `border-border bg-surface`。
- **特性卡片**：纯白圆角卡片 + 顶部 `accent` 浅靛蓝图标底块 + 清晰的三行结构（标题 / 说明 / 可选动作）。
- **导航栏**：吸顶半透明表面 + `1px` 底边框，保持 ≤ 5 个主导航项。
- **徽章**：使用 `accent` 底色配 `accent-foreground` 文字展示版本或特性标签。

## 6. AI 编码 Do's & Don'ts

- **Do**：用留白和卡片分组突出产品价值主张，核心页面保留单一明确的 Haupt-CTA。
- **Do**：严格遵循语义化 Token，所有交互元素提供清晰 hover 与 focus-visible 态。
- **Don't**：禁止同时混用多种高饱和度主色（如同时大面积铺红/绿/紫/蓝）。
- **Don't**：禁止制造廉价紫粉霓虹渐变或过度模糊的发光背景。
