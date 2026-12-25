# Nordic Studio（北欧清新创意）设计规范

## 1. 设计理念与视觉基调

轻盈自然的北欧设计工作室美学：以极淡灰绿（`#f6f8f7`）为底，融合森林青（`#0f766e`）的沉静力量与暖琥珀（`#d97706`）的画龙点睛，大圆角与通透留白营造友好、有品味且不过度喧闹的创意界面。

- 气质关键词：自然、通透、松弛、现代手作感。
- 适用场景：设计工作室网站、作品集、独立品牌、创意效率工具。
- 配色比例：75% 浅灰绿画布与白表面、15% 森林墨绿文字与边框、8% 森林青、2% 暖琥珀强调。

## 2. 语义化色板表

| Token | 浅色值 | 用途 |
| --- | --- | --- |
| `background` | `#f6f8f7` | 浅灰绿主画布 |
| `foreground` | `#132a23` | 深森墨绿标题与正文 |
| `surface` | `#ffffff` | 卡片、工具栏与弹窗表面 |
| `primary` | `#0f766e` | 森林青主按钮与激活导航 |
| `primary-foreground` | `#ffffff` | 主色反白文字 |
| `secondary` | `#e6efec` | 雾绿柔和辅助区块 |
| `secondary-foreground` | `#1f4238` | 次级表面文字 |
| `muted` | `#e6efec` | 表格头与轻底色 |
| `muted-foreground` | `#4d6b61` | 辅助说明与标签文字 |
| `accent` | `#d97706` | 暖琥珀亮点徽章与状态提醒 |
| `accent-foreground` | `#ffffff` | 琥珀强调上的反白文字 |
| `border` | `#d1dfda` | 浅雾绿细线边框 |
| `destructive` | `#be123c` | 危险操作与错误提示 |
| `destructive-foreground` | `#ffffff` | 危险按钮文字 |

## 3. 字体与排版层级

- 正文字体：`Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif`
- 等宽字体：`"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`
- 基准字号：`14px`，标题字重 `600` 搭配宽松行距，呈现轻盈舒展感。

## 4. 间距、圆角与边框规则

- 舒朗圆角基准 `0.75rem`（`12px`），按钮与输入框可用 `0.5rem~0.75rem`。
- 模块内边距充裕（`24px~32px`），边框保持柔和低对比（`#d1dfda`）。

## 5. 核心组件样式规范

- **按钮**：森林青主按钮（圆润边角）与白底雾绿边次按钮。
- **卡片**：大圆角纯白卡片，悬浮轻微上浮或边框加深至 `#9fc0b5`。
- **徽章**：少量使用暖琥珀 `accent` 点亮“精选 / 新增”标签，其余保持 `secondary`。

## 6. AI 编码 Do's & Don'ts

- **Do**：用浅雾绿中性色统一边框与次级背景，避免纯冷灰割裂自然质感。
- **Do**：克制使用暖琥珀 `accent`，让它只出现在真正需要目光停留的节点。
- **Don't**：禁止大面积铺陈高饱和琥珀背景导致视觉疲劳。
- **Don't**：禁止使用生硬直角与厚重黑色投影。
