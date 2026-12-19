/**
 * 可见文案扫描（TAN-10092）：找出用户可见的英文 "Issue"/"Issues" 残留。
 *
 * 只匹配「会被渲染或展示」的字符串：
 * - JSX 文本、JSX 属性值（title/label/placeholder/aria-label…）
 * - 函数调用参数、数组/对象字面量值、变量初始化、return、模板字符串
 *
 * 排除导入/导出、类型、对象键、属性名等标识符位置；
 * 匹配词要求大写 I 且带词边界，因此 renderIssues/issueId 之类的标识符不会命中。
 *
 * 用法：node apps/web/scripts/scan-visible-issue.ts [--json]
 * 退出码：0=干净，1=有命中（CI 可据此阻断）。
 */
import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';

interface Hit {
  file: string;
  line: number;
  column: number;
  text: string;
}

const WORD = /\bIssues?\b/;

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue;
      walk(path, out);
    } else if (/\.(ts|tsx)$/.test(entry.name) && !/\.(test|spec)\.(ts|tsx)$/.test(entry.name)) {
      out.push(path);
    }
  }
  return out;
}

/** 当前字符串是否处于「用户可见」位置；类型/导入/对象键不算。 */
function isVisibleString(node: ts.Node, source: ts.SourceFile): boolean {
  let current: ts.Node | undefined = node;
  let visible = false;
  while (current && current !== source) {
    const parent: ts.Node | undefined = current.parent;
    if (!parent) break;
    if (
      ts.isImportDeclaration(parent) ||
      ts.isExportDeclaration(parent) ||
      ts.isImportTypeNode(parent) ||
      ts.isTypeReferenceNode(parent) ||
      ts.isInterfaceDeclaration(parent) ||
      ts.isTypeAliasDeclaration(parent) ||
      ts.isImportSpecifier(parent) ||
      ts.isExportSpecifier(parent) ||
      ts.isTypeOfExpression(parent) ||
      ts.isEnumMember(parent)
    ) {
      return false;
    }
    if (ts.isPropertyAssignment(parent) && parent.name === current) return false;
    if (ts.isPropertyDeclaration(parent) && parent.name === current) return false;
    if (ts.isPropertySignature(parent) && parent.name === current) return false;
    if (ts.isMethodDeclaration(parent) && parent.name === current) return false;
    if (ts.isJsxAttribute(parent) || ts.isJsxExpression(parent) || ts.isJsxText(parent)) visible = true;
    if (
      ts.isCallExpression(parent) ||
      ts.isNewExpression(parent) ||
      ts.isArrayLiteralExpression(parent) ||
      ts.isPropertyAssignment(parent) ||
      ts.isVariableDeclaration(parent) ||
      ts.isReturnStatement(parent) ||
      ts.isTemplateSpan(parent) ||
      ts.isConditionalExpression(parent) ||
      ts.isBinaryExpression(parent) ||
      ts.isParenthesizedExpression(parent) ||
      ts.isFunctionDeclaration(parent) ||
      ts.isArrowFunction(parent)
    ) {
      visible = true;
    }
    current = parent;
  }
  return visible;
}

/** 自检：合成一段 TSX，确认可见文案会命中、camelCase 标识符不会。 */
function selfTest(): boolean {
  const sample = `
const renderIssues = (issues: string[]) => issues;
const label: string = 'Issues 列表';
export function View() {
  return <div title="Issues 标题">查看 Issues</div>;
}
`;
  const source = ts.createSourceFile('self-test.tsx', sample, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isJsxText(node) || ts.isStringLiteral(node)) {
      if (WORD.test(node.text) && isVisibleString(node, source)) found.push(node.text.trim());
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  const ok = found.length === 3 && !found.some((text) => text.includes('renderIssues'));
  console.log(
    `self-test: ${ok ? 'PASS' : 'FAIL'}（命中 ${found.length} 处：${found.join(' | ')}；` +
      `标识符 renderIssues 未命中）`,
  );
  return ok;
}

function scanFile(path: string): Hit[] {
  const text = readFileSync(path, 'utf8');
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, path.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  const hits: Hit[] = [];
  const record = (node: ts.Node, value: string): void => {
    if (!WORD.test(value)) return;
    if (!isVisibleString(node, source)) return;
    const { line, character } = source.getLineAndCharacterOfPosition(node.getStart(source));
    hits.push({ file: path, line: line + 1, column: character + 1, text: value.trim() });
  };

  const visit = (node: ts.Node): void => {
    if (ts.isJsxText(node)) record(node, node.text);
    else if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) record(node, node.text);
    else if (ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) record(node, node.text);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return hits;
}

if (process.argv.includes('--self-test')) {
  process.exit(selfTest() ? 0 : 1);
}

const root = join(process.cwd(), 'apps/web/src');
const hits = walk(root).flatMap(scanFile);
const asJson = process.argv.includes('--json');

if (asJson) {
  console.log(JSON.stringify(hits, null, 2));
} else if (hits.length === 0) {
  console.log('✔ 可见文案扫描通过：未发现英文 Issue/Issues 残留');
} else {
  console.error(`✖ 发现 ${hits.length} 处用户可见的 Issue/Issues 文案：`);
  for (const hit of hits) {
    console.error(`  ${relative(process.cwd(), hit.file)}:${hit.line}:${hit.column}  ${hit.text}`);
  }
  console.error('\n统一改为「事项」。若确属标识符误报，请调整位置或在本脚本中排除。');
}

process.exit(hits.length === 0 ? 0 : 1);