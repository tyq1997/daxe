import { useMemo, type CSSProperties, type ReactElement } from 'react';
import type { StudioDesignPreset, StudioTemplateItem } from './contracts.ts';

export type TemplateVisualArchetype = 'admin' | 'landing' | 'tool' | 'generic';

export interface ResolvedVisualTheme {
  id: string;
  name: string;
  isDark: boolean;
  bg: string;
  surface: string;
  surfaceAlt: string;
  fg: string;
  mutedFg: string;
  primary: string;
  primaryFg: string;
  accent: string;
  accentFg: string;
  border: string;
  radius: string;
  fontSans: string;
  fontDisplay: string;
  swatches: readonly string[];
}

function parseHexColor(color: string | undefined): [number, number, number] | null {
  if (!color) return null;
  const clean = color.trim().replace(/^#/, '');
  if (/^[0-9a-f]{3}$/i.test(clean)) {
    return [
      parseInt(clean[0]! + clean[0]!, 16),
      parseInt(clean[1]! + clean[1]!, 16),
      parseInt(clean[2]! + clean[2]!, 16),
    ];
  }
  if (/^[0-9a-f]{6}$/i.test(clean)) {
    return [
      parseInt(clean.slice(0, 2), 16),
      parseInt(clean.slice(2, 4), 16),
      parseInt(clean.slice(4, 6), 16),
    ];
  }
  return null;
}

function relativeLuminance(color: string | undefined): number | null {
  const rgb = parseHexColor(color);
  if (!rgb) return null;
  const toLinear = (v: number): number => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * toLinear(rgb[0]) + 0.7152 * toLinear(rgb[1]) + 0.0722 * toLinear(rgb[2]);
}

function contrastInk(bgColor: string, fallback = '#ffffff'): string {
  const lum = relativeLuminance(bgColor);
  if (lum === null) return fallback;
  return lum > 0.42 ? '#0f172a' : '#ffffff';
}

function isDarkHex(color: string | undefined): boolean {
  const lum = relativeLuminance(color);
  return lum !== null ? lum < 0.32 : false;
}

/**
 * 将选中的 `DESIGN.md` 视觉风格预设归一化为实时可视化预览所需的完整 CSS 变量集。
 * 兼容内置 6 套预设、用户上传自定义 DESIGN.md 以及「不使用预设」的默认中性风格。
 */
export function resolveVisualTheme(preset: StudioDesignPreset | null | undefined): ResolvedVisualTheme {
  if (!preset) {
    return {
      id: 'default',
      name: '模板默认风格',
      isDark: false,
      bg: '#ffffff',
      surface: '#f8fafc',
      surfaceAlt: '#f1f5f9',
      fg: '#0f172a',
      mutedFg: '#64748b',
      primary: '#18181b',
      primaryFg: '#ffffff',
      accent: '#e2e8f0',
      accentFg: '#0f172a',
      border: '#e2e8f0',
      radius: '8px',
      fontSans: 'Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif',
      fontDisplay: 'Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", sans-serif',
      swatches: ['#ffffff', '#0f172a', '#18181b', '#e2e8f0'],
    };
  }

  const bg = preset.palette.background || '#ffffff';
  const isDark = preset.themeMode === 'dark' || isDarkHex(bg);
  const fg = preset.palette.foreground || (isDark ? '#fafafa' : '#0f172a');
  const primary = preset.palette.primary || (isDark ? '#22d3ee' : '#111111');
  const primaryFg = preset.palette.primaryForeground || contrastInk(primary);
  const border = preset.palette.border || (isDark ? '#27272a' : '#e2e8f0');
  const secondary = preset.palette.secondary || preset.palette.muted || (isDark ? '#18181b' : '#f4f4f5');
  const surface = isDark ? secondary : bg === '#ffffff' ? '#f9fafb' : '#ffffff';
  const surfaceAlt = secondary;
  const accent = preset.palette.accent || (isDark ? primary : secondary);
  const accentFg = contrastInk(accent, isDark ? '#09090b' : fg);
  const mutedFg = isDark ? 'rgba(244, 244, 245, 0.68)' : 'rgba(15, 23, 42, 0.62)';
  const fontSans = preset.typography.fontSans || 'Inter, system-ui, sans-serif';
  const fontDisplay = preset.typography.fontDisplay || fontSans;
  const radius = preset.typography.radius || '8px';

  return {
    id: preset.id,
    name: preset.name,
    isDark,
    bg,
    surface,
    surfaceAlt,
    fg,
    mutedFg,
    primary,
    primaryFg,
    accent,
    accentFg,
    border,
    radius,
    fontSans,
    fontDisplay,
    swatches: preset.previewSwatches.length > 0 ? preset.previewSwatches : [bg, fg, primary, border],
  };
}

/** 根据模板 ID、分类与标签识别其可视化骨架原型（兼容官方模板与用户上传/市场模板）。 */
export function resolveTemplateArchetype(template: StudioTemplateItem): TemplateVisualArchetype {
  const id = template.id.toLowerCase();
  const cat = (template.category ?? '').toLowerCase();
  const tags = template.tags.map((t) => t.toLowerCase());
  if (id.includes('admin') || cat === 'admin' || tags.some((t) => t.includes('admin') || t.includes('dashboard'))) {
    return 'admin';
  }
  if (id.includes('static') || cat === 'lightweight' || tags.some((t) => t === 'tool' || t.includes('轻量'))) {
    return 'tool';
  }
  if (id.includes('react') || cat === 'starter' || tags.some((t) => t === 'landing' || t.includes('官网'))) {
    return 'landing';
  }
  return 'generic';
}

function readVarString(
  variables: Readonly<Record<string, string | boolean | number>> | undefined,
  keys: readonly string[],
  fallback: string,
): string {
  if (!variables) return fallback;
  for (const key of keys) {
    const raw = variables[key];
    if (typeof raw === 'string' && raw.trim()) return raw.trim();
  }
  return fallback;
}

function themeCssVars(theme: ResolvedVisualTheme): CSSProperties {
  return {
    '--vp-bg': theme.bg,
    '--vp-surface': theme.surface,
    '--vp-surface-alt': theme.surfaceAlt,
    '--vp-fg': theme.fg,
    '--vp-muted': theme.mutedFg,
    '--vp-primary': theme.primary,
    '--vp-primary-fg': theme.primaryFg,
    '--vp-accent': theme.accent,
    '--vp-accent-fg': theme.accentFg,
    '--vp-border': theme.border,
    '--vp-radius': theme.radius,
    '--vp-font-sans': theme.fontSans,
    '--vp-font-display': theme.fontDisplay,
  } as CSSProperties;
}

function FormaArtwork() {
  return (
    <svg viewBox="0 0 390 370" fill="none" aria-hidden="true">
      {Array.from({ length: 72 }, (_, i) => {
        const t = i / 71;
        const angle = t * 5.7 + 0.9;
        const x = 198 + 58 * Math.cos(angle);
        const y = 181 + 62 * Math.sin(angle);
        return (
          <ellipse key={i} cx={x} cy={y}
            rx={97 + 18 * Math.sin(angle)} ry={49 + 35 * Math.sin(angle - 0.5)}
            transform={`rotate(${t * 245 - 37} ${x} ${y})`}
            fill={`color-mix(in srgb, currentColor ${60 + 36 * Math.sin(angle + 1)}%, ${t < 0.5 ? '#231255' : 'white'})`}
            stroke="color-mix(in srgb, currentColor 35%, white)" strokeWidth="1.5" />
        );
      })}
    </svg>
  );
}

export function StudioSwatches({ presets, value, onChange }: {
  presets: readonly StudioDesignPreset[];
  value?: string | null;
  onChange: (id: string) => void;
}) {
  return (
    <div className="st-swatch-grid" data-testid="studio-design-preset-grid">
      {presets.map((preset) => {
        const theme = resolveVisualTheme(preset);
        return (
          <button key={preset.id} type="button" aria-pressed={value === preset.id}
            title={preset.description} data-testid={`studio-preset-${preset.id}`} onClick={() => onChange(preset.id)}>
            <span className="st-swatch-tile" style={themeCssVars(theme)} aria-hidden="true">
              <b>Aa</b>
              {[theme.primary, theme.accent, theme.surface].map((color, i) => (
                <i key={i} style={{ backgroundColor: color }} />
              ))}
            </span>
            <span>{preset.name}</span>
          </button>
        );
      })}
    </div>
  );
}

export interface StudioTemplateMockupProps {
  template: StudioTemplateItem;
  preset: StudioDesignPreset | null;
  variables?: Readonly<Record<string, string | boolean | number>>;
  size: 'card' | 'stage';
  viewport?: 'desktop' | 'mobile';
}

/**
 * 可视化动态模板缩略图 / 实时预览画布：
 * 随选中的 `DESIGN.md` 视觉风格（背景/文字/主色/圆角/字体/深浅色）与模板参数实时变化。
 */
export function StudioTemplateMockup({
  template,
  preset,
  variables,
  size,
  viewport = 'desktop',
}: StudioTemplateMockupProps): ReactElement {
  const theme = useMemo(() => resolveVisualTheme(preset), [preset]);
  const archetype = useMemo(() => resolveTemplateArchetype(template), [template]);
  const styleVars = useMemo(() => themeCssVars(theme), [theme]);

  const defaults = Object.fromEntries(template.variables.map((v) => [v.key, v.defaultValue ?? '']));
  const values = { ...defaults, ...variables };
  const titleText = readVarString(
    values,
    ['projectTitle', 'siteTitle', 'pageTitle', 'appTitle', 'brandName', 'title', 'name'],
    archetype === 'admin'
      ? 'Orbit'
      : archetype === 'tool'
        ? 'JSON Studio'
        : archetype === 'landing'
          ? 'Forma'
          : template.name,
  );
  const subtitleText = readVarString(
    values,
    ['projectDescription', 'tagline', 'subtitle', 'description', 'summary'],
    archetype === 'admin'
      ? '实时指标总览与记录管理'
      : archetype === 'tool'
        ? '轻量级单页工具与交互原型'
        : '用可视化工作台快速构建现代 Web 应用',
  );
  const actionText = readVarString(
    values,
    ['accentLabel', 'primaryAction', 'ctaText', 'buttonText'],
    archetype === 'admin' ? '新建记录' : archetype === 'tool' ? '格式化' : '探索功能',
  );

  return (
    <div
      className={`st-vp st-vp--${size} st-vp--${archetype}${viewport === 'mobile' ? ' is-mobile' : ''}${theme.isDark ? ' is-dark' : ' is-light'}`}
      style={styleVars}
      data-preset-id={theme.id}
      data-archetype={archetype}
      data-theme-mode={theme.isDark ? 'dark' : 'light'}
      data-testid={size === 'card' ? `studio-template-thumb-${template.id}` : 'studio-live-preview-canvas'}
    >
      {archetype === 'admin' && (
        <div className="st-mini st-mini-admin">
          <aside><strong>◈ {titleText}</strong><span>数据概览</span><span>业务台账</span><span>系统设置</span></aside>
          <div>
            <b>数据概览</b>
            <div className="st-mini-metrics">
              <span>总访问量<b>28,460</b>↗ 12.5%</span>
              <span>活跃用户<b>6,218</b>↗ 8.3%</span>
              <span>转化率<b>8.92%</b>↗ 4.2%</span>
            </div>
            <div className="st-mini-chart">访问趋势
              <svg viewBox="0 0 300 90" aria-hidden="true" preserveAspectRatio="none">
                <path d="M0 72 C25 72 25 36 50 48 S80 17 100 34 S130 74 150 42 S178 5 200 24 S225 46 250 18 S285 20 300 6 V90 H0Z"
                  fill="currentColor" fillOpacity=".12" stroke="currentColor" strokeWidth="2" />
              </svg>
            </div>
          </div>
        </div>
      )}
      {archetype === 'landing' && (
        <div className={'st-mini st-mini-landing' + (values.layoutStyle === 'centered' ? ' is-centered' : '')}>
          <header><b>✳ {titleText}</b><span>产品　　 功能</span><em>开始使用</em></header>
          <div><strong>让创意，<br />自然发生。</strong><p>{subtitleText}</p><em>{actionText} →</em></div>
          <FormaArtwork />
        </div>
      )}
      {archetype === 'tool' && (
        <div className="st-mini st-mini-tool">
          <header><b><i>{'{ }'}</i> {titleText}</b><span>本地处理</span></header>
          <div><b>编辑器　  预览</b>
            <pre>{'{\n  "name": "Daxe",\n  "version": "1.0.0",\n  "tools": ["JSON", "Text"]\n}'}</pre>
          </div>
          <footer><em>{actionText}</em>清空<span>有效 JSON</span></footer>
        </div>
      )}
      {archetype === 'generic' && (
        <div className="st-vp-landing">
          <div className="st-vp-nav">
            <div className="st-vp-brand">
              <span className="st-vp-brand__dot" />
              <span className="st-vp-brand__name">{titleText}</span>
            </div>
            <span className="st-vp-btn-primary">{actionText}</span>
          </div>
          <div className="st-vp-hero">
            <span className="st-vp-pill">{theme.name}</span>
            <strong className="st-vp-hero__title st-vp-display">{titleText}</strong>
            <p className="st-vp-hero__desc st-vp-muted">{subtitleText}</p>
          </div>
          <div className="st-vp-feature-grid st-vp-feature-grid--two">
            <div className="st-vp-feature-card">
              <span className="st-vp-feature-icon" />
              <span className="st-vp-bar st-vp-bar--lg" />
            </div>
            <div className="st-vp-feature-card">
              <span className="st-vp-feature-icon" />
              <span className="st-vp-bar st-vp-bar--md" />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
