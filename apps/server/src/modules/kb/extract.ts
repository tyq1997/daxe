import { readFileSync } from 'node:fs';
import { extname } from 'node:path';

/** 可直接按 UTF-8 读文本的扩展名（代码文件按文本处理）。 */
const TEXT_EXTENSIONS = new Set([
  '.txt',
  '.md',
  '.markdown',
  '.mdx',
  '.json',
  '.jsonl',
  '.yaml',
  '.yml',
  '.toml',
  '.ini',
  '.csv',
  '.tsv',
  '.log',
  '.html',
  '.htm',
  '.xml',
  '.rst',
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.py',
  '.go',
  '.rs',
  '.java',
  '.kt',
  '.kts',
  '.c',
  '.h',
  '.cpp',
  '.hpp',
  '.cs',
  '.rb',
  '.php',
  '.swift',
  '.sh',
  '.ps1',
  '.sql',
  '.css',
  '.scss',
  '.vue',
  '.svelte',
]);

/** 二进制/需专门解析器的扩展名。 */
const PDF_EXTENSIONS = new Set(['.pdf']);
const DOCX_EXTENSIONS = new Set(['.docx']);

export type ExtractKind = 'text' | 'pdf' | 'docx' | 'unsupported';

export interface ExtractResult {
  kind: ExtractKind;
  text: string;
  /** 无法解析时的原因，写入 kb_sources.error，便于 UI 提示。 */
  error?: string;
}

export function classifyKind(path: string): ExtractKind {
  const ext = extname(path).toLowerCase();
  if (TEXT_EXTENSIONS.has(ext)) return 'text';
  if (PDF_EXTENSIONS.has(ext)) return 'pdf';
  if (DOCX_EXTENSIONS.has(ext)) return 'docx';
  return 'unsupported';
}

/**
 * 抽取文本。
 *
 * PDF/DOCX 需要额外解析器（pdf-parse / mammoth）。这里用**可选动态导入**：
 * 装了就用，没装就返回 `unsupported` + 明确原因，而不是静默产出空文本
 * （空文本会让「搜不到」看起来像索引 bug）。
 */
export async function extractText(path: string): Promise<ExtractResult> {
  const kind = classifyKind(path);
  if (kind === 'unsupported') return extractTextFromBuffer(path, Buffer.alloc(0));
  return extractTextFromBuffer(path, readFileSync(path));
}

export async function extractTextFromBuffer(name: string, buffer: Buffer): Promise<ExtractResult> {
  const kind = classifyKind(name);
  if (kind === 'text') {
    return { kind, text: buffer.toString('utf8') };
  }

  if (kind === 'pdf') {
    // pdf-parse 2.x 导出的是 PDFParse 类（不是默认函数），必须先 new 再 getText。
    const mod = await optionalImport<{
      PDFParse: new (options: { data: Uint8Array }) => {
        getText: () => Promise<{ text: string }>;
        destroy: () => Promise<void>;
      };
    }>('pdf-parse');
    if (!mod?.PDFParse) {
      return {
        kind,
        text: '',
        error: 'PDF 解析器不可用（pdf-parse 未安装或版本不匹配）',
      };
    }
    const parser = new mod.PDFParse({ data: new Uint8Array(buffer) });
    try {
      const parsed = await parser.getText();
      return { kind, text: parsed.text ?? '' };
    } finally {
      await parser.destroy().catch(() => undefined);
    }
  }

  if (kind === 'docx') {
    const mammoth = await optionalImport<{
      extractRawText: (o: { buffer: Buffer }) => Promise<{ value: string }>;
    }>('mammoth');
    if (!mammoth) {
      return {
        kind,
        text: '',
        error: 'DOCX 解析器不可用（mammoth 未安装）',
      };
    }
    const parsed = await mammoth.extractRawText({ buffer });
    return { kind, text: parsed.value ?? '' };
  }

  return { kind: 'unsupported', text: '', error: '暂不支持的文件类型' };
}

async function optionalImport<T>(name: string): Promise<T | null> {
  try {
    return (await import(name)) as T;
  } catch {
    return null;
  }
}

/** 标题推断：Markdown 取首个 `# ` 标题，否则用文件名（去扩展名）。 */
export function inferTitle(path: string, text: string): string {
  for (const line of text.split('\n').slice(0, 50)) {
    const m = /^#\s+(.+)$/.exec(line.trim());
    if (m?.[1]) return m[1].trim().slice(0, 200);
  }
  const base = path.replace(/\\/g, '/').split('/').pop() ?? path;
  return base.replace(/\.[^.]+$/, '').slice(0, 200);
}