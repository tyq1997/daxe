import { existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import ts from 'typescript';

/** 注入到开发态 DOM 元素的源码定位属性名（格式：`<relPath>:<line>:<col>`）。 */
export const DAXE_LOC_ATTR = 'data-daxe-loc' as const;
/** 注入到开发态 DOM 元素的组件名称属性名。 */
export const DAXE_COMP_ATTR = 'data-daxe-comp' as const;

export interface SourceLocTransformContext {
  root: string;
  filePath: string;
  relPath: string;
}

export interface SourceLocTransformResult {
  code: string;
  injectedCount: number;
  changed: boolean;
}

/**
 * 框架级源码定位转换器扩展口：
 * - 内置 `jsx`（覆盖 `.tsx` / `.jsx` / 含 JSX 的 `.ts` / `.js`）；
 * - 预留 `vue`（SFC `<template>`）与 `svelte` 扩展槽位，后续无需改动插件主流程。
 */
export interface SourceLocFrameworkTransform {
  readonly id: string;
  readonly extensions: readonly string[];
  transform(code: string, ctx: SourceLocTransformContext): SourceLocTransformResult | null;
}

export interface DaxeStudioSourceLocPluginOptions {
  /** 项目根目录，用于计算相对路径（默认使用 Vite `config.root`）。 */
  root?: string;
  /** 可选扩展框架转换器（如 Vue SFC / Svelte）。 */
  extraFrameworks?: readonly SourceLocFrameworkTransform[];
}

interface TextInsertion {
  pos: number;
  text: string;
}

const INTRINSIC_TAG_RE = /^[a-z][a-zA-Z0-9:-]*$/;

const JSX_EXTENSIONS = new Set(['.jsx', '.tsx']);
const MAYBE_JSX_EXTENSIONS = new Set(['.js', '.ts', '.mjs', '.mts']);

function escapeAttrValue(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function normalizeRelativePath(root: string, filePath: string): string {
  const absRoot = resolve(root);
  const absFile = isAbsolute(filePath) ? resolve(filePath) : resolve(absRoot, filePath);
  const rel = relative(absRoot, absFile).split(sep).join('/');
  if (!rel || rel.startsWith('../') || rel === '..') {
    return absFile.split(sep).join('/');
  }
  return rel;
}

function resolveScriptKind(filePath: string): ts.ScriptKind {
  const ext = extname(filePath).toLowerCase();
  if (ext === '.tsx') return ts.ScriptKind.TSX;
  if (ext === '.jsx') return ts.ScriptKind.JSX;
  if (ext === '.ts' || ext === '.mts' || ext === '.cts') return ts.ScriptKind.TSX;
  return ts.ScriptKind.JSX;
}

function isLikelyComponentName(name: string | undefined): name is string {
  return Boolean(name && /^[A-Z][A-Za-z0-9_$]*$/.test(name));
}

function extractCallWrapperComponentName(expr: ts.Expression): string | undefined {
  // 支持 forwardRef(function Foo() {}) / memo(function Bar() {})
  if (ts.isCallExpression(expr) && expr.arguments.length > 0) {
    const firstArg = expr.arguments[0];
    if (firstArg && ts.isFunctionExpression(firstArg) && firstArg.name) {
      return firstArg.name.text;
    }
  }
  return undefined;
}

function getEnclosingComponentName(node: ts.Node, inherited: string | undefined): string | undefined {
  if (ts.isFunctionDeclaration(node) && node.name && isLikelyComponentName(node.name.text)) {
    return node.name.text;
  }
  if (ts.isClassDeclaration(node) && node.name && isLikelyComponentName(node.name.text)) {
    return node.name.text;
  }
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
    const candidate = node.name.text;
    if (isLikelyComponentName(candidate)) {
      return candidate;
    }
    if (node.initializer) {
      const wrapped = extractCallWrapperComponentName(node.initializer);
      if (isLikelyComponentName(wrapped)) return wrapped;
    }
  }
  if (ts.isFunctionExpression(node) && node.name && isLikelyComponentName(node.name.text)) {
    return node.name.text;
  }
  if (ts.isMethodDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'render') {
    return inherited;
  }
  return inherited;
}

function hasExistingAttribute(
  attributes: ts.JsxAttributes,
  attrName: string,
): boolean {
  for (const prop of attributes.properties) {
    if (ts.isJsxAttribute(prop) && ts.isIdentifier(prop.name) && prop.name.text === attrName) {
      return true;
    }
  }
  return false;
}

function getJsxTagText(tagName: ts.JsxTagNameExpression, sourceFile: ts.SourceFile): string {
  if (ts.isIdentifier(tagName)) return tagName.text;
  return tagName.getText(sourceFile);
}

/**
 * 纯函数 JSX/TSX AST 源码定位转换：
 * - 解析 JSX/TSX AST，为所有原生 DOM/SVG 元素节点注入 `data-daxe-loc="<relPath>:<line>:<col>"`；
 * - 若处于具名 React 组件作用域内，同步注入 `data-daxe-comp="<ComponentName>"`；
 * - 跳过 `Fragment` / 非原生自定义组件（避免向 `StrictMode`、`Suspense`、`Provider` 注入非法 props）；
 * - 仅在标签名后同行插入属性，不增删换行，保持原文件行号完全一致。
 */
export function transformJsxSourceLoc(
  code: string,
  filePath: string,
  options: { root?: string } = {},
): SourceLocTransformResult {
  const cleanFilePath = filePath.split('?')[0] ?? filePath;
  const ext = extname(cleanFilePath).toLowerCase();
  if (!JSX_EXTENSIONS.has(ext) && !MAYBE_JSX_EXTENSIONS.has(ext)) {
    return { code, injectedCount: 0, changed: false };
  }
  // 对于非 .jsx/.tsx 文件，若不包含 '<' 直接快速跳过，避免无谓 AST 解析开销
  if (!JSX_EXTENSIONS.has(ext) && !code.includes('<')) {
    return { code, injectedCount: 0, changed: false };
  }

  const root = options.root ?? process.cwd();
  const relPath = normalizeRelativePath(root, cleanFilePath);
  const sourceFile = ts.createSourceFile(
    cleanFilePath,
    code,
    ts.ScriptTarget.Latest,
    true,
    resolveScriptKind(cleanFilePath),
  );

  const insertions: TextInsertion[] = [];

  const visit = (node: ts.Node, currentComponent: string | undefined): void => {
    const nextComponent = getEnclosingComponentName(node, currentComponent);

    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tagText = getJsxTagText(node.tagName, sourceFile);
      if (
        INTRINSIC_TAG_RE.test(tagText) &&
        !hasExistingAttribute(node.attributes, DAXE_LOC_ATTR)
      ) {
        const startPos = node.getStart(sourceFile);
        const { line, character } = sourceFile.getLineAndCharacterOfPosition(startPos);
        const locValue = `${relPath}:${line + 1}:${character + 1}`;
        const hasCompAttr = hasExistingAttribute(node.attributes, DAXE_COMP_ATTR);
        const compSuffix =
          nextComponent && !hasCompAttr
            ? ` ${DAXE_COMP_ATTR}="${escapeAttrValue(nextComponent)}"`
            : '';
        insertions.push({
          pos: node.tagName.end,
          text: ` ${DAXE_LOC_ATTR}="${escapeAttrValue(locValue)}"${compSuffix}`,
        });
      }
    }

    ts.forEachChild(node, (child) => visit(child, nextComponent));
  };

  visit(sourceFile, undefined);

  if (insertions.length === 0) {
    return { code, injectedCount: 0, changed: false };
  }

  // 倒序插入确保前面的字符偏移量不受影响
  insertions.sort((a, b) => b.pos - a.pos);
  let output = code;
  for (const ins of insertions) {
    output = output.slice(0, ins.pos) + ins.text + output.slice(ins.pos);
  }

  return {
    code: output,
    injectedCount: insertions.length,
    changed: true,
  };
}

/** 内置 JSX/TSX 转换器。 */
export const jsxSourceLocTransform: SourceLocFrameworkTransform = {
  id: 'jsx',
  extensions: ['.tsx', '.jsx', '.ts', '.js', '.mts', '.mjs'],
  transform(code, ctx) {
    const res = transformJsxSourceLoc(code, ctx.filePath, { root: ctx.root });
    return res.changed ? res : null;
  },
};

/** 预留 Vue SFC 扩展槽位（当前不改写，便于后续接入 `@vue/compiler-sfc`）。 */
export const vueSourceLocTransformPlaceholder: SourceLocFrameworkTransform = {
  id: 'vue',
  extensions: ['.vue'],
  transform() {
    return null;
  },
};

/** 预留 Svelte 扩展槽位（当前不改写，便于后续接入 `svelte/compiler`）。 */
export const svelteSourceLocTransformPlaceholder: SourceLocFrameworkTransform = {
  id: 'svelte',
  extensions: ['.svelte'],
  transform() {
    return null;
  },
};

export interface ViteMinimalPlugin {
  name: string;
  apply: 'serve';
  enforce: 'pre';
  configResolved(config: { root: string }): void;
  transform(code: string, id: string): { code: string; map: null } | null;
}

/**
 * Daxe Studio Vite 开发态 AST 源码定位插件：
 * - `apply: 'serve'`：仅开发态生效，生产构建 `vite build` 零注入、零体积开销；
 * - `enforce: 'pre'`：在 `@vitejs/plugin-react` / esbuild 编译 JSX 前完成精确行列号注入；
 * - 不修改磁盘上的任何用户源码文件。
 */
export function daxeStudioSourceLocPlugin(
  options: DaxeStudioSourceLocPluginOptions = {},
): ViteMinimalPlugin {
  let resolvedRoot = options.root ? resolve(options.root) : process.cwd();
  const frameworks: readonly SourceLocFrameworkTransform[] = [
    jsxSourceLocTransform,
    ...(options.extraFrameworks ?? []),
    vueSourceLocTransformPlaceholder,
    svelteSourceLocTransformPlaceholder,
  ];

  return {
    name: 'daxe-studio-source-loc',
    apply: 'serve',
    enforce: 'pre',
    configResolved(config: { root: string }) {
      if (!options.root && config?.root) {
        resolvedRoot = resolve(config.root);
      }
    },
    transform(code: string, id: string) {
      if (!id || id.startsWith('\0')) return null;
      const cleanId = id.split('?')[0] ?? id;
      if (cleanId.includes('/node_modules/') || cleanId.includes('\\node_modules\\')) {
        return null;
      }
      const ext = extname(cleanId).toLowerCase();
      if (!ext) return null;

      const relPath = normalizeRelativePath(resolvedRoot, cleanId);
      for (const fw of frameworks) {
        if (!fw.extensions.includes(ext)) continue;
        const result = fw.transform(code, {
          root: resolvedRoot,
          filePath: cleanId,
          relPath,
        });
        if (result?.changed) {
          return { code: result.code, map: null };
        }
      }
      return null;
    },
  };
}

const DEFAULT_VITE_CONFIG_FILES = [
  'vite.config.ts',
  'vite.config.mts',
  'vite.config.cts',
  'vite.config.js',
  'vite.config.mjs',
  'vite.config.cjs',
] as const;

export function findUserViteConfigPath(
  serviceCwd: string,
  explicitConfig?: string | null,
): string | null {
  if (explicitConfig) {
    const abs = isAbsolute(explicitConfig)
      ? resolve(explicitConfig)
      : resolve(serviceCwd, explicitConfig);
    return existsSync(abs) ? abs : null;
  }
  for (const name of DEFAULT_VITE_CONFIG_FILES) {
    const candidate = join(serviceCwd, name);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export interface TemporaryViteWrapperConfig {
  configPath: string;
  cleanup: () => void;
}

/**
 * 在系统临时目录生成 Vite 包装配置文件（绝不污染用户项目目录与 Git 工作区）。
 *
 * 包装配置会自动加载用户原有 `vite.config.*`（若存在），并在 `command === 'serve'`
 * 时附加 `daxeStudioSourceLocPlugin`；会话停止时通过 `cleanup()` 自动删除。
 */
function normalizeRealPath(p: string): string {
  const abs = resolve(p);
  try {
    return realpathSync.native(abs);
  } catch {
    return abs;
  }
}

export function createTemporaryViteWrapperConfig(options: {
  sessionId: string;
  serviceCwd: string;
  projectRoot: string;
  explicitUserConfig?: string | null;
}): TemporaryViteWrapperConfig {
  const dir = normalizeRealPath(join(tmpdir(), 'daxe-studio-vite-configs'));
  mkdirSync(dir, { recursive: true });
  const safeId = options.sessionId.replace(/[^a-zA-Z0-9_-]/g, '_');
  const configPath = join(dir, `vite-wrapper-${safeId}-${Date.now()}.mjs`);

  const normalizedServiceCwd = normalizeRealPath(options.serviceCwd);
  const normalizedProjectRoot = normalizeRealPath(options.projectRoot);
  const userConfigPath = findUserViteConfigPath(normalizedServiceCwd, options.explicitUserConfig);
  const pluginModuleUrl = pathToFileURL(normalizeRealPath(import.meta.filename)).href;
  const serviceCwdLit = JSON.stringify(normalizedServiceCwd);
  const projectRootLit = JSON.stringify(normalizedProjectRoot);
  const userConfigLit = JSON.stringify(userConfigPath);
  const pluginUrlLit = JSON.stringify(pluginModuleUrl);

  const source = `// Auto-generated by Daxe Studio (temporary dev wrapper; safe to delete)
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const SERVICE_CWD = ${serviceCwdLit};
const PROJECT_ROOT = ${projectRootLit};
const USER_CONFIG_PATH = ${userConfigLit};
const PLUGIN_MODULE_URL = ${pluginUrlLit};

async function loadViteModule() {
  const candidates = [
    join(SERVICE_CWD, 'package.json'),
    join(PROJECT_ROOT, 'package.json'),
    PLUGIN_MODULE_URL,
  ];
  for (const base of candidates) {
    try {
      const req = createRequire(base);
      const resolved = req.resolve('vite');
      return await import(pathToFileURL(resolved).href);
    } catch {
      // continue
    }
  }
  return null;
}

export default async function daxeStudioViteConfig(configEnv) {
  const pluginMod = await import(PLUGIN_MODULE_URL);
  const devPlugins =
    configEnv && configEnv.command === 'serve'
      ? [pluginMod.daxeStudioSourceLocPlugin({ root: PROJECT_ROOT })]
      : [];

  let baseConfig = {};
  const viteMod = USER_CONFIG_PATH ? await loadViteModule() : null;
  if (USER_CONFIG_PATH && viteMod && typeof viteMod.loadConfigFromFile === 'function') {
    const loaded = await viteMod.loadConfigFromFile(configEnv, USER_CONFIG_PATH, SERVICE_CWD);
    if (loaded && loaded.config) {
      baseConfig = loaded.config;
    }
  }

  const rootOverride = baseConfig.root ? {} : { root: SERVICE_CWD };
  if (viteMod && typeof viteMod.mergeConfig === 'function') {
    return viteMod.mergeConfig(baseConfig, {
      ...rootOverride,
      plugins: devPlugins,
    });
  }

  return {
    ...baseConfig,
    ...rootOverride,
    plugins: [...(Array.isArray(baseConfig.plugins) ? baseConfig.plugins : []), ...devPlugins],
  };
}
`;

  writeFileSync(configPath, source, 'utf8');

  return {
    configPath,
    cleanup: () => {
      try {
        rmSync(configPath, { force: true });
      } catch {
        // 忽略清理异常
      }
    },
  };
}
