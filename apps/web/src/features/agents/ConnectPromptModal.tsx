import { useEffect, useMemo, useRef, useState, type JSX } from 'react';
import { copyToClipboard } from '../../lib/clipboard.ts';
import { readCurrentTeam } from '../teams/team-context.ts';

export interface ConnectPromptAgentHint {
  name: string;
  platform: string;
  status: string;
}

export function buildAutoConnectAgentsPrompt(input: {
  origin: string;
  teamId?: string | null;
  existingAgents?: readonly ConnectPromptAgentHint[];
}): string {
  const origin = input.origin.replace(/\/+$/, '');
  const mcpUrl = `${origin}/api/mcp`;
  const existingLines = (input.existingAgents ?? [])
    .slice(0, 20)
    .map((agent) => `- ${agent.name}（${agent.platform}，当前状态：${agent.status}）`);

  return [
    '请帮我自动扫描并连接本机所有可接入 Daxe 的智能体。',
    '',
    '### Daxe 环境信息',
    `- Daxe 服务地址：${origin}`,
    `- Daxe MCP 地址（Streamable HTTP）：${mcpUrl}`,
    ...(input.teamId ? [`- 当前团队 ID：${input.teamId}`] : []),
    ...(existingLines.length > 0
      ? ['- 当前已登记智能体：', ...existingLines]
      : ['- 当前已登记智能体：暂无']),
    '',
    '### 请按以下顺序自动执行',
    '1. **检查 Daxe 服务连通性**：确认 `GET ' + origin + '/api/health` 正常响应；若当前会话已接入 `daxe` MCP，优先通过 `get_workspace_info` 与 `list_agents` 读取现状。',
    '2. **扫描本机所有可用智能体 CLI / 客户端**：检测 Codex (`codex`)、DSH / DeepSeek Harness (`dsh`)、AntiGravity (`agy`)、Claude Code (`claude`)、Gemini CLI (`gemini`)、WorkBuddy (`codebuddy` / 桌面端)、Trae (`traecli`)、Grok (`grok`)、OpenCode (`opencode`) 的安装路径、版本号、登录/授权状态与默认工作目录。',
    '3. **自动接入未连接或异常的智能体（严禁重复创建同平台本机智能体）**：',
    '   - 先与当前已登记的本机智能体按平台/适配器去重比对（如 `dsh`/`deepseek-harness`、`antigravity`/`anti-gravity`、`codex`、`claude`、`gemini`、`workbuddy`、`trae`、`grok`）：**本机已存在的同一智能体绝不重复新建**；如果已存在但配置不完整（如缺少 `cwd`、`command`、未启用或状态异常），只在原记录上做补齐修复。',
    '   - 仅对本机已安装且尚未登记的新智能体，通过 Daxe 本机探测与接入能力（`POST ' + origin + '/api/agents/detect`、`POST ' + origin + '/api/agents`）完成注册与启用。',
    '   - 为各智能体客户端自动写入或补齐 `daxe` MCP 配置（`streamable-http`，URL 为 `' + mcpUrl + '`，复用本机已签发的有效 Bearer 令牌，避免覆盖其他无关 MCP 服务）。',
    '4. **逐项验证并登记模型**：',
    '   - 触发或核对每个智能体的连接状态、可用模型列表（若为空则调用 `register_agent_models` 登记）以及 MCP 工具调用（`get_workspace_info`）。',
    '5. **输出接入汇总表**：',
    '   - 用表格列出每个智能体的检测与接入结果：是否已安装、是否已登录授权、是否已接入 Daxe、MCP 是否就绪、已识别模型数；',
    '   - 若检测到 WorkBuddy 已安装但 CLI 尚未网页登录，不要阻塞其他智能体：先完成登记，并提示用户在 Daxe 右下角通知或引导页点击「立即授权」一键打开 CodeBuddy 终端选择国内站/国际站完成网页登录即可；',
    '   - 若其他智能体需要我手动扫码登录、信任自定义连接器或补充 API 密钥，请在最后单独列出明确的人工步骤。',
  ].join('\n');
}

export function ConnectPromptModal({
  open,
  onClose,
  existingAgents,
}: {
  open: boolean;
  onClose: () => void;
  existingAgents: readonly ConnectPromptAgentHint[];
}): JSX.Element | null {
  const field = useRef<HTMLTextAreaElement>(null);
  const [copyState, setCopyState] = useState<'idle' | 'copying' | 'copied' | 'failed'>('idle');

  useEffect(() => {
    if (copyState !== 'copied') return;
    const timer = setTimeout(() => setCopyState('idle'), 2500);
    return () => clearTimeout(timer);
  }, [copyState]);

  const prompt = useMemo(() => {
    const origin = typeof window !== 'undefined' && window.location?.origin
      ? window.location.origin
      : 'http://127.0.0.1:5181';
    const teamId = typeof localStorage !== 'undefined' ? readCurrentTeam(localStorage) : null;
    return buildAutoConnectAgentsPrompt({ origin, teamId, existingAgents });
  }, [existingAgents]);

  useEffect(() => {
    if (!open) {
      setCopyState('idle');
      return;
    }
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  const copyPrompt = async (): Promise<void> => {
    if (copyState === 'copying') return;
    setCopyState('copying');
    const target = field.current;
    const copied = await copyToClipboard(target?.value ?? prompt, target);
    setCopyState(copied ? 'copied' : 'failed');
    if (!copied && target) {
      target.focus({ preventScroll: true });
      target.select();
      target.setSelectionRange(0, target.value.length);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="connect-prompt-modal-title"
      data-testid="connect-prompt-modal"
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 1200,
        background: 'rgba(15, 23, 42, 0.45)',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: '20px',
      }}
    >
      <div
        style={{
          width: 'min(720px, 100%)',
          maxHeight: '85vh',
          background: 'var(--panel, #fff)',
          color: 'var(--text, #111827)',
          border: '1px solid var(--border, #e5e7eb)',
          borderRadius: '14px',
          boxShadow: '0 20px 50px rgba(15, 23, 42, 0.2)',
          display: 'flex',
          flexDirection: 'column',
          overflow: 'hidden',
        }}
      >
        <div
          style={{
            display: 'flex',
            alignItems: 'flex-start',
            justifyContent: 'space-between',
            gap: '12px',
            padding: '16px 20px 12px',
            borderBottom: '1px solid var(--border, #e5e7eb)',
          }}
        >
          <div>
            <h2 id="connect-prompt-modal-title" style={{ margin: 0, fontSize: '16px', fontWeight: 600 }}>
              提示词一键连接智能体
            </h2>
            <p style={{ margin: '4px 0 0', fontSize: '12px', color: 'var(--muted, #6b7280)', lineHeight: 1.5 }}>
              复制下方提示词，粘贴到任意本机智能体（如 Codex、DSH、AntiGravity、Claude Code、WorkBuddy 等）中发送，即可自动扫描并连接所有本机可用智能体。
            </p>
          </div>
          <button
            type="button"
            className="wb-btn wb-btn-sm"
            onClick={onClose}
            aria-label="关闭弹窗"
          >
            关闭
          </button>
        </div>

        <div style={{ padding: '14px 20px', flex: 1, overflow: 'hidden', display: 'flex', flexDirection: 'column' }}>
          <textarea
            ref={field}
            readOnly
            value={prompt}
            aria-label="一键连接智能体提示词"
            onFocus={(event) => event.currentTarget.select()}
            style={{
              width: '100%',
              minHeight: '320px',
              maxHeight: '52vh',
              resize: 'vertical',
              padding: '12px',
              borderRadius: '10px',
              border: '1px solid var(--border, #e5e7eb)',
              background: 'var(--bg, #f9fafb)',
              color: 'var(--text, #111827)',
              fontFamily: 'var(--font-mono, monospace)',
              fontSize: '12px',
              lineHeight: 1.6,
            }}
          />
        </div>

        <div
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: '12px',
            padding: '12px 20px 16px',
            borderTop: '1px solid var(--border, #e5e7eb)',
          }}
        >
          <span role="status" style={{ fontSize: '12px', color: copyState === 'failed' ? 'var(--danger)' : 'var(--muted, #6b7280)' }}>
            {copyState === 'failed'
              ? '复制失败，已选中提示词，请按 Ctrl+C 或 ⌘C 复制。'
              : '提示词已自动带入当前 Daxe 服务与 MCP 地址，可直接发送执行。'}
          </span>
          <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <button type="button" className="wb-btn wb-btn-sm" onClick={onClose}>
              取消
            </button>
            <button
              type="button"
              className="wb-btn wb-btn-sm"
              data-testid="copy-connect-prompt-btn"
              disabled={copyState === 'copying'}
              onClick={() => void copyPrompt()}
              style={{
                background: 'var(--text, #111827)',
                color: 'var(--panel, #fff)',
                borderColor: 'var(--text, #111827)',
              }}
            >
              {copyState === 'copied' ? '已复制提示词 ✓' : '复制提示词'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
