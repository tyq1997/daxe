import {
  isSafeRelativePath,
  type DesignPreset,
  type ResolvedTemplateFile,
  type TemplateManifest,
  type TemplateVariable,
} from '@daex/studio-core';

export type TemplateVariableValues = Record<string, string | boolean | number>;

export interface BuiltinTemplateVariables {
  projectName: string;
  projectSlug: string;
  projectTitle?: string;
  projectDescription?: string;
  packageManager?: string;
  designPresetId?: string;
  year?: number;
}

export interface TemplateVariableIssue {
  key: string;
  message: string;
}

/** 模板输出路径不安全错误（如路径穿越或绝对路径）。 */
export class TemplatePathUnsafeError extends Error {
  readonly path: string;

  constructor(path: string) {
    super(`变量替换后的输出路径不安全：${path}`);
    this.name = 'TemplatePathUnsafeError';
    this.path = path;
  }
}

/** 模板变量校验错误。 */
export class TemplateVariableValidationError extends Error {
  readonly issues: readonly TemplateVariableIssue[];

  constructor(issues: readonly TemplateVariableIssue[]) {
    super(`模板变量校验失败：${issues.map((i) => `${i.key}: ${i.message}`).join('; ')}`);
    this.name = 'TemplateVariableValidationError';
    this.issues = issues;
  }
}

const DESIGN_THEME_MARKER_RE =
  /\/\*\s*@daxe:design-theme:start\s*\*\/[\s\S]*?\/\*\s*@daxe:design-theme:end\s*\*\//g;

const DESIGN_CSS_VARS_MARKER_RE =
  /\/\*\s*@daxe:design-css-vars:start\s*\*\/[\s\S]*?\/\*\s*@daxe:design-css-vars:end\s*\*\//g;

const CONDITIONAL_BLOCK_RE =
  /\{\{#if\s+([a-zA-Z][a-zA-Z0-9_]*)\s*\}\}((?:(?!\{\{#if\s)[\s\S])*?)\{\{\/if\}\}/g;

export type TemplateEscapeMode = 'none' | 'html' | 'json' | 'js-string';

export interface RenderTemplateStringOptions {
  escapeMode?: TemplateEscapeMode;
}

const RAW_MUSTACHE_VAR_RE = /\{\{\{\s*([a-zA-Z][a-zA-Z0-9_]*)\s*\}\}\}/g;
const MUSTACHE_VAR_RE = /\{\{\s*([a-zA-Z][a-zA-Z0-9_]*)\s*\}\}/g;
const PATH_VAR_RE = /__([a-zA-Z][a-zA-Z0-9_]*)__/g;

/** 根据文件扩展名自动选择变量转义模式，防止引号/尖括号/反斜杠破坏生成文件语法。 */
export function inferTemplateEscapeMode(relativePath: string): TemplateEscapeMode {
  const lower = relativePath.toLowerCase();
  if (/\.json$/i.test(lower)) return 'json';
  if (/\.(?:html?|svg|xml)$/i.test(lower)) return 'html';
  if (/\.(?:[cm]?[jt]sx?)$/i.test(lower)) return 'js-string';
  return 'none';
}

/** 按目标文件语法转义模板变量文本。 */
export function escapeTemplateValue(raw: string, mode: TemplateEscapeMode): string {
  if (mode === 'none') return raw;
  if (mode === 'json') {
    return JSON.stringify(raw).slice(1, -1);
  }
  if (mode === 'html') {
    return raw
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }
  // js-string：同时安全覆盖单引号、双引号、模板字面量、换行与行分隔符
  return raw
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "\\'")
    .replace(/"/g, '\\"')
    .replace(/`/g, '\\`')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
    .replace(/\0/g, '\\0');
}

function validateSingleVariable(
  variable: TemplateVariable,
  raw: unknown,
  issues: TemplateVariableIssue[],
): string | boolean | number | undefined {
  if (raw === undefined || raw === null || (typeof raw === 'string' && raw.length === 0 && variable.required)) {
    if (variable.defaultValue !== undefined) return variable.defaultValue;
    if (variable.required) {
      issues.push({ key: variable.key, message: `缺少必填变量 "${variable.label}"` });
    }
    return '';
  }

  if (variable.type === 'string') {
    if (typeof raw !== 'string') {
      issues.push({ key: variable.key, message: `期望字符串类型` });
      return undefined;
    }
    if (variable.pattern) {
      let regex: RegExp | null = null;
      try {
        regex = new RegExp(variable.pattern);
      } catch {
        issues.push({ key: variable.key, message: `模板定义的 pattern 正则非法` });
        return undefined;
      }
      if (!regex.test(raw)) {
        issues.push({ key: variable.key, message: `取值不匹配正则约束 ${variable.pattern}` });
        return undefined;
      }
    }
    return raw;
  }

  if (variable.type === 'boolean') {
    if (typeof raw !== 'boolean') {
      issues.push({ key: variable.key, message: `期望布尔类型` });
      return undefined;
    }
    return raw;
  }

  if (variable.type === 'number') {
    if (typeof raw !== 'number' || !Number.isFinite(raw)) {
      issues.push({ key: variable.key, message: `期望有限数字类型` });
      return undefined;
    }
    return raw;
  }

  if (variable.type === 'select') {
    if (typeof raw !== 'string') {
      issues.push({ key: variable.key, message: `期望字符串枚举值` });
      return undefined;
    }
    const allowed = variable.options?.map((option) => option.value) ?? [];
    if (!allowed.includes(raw)) {
      issues.push({
        key: variable.key,
        message: `取值 "${raw}" 不在可选项 [${allowed.join(', ')}] 中`,
      });
      return undefined;
    }
    return raw;
  }

  return undefined;
}

/** 校验用户传入变量并合并模板默认值与内置系统变量。 */
export function resolveTemplateVariables(
  manifest: TemplateManifest,
  input: Record<string, unknown> = {},
  builtins: BuiltinTemplateVariables,
): TemplateVariableValues {
  const issues: TemplateVariableIssue[] = [];
  const resolved: TemplateVariableValues = {
    projectName: builtins.projectName,
    projectSlug: builtins.projectSlug,
    projectTitle: builtins.projectTitle ?? builtins.projectName,
    projectDescription: builtins.projectDescription ?? manifest.description,
    packageManager: builtins.packageManager ?? 'pnpm',
    designPresetId: builtins.designPresetId ?? manifest.defaultDesignPresetId ?? 'default',
    year: builtins.year ?? new Date().getFullYear(),
  };

  for (const variable of manifest.variables) {
    const provided = Object.prototype.hasOwnProperty.call(input, variable.key)
      ? input[variable.key]
      : undefined;
    const fallback =
      provided === undefined && Object.prototype.hasOwnProperty.call(resolved, variable.key)
        ? resolved[variable.key]
        : provided;
    const validated = validateSingleVariable(variable, fallback, issues);
    if (validated !== undefined) {
      resolved[variable.key] = validated;
    }
  }

  // 允许非声明的自定义标量变量透传，但忽略非法对象/函数值
  for (const [key, value] of Object.entries(input)) {
    if (Object.prototype.hasOwnProperty.call(resolved, key)) continue;
    if (typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) {
      resolved[key] = value;
    }
  }

  if (issues.length > 0) {
    throw new TemplateVariableValidationError(issues);
  }

  return resolved;
}

function isTruthyTemplateValue(value: string | boolean | number | undefined): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') return value.length > 0 && value !== 'false' && value !== '0';
  return false;
}

/** 渲染模板文本：支持 `{{#if key}}...{{else}}...{{/if}}`（含嵌套）、`{{{raw}}}` 与按上下文转义的 `{{key}}`。 */
export function renderTemplateString(
  content: string,
  vars: TemplateVariableValues,
  options: RenderTemplateStringOptions = {},
): string {
  const escapeMode: TemplateEscapeMode = options.escapeMode ?? 'none';
  let output = content;

  // 自内向外展开嵌套 `{{#if}}` 块，避免死循环设置安全上限
  for (let pass = 0; pass < 16; pass++) {
    let changed = false;
    output = output.replace(CONDITIONAL_BLOCK_RE, (fullMatch, rawKey: string, body: string) => {
      if (!Object.prototype.hasOwnProperty.call(vars, rawKey)) {
        return fullMatch;
      }
      changed = true;
      const elseIndex = body.indexOf('{{else}}');
      const truthyPart = elseIndex >= 0 ? body.slice(0, elseIndex) : body;
      const falsyPart = elseIndex >= 0 ? body.slice(elseIndex + '{{else}}'.length) : '';
      return isTruthyTemplateValue(vars[rawKey]) ? truthyPart : falsyPart;
    });
    if (!changed) break;
  }

  output = output.replace(RAW_MUSTACHE_VAR_RE, (fullMatch, key: string) => {
    if (!Object.prototype.hasOwnProperty.call(vars, key)) {
      return fullMatch;
    }
    return String(vars[key] ?? '');
  });

  output = output.replace(MUSTACHE_VAR_RE, (fullMatch, key: string) => {
    if (!Object.prototype.hasOwnProperty.call(vars, key)) {
      return fullMatch;
    }
    return escapeTemplateValue(String(vars[key] ?? ''), escapeMode);
  });

  return output;
}

/** 根据 `DesignPreset` 推导 Tailwind v4 `@theme` CSS 片段。 */
export function buildTailwindThemeBlock(preset: DesignPreset): string {
  if (preset.tailwindThemeCss && preset.tailwindThemeCss.trim().length > 0) {
    return preset.tailwindThemeCss.trim();
  }
  const p = preset.palette;
  const t = preset.typography;
  const lines = [
    '@theme {',
    `  --color-background: ${p.background};`,
    `  --color-foreground: ${p.foreground};`,
    `  --color-surface: ${p.background};`,
    `  --color-primary: ${p.primary};`,
    `  --color-primary-foreground: ${p.primaryForeground ?? '#ffffff'};`,
    `  --color-secondary: ${p.secondary ?? p.muted ?? p.background};`,
    `  --color-secondary-foreground: ${p.foreground};`,
    `  --color-muted: ${p.muted ?? p.secondary ?? p.background};`,
    `  --color-muted-foreground: ${p.foreground};`,
    `  --color-accent: ${p.accent ?? p.primary};`,
    `  --color-accent-foreground: ${p.primaryForeground ?? p.foreground};`,
    `  --color-border: ${p.border ?? '#e5e5e5'};`,
    `  --color-destructive: ${p.destructive ?? '#dc2626'};`,
    `  --color-destructive-foreground: #ffffff;`,
    `  --font-sans: ${t.fontSans};`,
    ...(t.fontMono ? [`  --font-mono: ${t.fontMono};`] : []),
    ...(t.fontDisplay ? [`  --font-display: ${t.fontDisplay};`] : []),
    `  --radius-sm: calc(${t.radius} * 0.75);`,
    `  --radius-md: ${t.radius};`,
    `  --radius-lg: calc(${t.radius} * 1.25);`,
    '}',
  ];
  return lines.join('\n');
}

/** 根据 `DesignPreset` 生成通用 `:root` CSS 变量片段（供非 Tailwind 静态模板使用）。 */
export function buildDesignCssVarsBlock(preset: DesignPreset): string {
  const p = preset.palette;
  const t = preset.typography;
  const lines = [
    ':root {',
    `  --color-background: ${p.background};`,
    `  --color-foreground: ${p.foreground};`,
    `  --color-surface: ${p.background};`,
    `  --color-primary: ${p.primary};`,
    `  --color-primary-foreground: ${p.primaryForeground ?? '#ffffff'};`,
    `  --color-secondary: ${p.secondary ?? p.muted ?? p.background};`,
    `  --color-muted: ${p.muted ?? p.secondary ?? p.background};`,
    `  --color-muted-foreground: ${p.foreground};`,
    `  --color-accent: ${p.accent ?? p.primary};`,
    `  --color-border: ${p.border ?? '#e5e5e5'};`,
    `  --color-destructive: ${p.destructive ?? '#dc2626'};`,
    `  --font-sans: ${t.fontSans};`,
    ...(t.fontMono ? [`  --font-mono: ${t.fontMono};`] : []),
    ...(t.fontDisplay ? [`  --font-display: ${t.fontDisplay};`] : []),
    `  --font-size-base: ${t.baseSizePx}px;`,
    `  --radius-md: ${t.radius};`,
    '}',
  ];
  return lines.join('\n');
}

/** 将所选视觉风格注入带有 `@daxe:design-theme` 或 `@daxe:design-css-vars` 标记的样式文本。 */
export function applyDesignPresetToContent(
  _relativePath: string,
  content: string,
  preset: DesignPreset,
): string {
  let next = content;
  if (DESIGN_THEME_MARKER_RE.test(next)) {
    DESIGN_THEME_MARKER_RE.lastIndex = 0;
    const themeBlock = buildTailwindThemeBlock(preset);
    next = next.replace(
      DESIGN_THEME_MARKER_RE,
      `/* @daxe:design-theme:start */\n${themeBlock}\n/* @daxe:design-theme:end */`,
    );
  }
  if (DESIGN_CSS_VARS_MARKER_RE.test(next)) {
    DESIGN_CSS_VARS_MARKER_RE.lastIndex = 0;
    const cssVarsBlock = buildDesignCssVarsBlock(preset);
    next = next.replace(
      DESIGN_CSS_VARS_MARKER_RE,
      `/* @daxe:design-css-vars:start */\n${cssVarsBlock}\n/* @daxe:design-css-vars:end */`,
    );
  }
  return next;
}

function renderTemplatePath(relativePath: string, vars: TemplateVariableValues): string {
  const replaced = renderTemplateString(relativePath, vars).replace(
    PATH_VAR_RE,
    (fullMatch, key: string) => {
      if (!Object.prototype.hasOwnProperty.call(vars, key)) return fullMatch;
      return String(vars[key] ?? '');
    },
  );
  if (!isSafeRelativePath(replaced)) {
    throw new TemplatePathUnsafeError(replaced);
  }
  return replaced;
}

/** 批量渲染模板文件集合（文本变量替换 + 设计风格 CSS 注入；二进制原样保留）。 */
export function renderTemplateFiles(
  files: readonly ResolvedTemplateFile[],
  vars: TemplateVariableValues,
  preset?: DesignPreset | null,
): ResolvedTemplateFile[] {
  return files.map((file) => {
    const nextPath = renderTemplatePath(file.relativePath, vars);
    if (typeof file.content !== 'string') {
      return { relativePath: nextPath, content: file.content };
    }
    const escapeMode = inferTemplateEscapeMode(nextPath);
    let nextContent = renderTemplateString(file.content, vars, { escapeMode });
    if (preset && /\.(css|scss|less|pcss)$/i.test(nextPath)) {
      nextContent = applyDesignPresetToContent(nextPath, nextContent, preset);
    }
    return { relativePath: nextPath, content: nextContent };
  });
}
