import type { NativeChatSettings } from '@daex/adapters';
import { z } from 'zod';
import type { Runner } from './contracts.ts';
import { PatrolBlock } from './repository.ts';

export type Choice = { model: string; efforts: string[] };
export type AgentExecutionChoice = {
  agentId: string;
  agentName: string;
  adapterType: string;
  autoPermission: boolean;
  choices: Choice[];
};
// DSH 的目录 ID 是序列化的二元组。调度器也可能直接返回 JSON 数组，
// 只允许两个非空字符串，归一化后继续按执行候选和授权档位核对。
const ModelId = z.union([
  z.string().min(1),
  z.tuple([z.string().trim().min(1), z.string().trim().min(1)]).transform(pair => JSON.stringify(pair)),
]);
const Decision = z.object({ model: ModelId, effort: z.string().min(1).nullable(),
  permission: z.enum(['read-only', 'workspace-write']).optional() }).strict();
const MultiDecision = Decision.extend({ agentId: z.string().min(1) });

export function executionChoices(models: NativeChatSettings['models'], runner: Runner & { models?: string[] }): Choice[] {
  // 显式 model 是用户锁定的唯一模型，优先级高于备选列表，避免被当成可自由切换的授权范围。
  const allowedModels = runner.model ? [runner.model] : runner.models?.length ? runner.models : null;
  const candidates = models.filter(({ id }) => !allowedModels || allowedModels.includes(id));
  if (!candidates.length) {
    throw new PatrolBlock(runner.model ? `执行智能体没有可用的执行模型：${runner.model} 不在模型目录中` :
      '执行智能体没有可用的执行模型', runner.model
      ? `重新选择有效的执行模型，或修复 ${runner.model} 的模型连接后再恢复。`
      : '检查执行智能体的模型目录，或修改手动选择的执行模型。');
  }
  const choices = candidates.flatMap((model) => {
    const efforts = model.efforts.map(({ id }) => id);
    if (runner.effort && !efforts.includes(runner.effort)) return [];
    return [{ model: model.id, efforts: runner.effort ? [runner.effort] : efforts }];
  });
  if (!choices.length) {
    throw new PatrolBlock(`执行模型 ${runner.model ?? '当前配置'} 不支持所选的推理档位 ${runner.effort ?? ''}`.trim(),
      '修改执行档位，或交给调度智能体选择。');
  }
  return choices;
}

/**
 * 按调度结果找候选线路。先做严格相等匹配；不中时按“元组等价”再匹配一次：
 * 目录里的 model ID 常是 JSON 元组 `["volcengine-ark","deepseek-v4-1-flash-261017"]`，
 * 而调度智能体极容易写成 `volcengine-ark/deepseek-v4-1-flash-261017`（已实测出现，
 * 见 AND-7：两次调度都因此被判定无效并累计成阻塞）。
 * 只认「供应商 + 模型」两者都对得上的写法，不放宽到随意模型。
 */
function tupleKey(model: string) {
  try {
    const parsed = JSON.parse(model) as unknown;
    if (Array.isArray(parsed) && parsed.length >= 2 && typeof parsed[0] === 'string' && typeof parsed[1] === 'string') {
      const provider = parsed[0].trim();
      const name = parsed[1].trim();
      return provider && name ? provider + '/' + name : undefined;
    }
  } catch { /* 普通模型 ID 不是 JSON。 */ }
  // 纯 `provider/model` 写法本身没有歧义；没有斜杠的普通 ID 不做元组匹配。
  const slash = /^([^/\s]+)\/([^/\s]+)$/.exec(model.trim());
  return slash ? slash[1] + '/' + slash[2] : undefined;
}

function matchChoice(choices: Choice[], requested: string): Choice | undefined {
  const exact = choices.find(({ model }) => model === requested);
  if (exact) return exact;
  const key = tupleKey(requested);
  if (!key) return undefined;
  return choices.find(({ model }) => tupleKey(model) === key);
}

export function selectedExecution(choices: Choice[], output: string, autoPermission = false):
  Pick<Runner, 'model' | 'effort'> & Partial<Pick<Runner, 'permission'>> {
  try {
    const text = output.trim().replace(/^```(?:json)?\s*|\s*```$/gi, '');
    const last = text.split(/\r?\n/).filter((line) => line.trim().startsWith('{')).at(-1);
    let receipt: unknown;
    try { receipt = JSON.parse(text); } catch { receipt = JSON.parse(last ?? ''); }
    const result = Decision.parse(receipt);
    const model = matchChoice(choices, result.model);
    if (model && Boolean(result.permission) === autoPermission &&
        (result.effort === null ? model.efforts.length === 0 : model.efforts.includes(result.effort))) {
      return { model: model.model, effort: result.effort ?? undefined,
        ...(result.permission ? { permission: result.permission } : {}) };
    }
  } catch { /* Invalid and out-of-catalog decisions have the same recovery. */ }
  throw new PatrolBlock('调度智能体未返回有效的执行模型和档位', '请重试调度，或在自动派单设置中手动指定执行模型和档位。');
}

export function selectedAgentExecution(candidates: AgentExecutionChoice[], output: string):
  Pick<Runner, 'agentId' | 'model' | 'effort'> & Partial<Pick<Runner, 'permission'>> {
  try {
    const text = output.trim().replace(/^```(?:json)?\s*|\s*```$/gi, '');
    const last = text.split(/\r?\n/).filter((line) => line.trim().startsWith('{')).at(-1);
    let receipt: unknown;
    try { receipt = JSON.parse(text); } catch { receipt = JSON.parse(last ?? ''); }
    const result = MultiDecision.parse(receipt);
    const candidate = candidates.find((item) => item.agentId === result.agentId);
    if (candidate) {
      const model = matchChoice(candidate.choices, result.model);
      if (model && Boolean(result.permission) === candidate.autoPermission &&
          (result.effort === null ? model.efforts.length === 0 : model.efforts.includes(result.effort))) {
        return {
          agentId: candidate.agentId,
          model: model.model,
          effort: result.effort ?? undefined,
          ...(result.permission ? { permission: result.permission } : {}),
        };
      }
    }
  } catch { /* Invalid and out-of-catalog decisions have the same recovery. */ }
  throw new PatrolBlock('调度智能体未返回有效的执行智能体和模型', '请重试调度，或在自动派单设置中减少可选智能体并指定模型。');
}
