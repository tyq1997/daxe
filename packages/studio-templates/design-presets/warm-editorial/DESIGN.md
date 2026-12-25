# Warm Editorial（温暖内容风）设计规范

## 1. 设计理念与视觉基调

受独立刊物与人文书店启发：以温润的米白纸感底色替代刺眼纯白，用深炭墨色文字与陶土橙（`#c2410c`）点缀重点，让长文、知识库与品牌故事页面拥有舒适的呼吸感。

- 气质关键词：温润、人文、耐读、克制温度。
- 适用场景：内容站、博客/专栏、知识门户、设计品牌官网。
- 排版策略：标题可用衬线字体凸显刊物感，正文与 UI 控件保持干净无衬线。

## 2. 语义化色板表

| Token | 浅色值 | 用途 |
| --- | --- | --- |
| `background` | `#faf7f2` | 暖纸白主画布 |
| `foreground` | `#1c1917` | 深炭墨色正文与标题 |
| `surface` | `#fffdf9` | 卡片、引述块与菜单表面 |
| `primary` | `#c2410c` | 陶土橙主按钮与关键链接 |
| `primary-foreground` | `#fffbeb` | 主按钮暖白文字 |
| `secondary` | `#f5f0e8` | 柔和米灰辅助区块 |
| `secondary-foreground` | `#292524` | 次级表面文字 |
| `muted` | `#f5f0e8` | 注释、表头与标签底色 |
| `muted-foreground` | `#78716c` | 作者信息、日期与副标题 |
| `accent` | `#ffedd5` | 精选徽章与浅暖强调 |
| `accent-foreground` | `#9a3412` | 强调背景深橙文字 |
| `border` | `#e7e0d6` | 暖灰纸感分割线 |
| `destructive` | `#b91c1c` | 错误提示与危险动作 |
| `destructive-foreground` | `#ffffff` | 危险动作反白文字 |

## 3. 字体与排版层级

- 展示字体：`Georgia, "Noto Serif SC", "Songti SC", serif`（用于 Hero 大标题或章节标题）。
- 正文字体：`Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif`。
- 基准字号：`15px`，行高 `1.7`，长文阅读列宽建议 `65ch` 以内。

## 4. 间距、圆角与边框规则

- 统一 `0.5rem`（`8px`）柔和圆角，强调留白与横向分割线节奏。
- 避免生硬冷灰阴影，优先通过 `#faf7f2` / `#fffdf9` 纸张层差与 `1px solid #e7e0d6` 表达层次。

## 5. 核心组件样式规范

- **按钮**：陶土橙实底主按钮 + 暖纸描边次按钮，hover 适度加深色相。
- **卡片**：轻盈暖白底色配暖灰细边框，适合文章摘要、案例卡片与特性介绍。
- **徽章与标签**：使用 `accent`（`#ffedd5`）底色和 `#9a3412` 文字标示栏目或精选标签。

## 6. AI 编码 Do's & Don'ts

- **Do**：保持色调一致的暖中性灰系（stone 色系），与陶土橙形成和谐呼应。
- **Do**：留出宽松的段落与模块上下间距，提升阅读质感。
- **Don't**：禁止混入冰冷科技蓝或高荧光色块破坏暖纸氛围。
- **Don't**：禁止使用纯黑纯白硬边分割线。
