import type { JSX } from 'react';

export type HealthDimensionKey =
  | 'installed'
  | 'authenticated'
  | 'sessionReady'
  | 'taskReady'
  | 'mcpHealthy'
  | 'memorySync';

export type HealthDimensionStatus = 'ok' | 'warn' | 'fail' | 'unknown';
export type HealthAggregateCode = 'ready' | 'partial' | 'login_only' | 'unavailable';

export interface HealthFixActionData {
  label: string;
  action:
    | 'install'
    | 'login'
    | 'probe'
    | 'authorize_workspace'
    | 'configure_models'
    | 'configure_mcp'
    | 'configure_memory'
    | 'recheck';
}

export interface AgentHealthDimensionData {
  key: HealthDimensionKey;
  label: string;
  status: HealthDimensionStatus;
  summary: string;
  detail: string | null;
  lastCheckedAt: string | null;
  evidenceSource?: string;
  reason?: string;
  fixAction: HealthFixActionData | null;
}

export interface AgentHealthMatrixData {
  agentId: string;
  aggregateCode: HealthAggregateCode;
  aggregateLabel: string;
  aggregateTone: 'done' | 'warn' | 'active' | 'blocked';
  allReady: boolean;
  okCount: number;
  totalCount: 6;
  dimensions: AgentHealthDimensionData[];
  updatedAt: string;
  repairNote?: string;
  repairActions?: string[];
  repairPrompt?: string;
}

export function formatRelativeCheckTime(iso: string | null, now = Date.now()): string {
  if (!iso) return '未实测';
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return '未实测';
  const diffSec = Math.max(0, Math.floor((now - parsed) / 1000));
  if (diffSec < 60) return '刚刚实测';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前实测`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} 小时前实测`;
  return `${Math.floor(diffHour / 24)} 天前实测`;
}

const names: Record<HealthDimensionKey, string> = {
  installed: '客户端', authenticated: '授权', sessionReady: '会话',
  taskReady: '任务', mcpHealthy: 'MCP 工具', memorySync: '共享记忆',
};

function healthText(dim: AgentHealthDimensionData) {
  if (dim.status === 'ok') return {
    installed: '已安装', authenticated: '有效', sessionReady: '可用',
    taskReady: '就绪', mcpHealthy: '可用', memorySync: '在线',
  }[dim.key];
  if (dim.key === 'memorySync' && /未开启|未绑定|已停用|已撤回/.test(dim.detail ?? '')) return '未启用';
  if (dim.key === 'mcpHealthy' && dim.status === 'unknown' && dim.evidenceSource === 'server_handshake') return '服务已通';
  if (dim.status === 'fail') return dim.key === 'authenticated' ? '已失效' : '异常';
  if (dim.status === 'warn' && dim.key === 'taskReady') return '受限';
  return '待验证';
}

function guidance(dim: AgentHealthDimensionData) {
  if (dim.status === 'ok') return '';
  switch (dim.key) {
    case 'installed': return dim.status === 'fail' ? '请安装客户端，或在编辑中更正启动命令。' : '请确认客户端已安装。';
    case 'authenticated': return dim.status === 'fail' ? '请在原客户端完成授权，再回来复查。' : '收到会话回复后会自动确认授权。';
    case 'sessionReady': return dim.status === 'fail' ? '请打开原客户端，确认可用后重试。' : '桌面端自动核验近期会话。暂无记录时，收到首次回复后自动验证。';
    case 'taskReady':
      if (dim.fixAction?.action === 'configure_models') return '桌面端会自动读取本机模型。若仍为空，请检查客户端登录状态或在编辑中配置模型。';
      if (dim.fixAction?.action === 'authorize_workspace') return '请在编辑中设置有读写权限的工作目录。';
      return dim.detail ?? dim.summary;
    case 'mcpHealthy':
      if (dim.status === 'unknown' && dim.evidenceSource === 'server_handshake') return '服务已连通，客户端首次成功调用 Daxe 工具后会自动验证。';
      return /过期|撤销/.test(dim.detail ?? '') ? '请重新授权 MCP 连接。' : dim.detail || '正在等待 MCP 自动巡检。';
    case 'memorySync': return dim.detail || '请在共享记忆中确认 Honcho 服务已启动。';
  }
}

export function healthAdvice(matrix: AgentHealthMatrixData) {
  const dims = matrix.dimensions;
  const issue = dims.find(d => d.status === 'fail')
    ?? dims.find(d => d.key === 'sessionReady' && d.status !== 'ok')
    ?? dims.find(d => d.status === 'warn')
    ?? dims.find(d => d.status !== 'ok');
  return issue ? guidance(issue) : '各项检查均已通过，可以开始工作。';
}

function aggregateColors(tone: AgentHealthMatrixData['aggregateTone']): {
  bg: string;
  fg: string;
  border: string;
} {
  switch (tone) {
    case 'done':
      return {
        bg: 'color-mix(in srgb, var(--success) 12%, var(--panel))',
        fg: 'var(--success)',
        border: 'color-mix(in srgb, var(--success) 35%, var(--border))',
      };
    case 'warn':
      return {
        bg: 'color-mix(in srgb, var(--warning) 12%, var(--panel))',
        fg: 'var(--warning)',
        border: 'color-mix(in srgb, var(--warning) 35%, var(--border))',
      };
    case 'active':
      return {
        bg: 'color-mix(in srgb, var(--pd-blue, var(--focus-ring)) 12%, var(--panel))',
        fg: 'var(--pd-blue, var(--focus-ring))',
        border: 'color-mix(in srgb, var(--pd-blue, var(--focus-ring)) 35%, var(--border))',
      };
    case 'blocked':
    default:
      return {
        bg: 'color-mix(in srgb, var(--danger) 12%, var(--panel))',
        fg: 'var(--danger)',
        border: 'color-mix(in srgb, var(--danger) 35%, var(--border))',
      };
  }
}

export interface AgentHealthMatrixProps {
  matrix: AgentHealthMatrixData;
  agentName?: string;
  offline?: boolean;
  variant?: 'full' | 'compact';
  busy?: boolean;
  onRecheck?: () => void;
  onFix?: (dimension: AgentHealthDimensionData) => void;
}

/**
 * TAN-11194：6 维分层健康矩阵组件（统一复用于引导向导、智能体列表与详情抽屉）。
 * 严格区分 4 态单项胶囊与防误导聚合标签，绝不凭单一 CLI 登录标为「全部就绪」。
 */
export function AgentHealthMatrix({
  matrix,
  agentName,
  variant = 'full',
  offline = false,
  busy = false,
  onRecheck,
  onFix,
}: AgentHealthMatrixProps): JSX.Element {
  const aggStyle = aggregateColors(matrix.aggregateTone);

  if (variant === 'compact') {
    return (
      <div className="health-compact-bar" data-testid="agent-health-compact" data-aggregate={matrix.aggregateCode}>
        <dl className="health-readings" aria-label="连接状态">
          {matrix.dimensions.map((dim) => (
            <div key={dim.key} title={dim.detail || dim.summary}>
              <dt>{names[dim.key]}</dt>
              <dd data-state={dim.status}>{healthText(dim)}</dd>
            </div>
          ))}
        </dl>
        <p className="health-advice">
          {offline ? '请在远程设备启动桥接服务，等待心跳恢复。' : healthAdvice(matrix)}
        </p>
      </div>
    );
  }

  return (
    <section
      className="health-matrix-card"
      data-testid="agent-health-matrix"
      data-aggregate={matrix.aggregateCode}
    >
      <div className="health-matrix-head">
        <div className="health-matrix-title">
          {agentName ? <strong>{agentName}</strong> : <strong>连接诊断</strong>}
          <span
            className="health-aggregate-pill"
            data-testid="health-aggregate-pill"
            style={{
              background: aggStyle.bg,
              color: aggStyle.fg,
              borderColor: aggStyle.border,
            }}
          >
            {matrix.aggregateLabel}
          </span>
        </div>
        {onRecheck && (
          <button
            type="button"
            className="health-recheck-btn"
            data-testid="health-recheck-all"
            disabled={busy}
            onClick={onRecheck}
          >
            {busy ? '正在检查…' : '重新检查'}
          </button>
        )}
      </div>

      <div className="health-grid">
        {matrix.dimensions.map((dim) => {
          const advice = guidance(dim);
          return (
            <div
              key={dim.key}
              className={`health-cell st-${dim.status}`}
              data-testid={`health-dim-${dim.key}`}
              data-status={dim.status}
            >
              <strong>
                <span>{names[dim.key]}</span>
                <span className="health-value" data-state={dim.status}>{healthText(dim)}</span>
              </strong>
              <small className="health-cell-summary">{dim.summary}</small>
              {dim.status === 'ok' && dim.lastCheckedAt && (
                <small className="health-cell-time">{formatRelativeCheckTime(dim.lastCheckedAt)}</small>
              )}
              {advice && <small className="health-cell-advice">{advice}</small>}
              {dim.status !== 'ok' && dim.detail && dim.detail !== dim.summary && dim.detail !== advice && (
                <details className="health-cell-details">
                  <summary>原因详情</summary>
                  <p>{dim.detail}</p>
                </details>
              )}
              {dim.fixAction && onFix && (
                <button
                  type="button"
                  className="health-fix-btn"
                  data-testid={`health-fix-${dim.key}`}
                  disabled={busy}
                  onClick={() => onFix(dim)}
                >
                  {dim.key === 'mcpHealthy' ? '尝试修复' : '重新检查'}
                </button>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}
