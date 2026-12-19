import { z } from 'zod';

export const issueScales = [
  { id: 'local', name: '局部改动', boundary: '单点修正或小范围调整，验收目标单一', min: 1, max: 1 },
  { id: 'single', name: '单一能力', boundary: '一项能力的完善，只有少量独立场景', min: 1, max: 2 },
  { id: 'module', name: '模块内协作', boundary: '同一模块内有多个可独立验收的部分', min: 2, max: 4 },
  { id: 'flow', name: '跨模块流程', boundary: '多个组件、系统或角色共同完成一条端到端流程', min: 3, max: 5 },
  { id: 'domain', name: '独立业务域', boundary: '多条流程组成完整能力，可独立交付', min: 5, max: 8 },
  { id: 'product', name: '多阶段交付', boundary: '多业务域或从零建设完整产品，分至少两个里程碑实施', min: 8, max: 15 },
] as const;
export type IssueScale = typeof issueScales[number]['id'];
export function countLabel(s: typeof issueScales[number]) {
  return s.min === s.max ? String(s.min) : s.min + '～' + s.max;
}
export const ISSUE_PLANNING_GUIDE = [
  '收到新建事项需求时，按改动范围、可独立验收的成果和真实依赖判断规模，适用于各类项目。推荐数量如下。',
  ...issueScales.map(s => s.name + '（' + s.boundary + '）建议 ' + countLabel(s) + ' 项。'),
  '优先合并修改同一批文件或需重复理解相同业务逻辑的工作，简单缺陷与回归测试放在同一项。仅拆出可独立开发、独立测试的成果，每项写清开发范围、测试方法和验收条件。以能够交付的较少事项为先，避免为凑数切碎任务。',
  '这样能减少重复读取上下文的 Token、重复验证和合并冲突，同时让独立成果并行推进。仅在缺少前置成果就无法开工时设置直接依赖，避免按编号串联或重复添加间接依赖。能先约定接口或交付物再并行的，优先并行。',
  '默认采用标准策略，遵循上述规模和独立验收边界，在区间内按需拆分，保留自然并行。用户选择更快速度时，优先缩短最长依赖链，在区间内让独立成果尽量并行。选择更省 Token 时，靠近区间下限，合并共享上下文的工作，缩短描述并保留验收要求。要求推荐执行者时，仅从指定的智能体及其可用模型中逐项推荐并说明理由，不擅自派单。',
  '在 Daxe MCP 中按权限用 create_milestone 和 create_issue 落实计划，用 add_issue_relation 将前置事项设为 blocks 后续事项。用户只要求规划时只给草案，创建事项不自动派单。',
].join('\n');

const field = z.string().trim().min(1).max(8000);
export const IssuePlanSchema = z.object({
  size: z.enum(['local', 'single', 'module', 'flow', 'domain', 'product']),
  issues: z.array(z.object({
    title: field.max(500), development: field, tests: field, acceptance: field,
    candidate: z.number().int().positive().optional(), reason: z.string().trim().max(300).optional(),
    milestone: z.string().trim().max(120).default(''),
    dependsOn: z.array(z.number().int().min(1).max(15)).max(15).default([]),
  })).min(1).max(15),
});
export type IssuePlan = z.infer<typeof IssuePlanSchema>;

// References are one-based in the prompt, editor and confirmation payload.
export function planGraph(issues: IssuePlan['issues']) {
  const waves: number[] = [];
  const ancestors = new Map<number, Set<number>>();
  const visiting = new Set<number>();
  function visit(n: number): Set<number> {
    const known = ancestors.get(n);
    if (known) return known;
    const row = issues[n - 1];
    if (!row) throw new Error('前置事项 #' + n + ' 不存在');
    if (visiting.has(n)) throw new Error('事项 #' + n + ' 存在循环依赖');
    visiting.add(n);
    const before = new Set<number>();
    let wave = 1;
    for (const parent of row.dependsOn) {
      visit(parent).forEach(x => before.add(x));
      before.add(parent);
      wave = Math.max(wave, waves[parent - 1]! + 1);
    }
    visiting.delete(n);
    ancestors.set(n, before);
    waves[n - 1] = wave;
    return before;
  }
  issues.forEach((_, i) => visit(i + 1));
  const direct = issues.map(({ dependsOn }) => [...new Set(dependsOn)]
    .filter(n => !dependsOn.some(other => ancestors.get(other)!.has(n))));
  return { waves, direct };
}

export function checkIssuePlan(value: unknown): IssuePlan {
  const parsed = IssuePlanSchema.safeParse(value);
  if (!parsed.success) throw new Error('请检查事项数量、标题、开发范围、测试、验收及前置编号是否完整有效');
  const { size, issues } = parsed.data;
  const scale = issueScales.find(s => s.id === size)!;
  if (issues.length < scale.min || issues.length > scale.max) throw new Error(scale.name + '请规划 ' + countLabel(scale) + ' 个事项');
  if (new Set(issues.map(i => i.title)).size !== issues.length) throw new Error('同一批事项的标题不能重复');
  if (size === 'product' && (issues.some(i => !i.milestone) || new Set(issues.map(i => i.milestone)).size < 2)) {
    throw new Error('多阶段交付需为所有事项分配里程碑，至少分两个阶段');
  }
  const { direct } = planGraph(issues);
  issues.forEach((row, i) => { row.dependsOn = direct[i]!; });
  return { size, issues };
}
