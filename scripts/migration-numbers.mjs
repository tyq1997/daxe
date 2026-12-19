/**
 * 迁移文件编号工具（纯函数，供脚本与测试复用）。
 *
 * 多个任务并行各加一个迁移时，编号可能撞车（如两个 0083_*）。规则（base 模式）：
 * - base（如 origin/dev）里已有的迁移保持原号，绝不改动历史；
 * - 只会顺延「base 之外的新候选迁移」：候选与 base 同号、或候选彼此同号时，
 *   前者保留，其余顺延到当前最大编号之后（按文件名字典序依次取新号）；
 * - 只改文件名里的编号，保留 `_xxxx.sql` 这半段，down 脚本与引用由调用方同步。
 *
 * 未提供 base 时保留旧的 `keep` 模式（按编号指定保留哪个文件），供历史调用兼容。
 */
const NUMBERED = /^(\d{4})_.+\.sql$/;

export function migrationNumber(name) {
  const matched = NUMBERED.exec(name);
  return matched ? Number(matched[1]) : undefined;
}

export function planMigrationRenumber(names, options = {}) {
  const sorted = [...new Set(names.filter((name) => NUMBERED.test(name)))].sort();
  if (Array.isArray(options.base)) {
    const baseSet = new Set(options.base.filter((name) => NUMBERED.test(name)));
    const reserved = new Set();
    let max = 0;
    for (const name of baseSet) {
      const number = migrationNumber(name);
      if (number !== undefined) { reserved.add(number); if (number > max) max = number; }
    }
    for (const name of sorted) {
      const number = migrationNumber(name);
      if (number !== undefined && number > max) max = number;
    }
    const renames = [];
    for (const name of sorted) {
      if (baseSet.has(name)) continue;
      const number = migrationNumber(name);
      if (!reserved.has(number)) { reserved.add(number); continue; }
      max += 1;
      while (reserved.has(max)) max += 1;
      renames.push({ from: name, to: `${String(max).padStart(4, '0')}_${name.slice(5)}` });
      reserved.add(max);
    }
    return renames;
  }
  const keep = options.keep ?? {};
  const byNumber = new Map();
  for (const name of sorted) {
    const number = migrationNumber(name);
    if (!byNumber.has(number)) byNumber.set(number, []);
    byNumber.get(number).push(name);
  }
  let max = 0;
  for (const number of byNumber.keys()) if (number > max) max = number;
  const renames = [];
  for (const [number, group] of [...byNumber.entries()].sort((a, b) => a[0] - b[0])) {
    if (group.length < 2) continue;
    const kept = keep[number] && group.includes(keep[number]) ? keep[number] : group[0];
    for (const name of group) {
      if (name === kept) continue;
      max += 1;
      renames.push({ from: name, to: `${String(max).padStart(4, '0')}_${name.slice(5)}` });
    }
  }
  return renames;
}
