import { useMemo, useState, type ReactElement } from 'react';
import { ChatAgentIcon } from '../chat/ChatAgentIcon.tsx';
import type { PatrolModel } from '../automation/patrol-api.ts';
import type { AgentOption } from './assignee-model.ts';
import type { Choice } from './smart-store.ts';

interface Catalog {
  models: PatrolModel[];
  error?: string;
}

const fullModelLabel = (m: PatrolModel) => (m.group ? `${m.group} · ${m.label}` : m.label);

function choiceKey(agentId: string, model: string): string {
  return `${agentId}\0${model}`;
}

export function RecommendModelPicker({
  agents,
  catalogs,
  defaultAgentId,
  pool,
  disabled = false,
  onChange,
}: {
  agents: readonly AgentOption[];
  catalogs: Record<string, Catalog | undefined>;
  defaultAgentId: string;
  pool: readonly Choice[];
  disabled?: boolean;
  onChange: (next: Choice[]) => void;
}): ReactElement {
  const [selectedTab, setSelectedTab] = useState<string>(() => defaultAgentId || 'all');
  const [query, setQuery] = useState('');

  const activeTab = useMemo(() => {
    if (selectedTab === 'all') return 'all';
    if (agents.some((a) => a.id === selectedTab)) return selectedTab;
    if (defaultAgentId && agents.some((a) => a.id === defaultAgentId)) return defaultAgentId;
    return agents[0]?.id ?? 'all';
  }, [agents, defaultAgentId, selectedTab]);

  const agentMap = useMemo(() => new Map(agents.map((a) => [a.id, a])), [agents]);
  const selectedKeys = useMemo(
    () => new Set(pool.map((item) => choiceKey(item.agentId, item.model))),
    [pool],
  );

  const selectedCountByAgent = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of pool) {
      counts.set(item.agentId, (counts.get(item.agentId) ?? 0) + 1);
    }
    return counts;
  }, [pool]);

  const totalModels = useMemo(
    () => agents.reduce((sum, a) => sum + (catalogs[a.id]?.models.length ?? 0), 0),
    [agents, catalogs],
  );

  const normalizedQuery = query.trim().toLowerCase();

  // 搜索时自动跨智能体或按当前标签过滤；若在某个智能体下搜不到结果，仍明确提示可切换「全部」
  const targetAgents = useMemo(() => {
    if (activeTab === 'all') return agents;
    const match = agents.find((a) => a.id === activeTab);
    return match ? [match] : agents;
  }, [activeTab, agents]);

  const filteredEntries = useMemo(() => {
    const rows: Array<{ agent: AgentOption; model: PatrolModel; choice: Choice }> = [];
    for (const agent of targetAgents) {
      const models = catalogs[agent.id]?.models ?? [];
      for (const model of models) {
        if (normalizedQuery) {
          const haystack = `${agent.name} ${model.group ?? ''} ${model.label} ${model.id}`.toLowerCase();
          if (!haystack.includes(normalizedQuery)) continue;
        }
        rows.push({
          agent,
          model,
          choice: {
            agentId: agent.id,
            model: model.id,
            label: `${agent.name} · ${fullModelLabel(model)}`,
          },
        });
      }
    }
    return rows;
  }, [catalogs, normalizedQuery, targetAgents]);

  // 按智能体与模型分组归类，便于多模型快速扫读
  const sections = useMemo(() => {
    const grouped = new Map<
      string,
      {
        key: string;
        title: string;
        agent: AgentOption;
        showGroupOnly: boolean;
        items: Array<{ agent: AgentOption; model: PatrolModel; choice: Choice }>;
      }
    >();
    const multiAgentView = activeTab === 'all';
    for (const entry of filteredEntries) {
      const groupName = entry.model.group?.trim() || '';
      const key = multiAgentView
        ? `${entry.agent.id}\0${groupName}`
        : groupName || '__default__';
      const title = multiAgentView
        ? groupName
          ? `${entry.agent.name} · ${groupName}`
          : entry.agent.name
        : groupName;
      let bucket = grouped.get(key);
      if (!bucket) {
        bucket = {
          key,
          title,
          agent: entry.agent,
          showGroupOnly: Boolean(groupName),
          items: [],
        };
        grouped.set(key, bucket);
      }
      bucket.items.push(entry);
    }
    return [...grouped.values()];
  }, [activeTab, filteredEntries]);

  const toggleChoice = (choice: Choice, checked: boolean) => {
    const key = choiceKey(choice.agentId, choice.model);
    if (checked) {
      if (selectedKeys.has(key)) return;
      onChange([...pool, choice]);
    } else {
      onChange(pool.filter((item) => choiceKey(item.agentId, item.model) !== key));
    }
  };

  const visibleSelectedCount = filteredEntries.reduce(
    (sum, item) => sum + (selectedKeys.has(choiceKey(item.agent.id, item.model.id)) ? 1 : 0),
    0,
  );

  const selectAllVisible = () => {
    const existing = new Set(selectedKeys);
    const additions: Choice[] = [];
    for (const entry of filteredEntries) {
      const key = choiceKey(entry.agent.id, entry.model.id);
      if (!existing.has(key)) {
        existing.add(key);
        additions.push(entry.choice);
      }
    }
    if (additions.length) onChange([...pool, ...additions]);
  };

  const unselectAllVisible = () => {
    const toRemove = new Set(
      filteredEntries.map((entry) => choiceKey(entry.agent.id, entry.model.id)),
    );
    onChange(pool.filter((item) => !toRemove.has(choiceKey(item.agentId, item.model))));
  };

  const activeCatalog = activeTab !== 'all' ? catalogs[activeTab] : undefined;
  const activeAgentLoading = activeTab !== 'all' && !activeCatalog;
  const activeAgentError = activeTab !== 'all' ? activeCatalog?.error : undefined;

  return (
    <div className="si-pool si-pool-picker" data-testid="smart-model-picker">
      <div className="si-pool-head">
        <p className="si-pool-summary">
          已选 <strong>{pool.length}</strong> 个模型 · 仅在勾选范围内推荐，写入事项说明，不自动派单。
        </p>
        {pool.length > 0 && (
          <button
            type="button"
            className="si-btn si-btn-sm si-btn-ghost"
            disabled={disabled}
            onClick={() => onChange([])}
          >
            清空已选
          </button>
        )}
      </div>

      {pool.length > 0 && (
        <div className="si-pool-chips" aria-label="已选推荐模型">
          {pool.map((item) => {
            const owner = agentMap.get(item.agentId);
            return (
              <span key={choiceKey(item.agentId, item.model)} className="si-pool-chip">
                <ChatAgentIcon
                  agent={owner ?? { id: item.agentId, name: item.label.split(' · ')[0] || '智能体' }}
                  size={13}
                  className="si-pool-chip__icon"
                />
                <span className="si-pool-chip__text" title={item.label}>
                  {item.label}
                </span>
                <button
                  type="button"
                  className="si-pool-chip__remove"
                  aria-label={`移除 ${item.label}`}
                  disabled={disabled}
                  onClick={() => toggleChoice(item, false)}
                >
                  ×
                </button>
              </span>
            );
          })}
        </div>
      )}

      <div className="si-pool-tabs" role="tablist" aria-label="按智能体筛选模型">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'all'}
          className={`si-pool-tab${activeTab === 'all' ? ' is-active' : ''}${pool.length > 0 ? ' has-selected' : ''}`}
          onClick={() => setSelectedTab('all')}
        >
          <span>全部</span>
          <span className="si-pool-tab__count">
            {pool.length}/{totalModels}
          </span>
        </button>
        {agents.map((agent) => {
          const data = catalogs[agent.id];
          const count = selectedCountByAgent.get(agent.id) ?? 0;
          const total = data ? data.models.length : '…';
          const isCurrent = activeTab === agent.id;
          return (
            <button
              key={agent.id}
              type="button"
              role="tab"
              aria-selected={isCurrent}
              data-agent-tab={agent.id}
              className={`si-pool-tab${isCurrent ? ' is-active' : ''}${count > 0 ? ' has-selected' : ''}`}
              onClick={() => setSelectedTab(agent.id)}
            >
              <ChatAgentIcon agent={agent} size={13} className="si-pool-tab__icon" />
              <span className="si-pool-tab__name">{agent.name}</span>
              <span className="si-pool-tab__count">
                {count}/{total}
              </span>
            </button>
          );
        })}
      </div>

      <div className="si-pool-toolbar">
        <input
          type="search"
          className="si-pool-search"
          aria-label="搜索推荐模型"
          placeholder={activeTab === 'all' ? '搜索全部智能体模型或分组…' : '搜索当前智能体模型或分组…'}
          value={query}
          disabled={disabled}
          onChange={(event) => setQuery(event.target.value)}
        />
        <div className="si-pool-toolbar__actions">
          <button
            type="button"
            className="si-btn si-btn-sm"
            disabled={disabled || filteredEntries.length === 0 || visibleSelectedCount === filteredEntries.length}
            onClick={selectAllVisible}
          >
            全选当前
          </button>
          <button
            type="button"
            className="si-btn si-btn-sm"
            disabled={disabled || visibleSelectedCount === 0}
            onClick={unselectAllVisible}
          >
            取消当前
          </button>
        </div>
      </div>

      <div className="si-pool-viewport">
        {activeAgentLoading ? (
          <p className="si-pool-empty">读取模型中…</p>
        ) : activeAgentError ? (
          <p className="si-pool-empty" role="alert">
            {activeAgentError}
          </p>
        ) : sections.length === 0 ? (
          <div className="si-pool-empty">
            <span>{normalizedQuery ? '没有匹配的模型。' : '没有可用模型。'}</span>
            {normalizedQuery && activeTab !== 'all' && (
              <button
                type="button"
                className="si-btn si-btn-sm si-btn-ghost"
                onClick={() => setSelectedTab('all')}
              >
                在全部智能体中搜索
              </button>
            )}
          </div>
        ) : (
          <div className="si-pool-sections">
            {sections.map((section) => (
              <div key={section.key} className="si-pool-section">
                {section.title && <div className="si-pool-group-title">{section.title}</div>}
                <div className="si-pool-grid">
                  {section.items.map(({ agent, model, choice }) => {
                    const checked = selectedKeys.has(choiceKey(agent.id, model.id));
                    const displayTitle = section.showGroupOnly ? model.label : fullModelLabel(model);
                    return (
                      <label
                        key={choiceKey(agent.id, model.id)}
                        className={`si-pool-item${checked ? ' is-selected' : ''}`}
                        title={`${agent.name} · ${fullModelLabel(model)} (${model.id})`}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={disabled}
                          onChange={(event) => toggleChoice(choice, event.target.checked)}
                        />
                        <span className="si-pool-item__label">{displayTitle}</span>
                      </label>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
