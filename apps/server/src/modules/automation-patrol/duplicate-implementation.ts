/**
 * 重复实现检测：同一项目里已有未完成（阻塞/进行中）的事项与当前事项标题高度重叠时，
 * 视为疑似重复实现，避免「某个事项被阻塞后，另一个同类新事项又把同一功能重新实现一遍」
 * （AND-11 与 AND-27 的实际案例）。
 *
 * 只用标题做轻量相似度（字符二元组 Jaccard），不读描述正文，避免误伤；命中后由调用方
 * 把事项置为人工阻塞，让人确认是否真重复。确认不重复时提交处理说明即可继续。
 */
export type DuplicateTaskRef = { issueId: string; identifier: string; title: string; phase: string };

function cleanTitle(title: string): string {
  return title
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/^\s*(?:AND|TAN)-\d+\s*[:：]?\s*/i, ' ')
    .toLowerCase()
    .replace(/[\s\p{P}]+/gu, '');
}

function bigrams(title: string): Set<string> {
  const clean = cleanTitle(title);
  const grams = new Set<string>();
  for (let i = 0; i < clean.length - 1; i += 1) grams.add(clean.slice(i, i + 2));
  return grams;
}

/**
 * 标题相似度（包含度），0~1：较短标题的字符二元组里有多少出现在较长标题中。
 * 例如「项目与里程碑管理」被「项目与里程碑管理适配 AND-10 模型」完整包含 → 1。
 */
export function titleSimilarity(a: string, b: string): number {
  const left = bigrams(a);
  const right = bigrams(b);
  const shorter = Math.min(left.size, right.size);
  if (shorter < 4) return 0;
  let shared = 0;
  for (const gram of left) if (right.has(gram)) shared += 1;
  return shared / shorter;
}

export type DuplicateMatch = { identifier: string; title: string; phase: string; similarity: number };

/** 找出同一项目中已存在且未完成、标题最相似的事项；没有达到阈值时返回 undefined。 */
export function findDuplicateTask(
  issue: { id: string; title: string },
  tasks: Iterable<DuplicateTaskRef>,
  threshold = 0.7,
): DuplicateMatch | undefined {
  let best: DuplicateMatch | undefined;
  for (const task of tasks) {
    if (task.issueId === issue.id || task.phase === 'done') continue;
    const similarity = titleSimilarity(issue.title, task.title);
    if (similarity < threshold) continue;
    if (!best || similarity > best.similarity) {
      best = { identifier: task.identifier, title: task.title, phase: task.phase, similarity };
    }
  }
  return best;
}
