/**
 * 从 DSH 自己的凭据文件继承模型 API Key。
 *
 * 背景：DSH 的模型通道在 cordis 配置里写的是 `apiKeyEnv: ARK_API_KEY`，
 * 意思是「去**进程环境变量**里找这个 key」。用户平时在终端里跑 DSH 能正常用，
 * 是因为那个终端里已经有 ARK_API_KEY；而 Daxe 派单时拉起的 DSH 子进程
 * 继承的是 Daxe 服务端的环境，没有这个变量，于是报 Insufficient Balance。
 *
 * 用户的要求是「只要 DSH 能用，Daxe 就能用，不需要在 Daxe 里单独填 key」。
 * 所以这里在读 DSH 自己的凭据文件（~/.dsh/.credentials.yaml 的 refs 段），
 * 把形如 `NAME: value` 的条目当作环境变量补进 Daxe 进程。
 *
 * 只补**缺失**的变量：Daxe 已有的（含用户在设置页配置的、或系统环境变量）
 * 一律优先，绝不覆盖。
 */
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** DSH 凭据文件位置：优先 DSH_HOME，其次 ~/.dsh。 */
export function dshCredentialPath(env: NodeJS.ProcessEnv = process.env): string {
  const home = env['DSH_HOME']?.trim() || join(homedir(), '.dsh');
  return join(home, '.credentials.yaml');
}

/**
 * 从凭据文件正文里提取 `refs:` 段下的 KEY=VALUE 条目。
 * 不引入 YAML 依赖：这里只需要认「缩进 + NAME: value」这一种形状，
 * 认不出的行一律跳过，宁缺毋错。
 */
export function parseDshCredentialRefs(text: string): Record<string, string> {
  const found: Record<string, string> = {};
  let inRefs = false;
  let refsIndent = 0;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/\s+$/, '');
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const indent = line.length - line.trimStart().length;
    const trimmed = line.trim();

    if (!inRefs) {
      if (/^refs:\s*$/.test(trimmed)) {
        inRefs = true;
        refsIndent = indent;
      }
      continue;
    }
    // refs 段结束：遇到缩进不大于 refs 顶层的其它键。
    if (indent <= refsIndent) {
      inRefs = false;
      continue;
    }
    const match = /^([A-Z][A-Z0-9_]*)\s*:\s*(.+)$/.exec(trimmed);
    if (match) {
      const name = match[1]!;
      const value = match[2]!.trim().replace(/^['"]|['"]$/g, '');
      if (value) found[name] = value;
    }
  }
  return found;
}

/**
 * 返回需要补进进程的环境变量（只含缺失的）。
 * 读取失败一律静默返回空对象——凭据文件不存在或格式变了，都不该让 Daxe 起不来。
 */
export function inheritedDshEnv(target: NodeJS.ProcessEnv = process.env,
  path: string = dshCredentialPath(target)): Record<string, string> {
  try {
    if (!existsSync(path)) return {};
    const refs = parseDshCredentialRefs(readFileSync(path, 'utf8'));
    const patch: Record<string, string> = {};
    for (const [name, value] of Object.entries(refs)) {
      if (!target[name]) patch[name] = value;
    }
    return patch;
  } catch {
    return {};
  }
}

/** 把继承到的 key 补进给定 env（就地修改并返回），用于让子进程能拿到。 */
export function applyInheritedDshEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  const patch = inheritedDshEnv(env);
  const applied: string[] = [];
  for (const [name, value] of Object.entries(patch)) {
    env[name] = value;
    applied.push(name);
  }
  return applied;
}
