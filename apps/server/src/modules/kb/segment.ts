/**
 * FTS5 分词辅助。
 *
 * SQLite 的 unicode61 分词器把连续 CJK 当成一个词，「正文内容」无法用「正文」命中；
 * trigram 分词器又要求查询 >= 3 字符，两字词查不到（实测）。
 * 因此写入与查询前都把 CJK 字符逐字用空格隔开，让 unicode61 按“字”建索引，
 * 这样任意长度的中文子串都能命中，且不引入外部分词依赖。
 */
const CJK = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g;

export function segmentForFts(text: string): string {
  return text.replace(CJK, (ch) => ` ${ch} `).replace(/\s+/g, ' ').trim();
}

/**
 * 把用户查询转成 FTS5 MATCH 表达式。
 *
 * - 每个空白分隔的词做 CJK 切分后加引号，避免 `-`/`"` 等被当成 FTS 语法；
 * - 词之间用 AND（FTS5 默认），保持「都要出现」的直觉。
 */
export function toMatchQuery(query: string): string {
  const terms = query
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(Boolean)
    .map((t) => segmentForFts(t))
    .filter(Boolean);
  if (terms.length === 0) return '';
  return terms.map((t) => `"${t.replace(/"/g, '""')}"`).join(' AND ');
}