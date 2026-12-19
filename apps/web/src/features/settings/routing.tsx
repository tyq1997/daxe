/**
 * 模型路由设置页（M4-5）。
 *
 * - 表格：agentId / taskType → provider/model + fallback[]
 * - 保存即 `PUT /api/routing`，服务端热加载（无需重启）
 * - 「预演」调用 `POST /api/routing/resolve`，显示命中规则、实际链、预估成本、被跳过的模型
 * - 预算与上下文上限按规则配置；超预算时服务端返回 402 且页面显示可读原因
 */

import { createApiClient, ApiError, type ApiClient } from '../../lib/api.ts';
// ApiClient 仅作类型使用；createApiClient/ApiError 是值。

export interface RouteTarget {
  provider: string;
  model: string;
  contextWindow?: number;
  price?: { inputPerMTok: number; outputPerMTok: number };
}

export interface RouteRule {
  id: string;
  agentId?: string;
  taskType?: string;
  target: RouteTarget;
  fallback: RouteTarget[];
  maxCostUsd?: number;
  maxContextTokens?: number;
}

export interface RoutingConfig {
  version: 1;
  defaultRule?: RouteRule;
  rules: RouteRule[];
}

export interface RoutePlanView {
  ruleId: string;
  chain: Array<{ provider: string; model: string; contextWindow: number }>;
  reason: string;
  estimatedCostUsd: number;
  skipped: Array<{ provider: string; model: string; reason: string }>;
}

export interface RoutingMountOptions {
  api?: ApiClient;
  initialConfig?: RoutingConfig;
}

const EMPTY: RoutingConfig = { version: 1, rules: [] };

function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

/** 把表格行拼回配置；空行忽略。 */
export function rowsToConfig(rows: Array<Partial<RouteRule>>): RoutingConfig {
  const rules = rows
    .filter((row) => row.id && row.target?.provider && row.target?.model)
    .map((row) => ({
      id: row.id as string,
      ...(row.agentId ? { agentId: row.agentId } : {}),
      ...(row.taskType ? { taskType: row.taskType } : {}),
      target: row.target as RouteTarget,
      fallback: row.fallback ?? [],
      ...(typeof row.maxCostUsd === 'number' ? { maxCostUsd: row.maxCostUsd } : {}),
      ...(typeof row.maxContextTokens === 'number' ? { maxContextTokens: row.maxContextTokens } : {}),
    }));
  return { version: 1, rules };
}

export function mountRoutingSettings(root: HTMLElement, options: RoutingMountOptions = {}): { unmount(): void } {
  const client = options.api ?? createApiClient();
  let config: RoutingConfig = options.initialConfig ?? EMPTY;
  let plan: RoutePlanView | null = null;
  let message = '';
  let messageKind: 'ok' | 'error' = 'ok';

  const render = (): void => {
    const rows = config.rules
      .map(
        (rule, index) => `
        <tr data-rule="${escapeHtml(rule.id)}">
          <td><input data-field="id" data-index="${index}" value="${escapeHtml(rule.id)}" aria-label="规则 id" /></td>
          <td><input data-field="agentId" data-index="${index}" value="${escapeHtml(rule.agentId ?? '')}" placeholder="*" aria-label="智能体" /></td>
          <td><input data-field="taskType" data-index="${index}" value="${escapeHtml(rule.taskType ?? '')}" placeholder="*" aria-label="任务类型" /></td>
          <td><input data-field="provider" data-index="${index}" value="${escapeHtml(rule.target.provider)}" aria-label="供应商" /></td>
          <td><input data-field="model" data-index="${index}" value="${escapeHtml(rule.target.model)}" aria-label="模型" /></td>
          <td><input data-field="fallback" data-index="${index}" value="${escapeHtml(rule.fallback.map((item) => `${item.provider}/${item.model}`).join(','))}" placeholder="如 provider/model,provider/model" aria-label="回退模型" /></td>
          <td><input data-field="maxCostUsd" data-index="${index}" type="number" step="0.001" value="${rule.maxCostUsd ?? ''}" aria-label="单次预算 USD" /></td>
          <td><button type="button" data-remove="${index}" aria-label="删除规则">×</button></td>
        </tr>`,
      )
      .join('');

    root.innerHTML = `
      <section class="routing-settings" data-testid="routing-settings">
        <header>
          <h2>模型路由</h2>
          <p class="muted">agentId / taskType → 主模型 + 降级链；保存后立即生效（热加载，无需重启）。</p>
        </header>
        ${message ? `<p class="${messageKind === 'ok' ? 'hint-ok' : 'hint-error'}" role="${messageKind === 'error' ? 'alert' : 'status'}" data-testid="routing-message">${escapeHtml(message)}</p>` : ''}
        <table>
          <thead>
            <tr><th>规则 id</th><th>agentId</th><th>taskType</th><th>provider</th><th>model</th><th>fallback</th><th>预算 USD</th><th></th></tr>
          </thead>
          <tbody>${rows || '<tr><td colspan="8" class="muted">还没有规则，点「新增规则」。</td></tr>'}</tbody>
        </table>
        <div class="routing-actions">
          <button type="button" id="routing-add">新增规则</button>
          <button type="button" id="routing-save" data-testid="routing-save">保存</button>
          <button type="button" id="routing-preview" data-testid="routing-preview">预演</button>
        </div>
        ${
          plan
            ? `<pre class="routing-plan" data-testid="routing-plan">${escapeHtml(
                JSON.stringify(
                  {
                    ruleId: plan.ruleId,
                    reason: plan.reason,
                    estimatedCostUsd: plan.estimatedCostUsd,
                    chain: plan.chain.map((item) => `${item.provider}/${item.model} (ctx ${item.contextWindow})`),
                    skipped: plan.skipped.map((item) => `${item.provider}/${item.model}: ${item.reason}`),
                  },
                  null,
                  2,
                ),
              )}</pre>`
            : ''
        }
      </section>`;
  };

  const applyInput = (target: HTMLInputElement): void => {
    const index = Number(target.dataset['index']);
    const field = target.dataset['field'];
    const rule = config.rules[index];
    if (!rule || !field) return;
    if (field === 'provider') {
      rule.target = { ...rule.target, provider: target.value.trim() };
    } else if (field === 'model') {
      rule.target = { ...rule.target, model: target.value.trim() };
    } else if (field === 'fallback') {
      rule.fallback = target.value
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean)
        .map((item) => {
          const [provider, model] = item.split('/');
          return { provider: provider?.trim() ?? '', model: model?.trim() ?? '' };
        })
        .filter((item) => item.provider && item.model);
    } else if (field === 'maxCostUsd') {
      const value = Number(target.value);
      if (Number.isFinite(value) && value > 0) rule.maxCostUsd = value;
      else delete rule.maxCostUsd;
    } else if (field === 'agentId') {
      if (target.value.trim()) rule.agentId = target.value.trim();
      else delete rule.agentId;
    } else if (field === 'taskType') {
      if (target.value.trim()) rule.taskType = target.value.trim();
      else delete rule.taskType;
    } else if (field === 'id') {
      rule.id = target.value.trim() || rule.id;
    }
  };

  root.addEventListener('input', (event) => {
    const target = event.target as HTMLInputElement;
    if (target instanceof HTMLInputElement && target.dataset['field']) applyInput(target);
  });

  root.addEventListener('click', (event) => {
    const target = event.target as HTMLElement;
    if (target.id === 'routing-add') {
      config = {
        ...config,
        rules: [
          ...config.rules,
          { id: `rule-${config.rules.length + 1}`, target: { provider: 'deepseek', model: 'deepseek-chat' }, fallback: [] },
        ],
      };
      render();
      return;
    }
    if (target.id === 'routing-save') {
      void (async () => {
        try {
          const saved = await client.request<RoutingConfig>('/api/routing', {
            method: 'PUT',
            body: rowsToConfig(config.rules),
          });
          config = saved;
          message = '已保存，已生效（无需重启）';
          messageKind = 'ok';
        } catch (error) {
          message = error instanceof ApiError ? error.message : '保存失败';
          messageKind = 'error';
        }
        render();
      })();
      return;
    }
    if (target.id === 'routing-preview') {
      void (async () => {
        try {
          plan = await client.post<RoutePlanView>('/api/routing/resolve', {
            estimatedInputTokens: 8000,
            maxOutputTokens: 2048,
          });
          message = '';
        } catch (error) {
          plan = null;
          message =
            error instanceof ApiError && error.status === 402
              ? `已拒绝：${error.message}`
              : error instanceof ApiError
                ? error.message
                : '预演失败';
          messageKind = 'error';
        }
        render();
      })();
      return;
    }
    const remove = target.dataset['remove'];
    if (remove !== undefined) {
      config = { ...config, rules: config.rules.filter((_rule, index) => index !== Number(remove)) };
      render();
    }
  });

  void (async () => {
    try {
      config = await client.get<RoutingConfig>('/api/routing');
    } catch {
      message = '读取路由配置失败（使用空配置）';
      messageKind = 'error';
    }
    render();
  })();

  render();
  return { unmount: () => root.replaceChildren() };
}

