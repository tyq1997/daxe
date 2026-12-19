/**
 * 会话输出里的阻塞声明识别。
 *
 * 任务提示要求模型「有阻塞就另起一行写 BLOCKED: 原因」，模型经常在交付报告末尾写
 * 「BLOCKED: 无。」来声明没有阻塞；旧正则只要求冒号后有一个非空白字符，于是把
 * 「无」当成阻塞原因，把整份交付报告记成阻塞。这里只认真实的原因，否定说法一律忽略。
 */
const DECLARATION = /^\s*(?:[-*+]\s+)?(?:\*\*)?(?:BLOCKED|阻塞)(?:\*\*)?[：:]\s*(?:\*\*)?\s*(.*)$/i;

/** 冒号后的内容只是「没有阻塞」的常见说法时返回空串，不算阻塞。 */
const NEGATIVE = /^(?:无|没有|暂无|无阻塞|没有阻塞|暂无阻塞|无需|不需要|不适用|无需要处理|无需要人工处理|none|n\/?a|no|nil|null|not\s+applicable|-+|—+)[。.！!；;，,：:\s]*$/i;

/** 返回命中的那一行原文；没有真实阻塞声明时返回 undefined。 */
export function blockedOutputLine(output: string): string | undefined {
  const lines = String(output ?? '').split(/\r?\n/);
  for (const line of lines) {
    const matched = DECLARATION.exec(line);
    if (!matched) continue;
    const reason = (matched[1] ?? '').trim();
    if (!reason) continue;
    if (NEGATIVE.test(reason)) continue;
    return line.trim();
  }
  return undefined;
}

export function hasBlockedOutput(output: string): boolean {
  return blockedOutputLine(output) !== undefined;
}

/** TAN-11199：只返回声明冒号后的原因文本，供归因摘要使用；没有真实声明时返回 undefined。 */
export function blockedOutputReason(output: string): string | undefined {
  const line = blockedOutputLine(output);
  if (!line) return undefined;
  const matched = DECLARATION.exec(line);
  const reason = (matched?.[1] ?? '').trim();
  return reason && !NEGATIVE.test(reason) ? reason : undefined;
}
