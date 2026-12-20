/**
 * TAN-11237：远端桥接平台注册表（与服务端 remote-bridges.ts 对齐）。
 * TAN-11238 / TAN-11244：统一覆盖远程 DSH / WorkBuddy / Codex / Antigravity / Trae 五个平台，
 * 全部复用 remote-login.ts 的统一登录控制面与 RemoteLoginPanel 组件。
 */
export const REMOTE_BRIDGE_PLATFORMS = ['dsh', 'workbuddy', 'codex', 'antigravity', 'trae'] as const;
export type RemoteBridgePlatform = (typeof REMOTE_BRIDGE_PLATFORMS)[number];

export const REMOTE_LOGIN_PLATFORMS = ['workbuddy', 'codex', 'antigravity', 'trae'] as const;
export type RemoteLoginPlatform = (typeof REMOTE_LOGIN_PLATFORMS)[number];

export function isRemoteBridgePlatform(value: unknown): value is RemoteBridgePlatform {
  return typeof value === 'string' && (REMOTE_BRIDGE_PLATFORMS as readonly string[]).includes(value);
}

export function isRemoteLoginPlatform(value: unknown): value is RemoteLoginPlatform {
  return typeof value === 'string' && (REMOTE_LOGIN_PLATFORMS as readonly string[]).includes(value);
}

export interface RemotePlatformOption {
  id: RemoteBridgePlatform;
  /** 平台切换卡片文案，例如「远程 WorkBuddy」。 */
  label: string;
  /** 切换平台时的默认名称（用户手工修改过则不变）。 */
  defaultName: string;
  /** 面板顶部的一句话说明。 */
  description: string;
  /** 是否走统一远端登录控制面（GET/POST /api/agents/:id/remote-login）。 */
  requiresRemoteLogin: boolean;
  /** 卡片内的简短特点说明（例如「设备码登录 · Codex CLI」）。 */
  tagline: string;
  /** 官方品牌图标标识，对应 ChatAgentIcon 的 assets/agents/*.svg。 */
  icon: 'dsh' | 'workbuddy' | 'codex' | 'antigravity' | 'trae';
}

export const REMOTE_PLATFORM_OPTIONS: readonly RemotePlatformOption[] = [
  {
    id: 'dsh',
    label: '远程 DSH',
    defaultName: '远程 DSH',
    description: 'DeepSeek Harness 远程桥接：复用现有 Relay v4（局域网直连优先 + 云端端到端加密），同步会话与 MCP 工具。',
    requiresRemoteLogin: false,
    tagline: '会话与 MCP 桥接',
    icon: 'dsh',
  },
  {
    id: 'workbuddy',
    label: '远程 WorkBuddy',
    defaultName: '远程 WorkBuddy',
    description: '一键 AI 提示词 / 终端命令安装并启动后台守护，远端上线后在本机浏览器扫码登录，无需重新配置桥接。',
    requiresRemoteLogin: true,
    tagline: '扫码登录 · 后台守护',
    icon: 'workbuddy',
  },
  {
    id: 'codex',
    label: '远程 Codex',
    defaultName: '远程 Codex',
    description: '官方 Codex CLI 远程桥接：一键 AI 提示词或终端命令安装守护，远端上线后在本机浏览器输入设备码登录，无需远程桌面。',
    requiresRemoteLogin: true,
    tagline: '设备码登录 · Codex CLI',
    icon: 'codex',
  },
  {
    id: 'antigravity',
    label: '远程 Antigravity',
    defaultName: '远程 Antigravity',
    description: '官方 Antigravity（agy）远程桥接：安装守护后自动复用远端桌面端登录态并同步模型，未登录时按 agy login 引导完成授权。',
    requiresRemoteLogin: true,
    tagline: '复用桌面登录 · agy CLI',
    icon: 'antigravity',
  },
  {
    id: 'trae',
    label: '远程 Trae',
    defaultName: '远程 Trae',
    description: '官方 TRAE CLI 2.0（traecli acp serve）远程桥接：一键 AI 提示词或终端命令安装守护，远端上线后同步登录态与模型；未登录时在远端终端执行 traecli login 并重新检测。',
    requiresRemoteLogin: true,
    tagline: 'TRAE CLI 2.0 · ACP 桥接',
    icon: 'trae',
  },
];

export function remotePlatformOption(id: RemoteBridgePlatform): RemotePlatformOption | undefined {
  return REMOTE_PLATFORM_OPTIONS.find((option) => option.id === id);
}

const REMOTE_PLATFORM_LABELS: Record<RemoteLoginPlatform, string> = {
  workbuddy: 'WorkBuddy',
  codex: 'Codex',
  antigravity: 'Antigravity',
  trae: 'Trae',
};

/** 供通用登录面板显示的短平台名（WorkBuddy / Codex / Antigravity / Trae）。 */
export function remoteLoginPlatformLabel(platform: RemoteLoginPlatform): string {
  return REMOTE_PLATFORM_LABELS[platform];
}
