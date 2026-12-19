const CJK_HAN = /[\p{Script=Han}]/gu;

function latinWordTokens(raw: string): string[] {
  const whole = raw.toLowerCase();
  const parts = raw
    .replace(/([\p{Ll}\p{N}])(\p{Lu})/gu, '$1 $2')
    .replace(/(\p{Lu}+)(\p{Lu}\p{Ll})/gu, '$1 $2')
    .split(/\s+/)
    .filter(Boolean)
    .map((part) => part.toLowerCase());
  return parts.length > 1 ? [whole, ...parts] : [whole];
}

/**
 * 纯 TypeScript 分词：中文按重叠 bigram 切分（单字 run 保留单字），
 * 英文/数字按 unicode 词元切分并补 camelCase 子词，标点只作分隔符。
 */
export function memoryFtsTokens(text: string): string[] {
  const normalized = text.normalize('NFKC');
  const tokens: string[] = [];
  const pattern = /(\p{Script=Han}+)|([\p{L}\p{N}]+)/gu;
  for (const match of normalized.matchAll(pattern)) {
    const han = match[1];
    if (han) {
      const characters = Array.from(han);
      if (characters.length === 1) {
        tokens.push(characters[0]!);
      } else {
        for (let index = 0; index < characters.length - 1; index++) {
          tokens.push(characters[index]! + characters[index + 1]!);
        }
      }
      continue;
    }
    const word = match[2];
    if (word) tokens.push(...latinWordTokens(word));
  }
  return tokens;
}

/**
 * FTS5 索引文本：主词元 + 去重后的中文单字（仅位于末尾，支持单字查询且不打断
 * 多字 bigram 短语的相邻关系）。
 */
export function buildMemoryFtsText(text: string): string {
  const normalized = text.normalize('NFKC');
  const tokens = memoryFtsTokens(normalized);
  const unigrams: string[] = [];
  const seen = new Set<string>();
  for (const match of normalized.matchAll(CJK_HAN)) {
    const character = match[0];
    if (!seen.has(character)) {
      seen.add(character);
      unigrams.push(character);
    }
  }
  return [...tokens, ...unigrams].join(' ');
}

/**
 * 把查询构造成 FTS5 MATCH 表达式：空白分隔的每个词是一个短语，
 * 词与词之间 AND；所有 token 均来自白名单分词器，避免 FTS 语法注入。
 */
export function buildMemoryFtsQuery(query: string): string {
  const normalized = query.normalize('NFKC').trim();
  if (!normalized) return '';
  const phrases: string[] = [];
  for (const term of normalized.split(/\s+/)) {
    const tokens = memoryFtsTokens(term);
    if (!tokens.length) continue;
    phrases.push(`"${tokens.join(' ').replace(/"/g, '""')}"`);
  }
  return phrases.join(' AND ');
}
