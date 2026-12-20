import type { ReactElement } from 'react';

export type AgentIconKind =
  | 'dsh'
  | 'codex'
  | 'antigravity'
  | 'workbuddy'
  | 'claude'
  | 'gemini'
  | 'grok'
  | 'trae'
  | 'coze'
  | 'other';

export interface AgentIconInput {
  id?: string;
  name?: string;
  adapterType?: string | null;
  platformId?: string | null;
}

export function resolveAgentIconKind(agent: AgentIconInput): AgentIconKind {
  const adapter = (agent.adapterType ?? '').trim().toLowerCase();
  const platform = (agent.platformId ?? '').trim().toLowerCase();
  const name = (agent.name ?? '').trim().toLowerCase();

  if (adapter === 'dsh' || platform === 'deepseek-harness' || /\bdsh\b|deepseek/.test(name)) {
    return 'dsh';
  }
  if (adapter === 'codex' || platform === 'codex' || /\bcodex\b/.test(name)) {
    return 'codex';
  }
  if (
    adapter === 'antigravity' ||
    platform === 'antigravity' ||
    /antigravity|反重力|\bagy\b/.test(name)
  ) {
    return 'antigravity';
  }
  if (adapter === 'workbuddy' || platform === 'workbuddy' || /workbuddy|codebuddy/.test(name)) {
    return 'workbuddy';
  }
  if (adapter === 'claude' || platform === 'claude' || /claude/.test(name)) {
    return 'claude';
  }
  if (adapter === 'gemini' || platform === 'gemini' || /gemini/.test(name)) {
    return 'gemini';
  }
  if (platform === 'grok' || platform === 'grok-build' || platform === 'xai-grok' || /\bgrok\b/.test(name)) {
    return 'grok';
  }
  if (
    platform === 'trae' ||
    platform === 'trae-cli' ||
    platform === 'traecli' ||
    platform === 'traecode' ||
    /\btrae\b|traecli/.test(name)
  ) {
    return 'trae';
  }
  if (adapter === 'coze' || platform === 'coze' || /coze|扣子/.test(name)) {
    return 'coze';
  }
  return 'other';
}

const OFFICIAL_ICON_PATHS: Partial<Record<AgentIconKind, string>> = {
  antigravity: './assets/agents/antigravity.svg',
  dsh: './assets/agents/dsh.svg',
  codex: './assets/agents/codex.svg',
  workbuddy: './assets/agents/workbuddy.svg',
  claude: './assets/agents/claude.svg',
  gemini: './assets/agents/gemini.svg',
  grok: './assets/agents/grok.svg',
  trae: './assets/agents/trae.svg',
  coze: './assets/agents/coze.svg',
};

export function ChatAgentIcon({
  agent,
  size = 16,
  className = '',
}: {
  agent: AgentIconInput;
  size?: number;
  className?: string;
}): ReactElement {
  const kind = resolveAgentIconKind(agent);
  const label = agent.name?.trim() || '智能体';
  const iconSrc = OFFICIAL_ICON_PATHS[kind];
  return (
    <span
      className={`chat-agent-icon${className ? ` ${className}` : ''}`}
      data-agent-kind={kind}
      data-agent-name={label}
      title={label}
      aria-label={label}
      role="img"
    >
      {iconSrc ? (
        <img
          src={iconSrc}
          alt=""
          width={size}
          height={size}
          className="chat-agent-icon__img"
          draggable={false}
          aria-hidden="true"
        />
      ) : (
        <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
          <rect x="4" y="6" width="16" height="13" rx="4" stroke="currentColor" strokeWidth="1.9" />
          <path d="M12 2.5V6" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" />
          <circle cx="9.2" cy="12.5" r="1.4" fill="currentColor" />
          <circle cx="14.8" cy="12.5" r="1.4" fill="currentColor" />
        </svg>
      )}
    </span>
  );
}
