import { useCallback, useEffect, useState, type ReactElement } from 'react';
import { toast } from '../../lib/api.ts';
import {
  DEFAULT_STUDIO_DEPLOY_CONFIG,
  type StudioDeployConfig,
  type StudioDeployMode,
  type StudioDeployRecord,
  type StudioDeployState,
  type StudioProjectRecord,
  type StudioRepoAuthType,
  type StudioRepoPushResult,
  type StudioRepoStatus,
} from './contracts.ts';
import type { StudioApi } from './studio-api.ts';

export type DeployRepoDialogTab = 'deploy' | 'repo';

export interface StudioDeployRepoDialogProps {
  api: StudioApi;
  project: StudioProjectRecord;
  initialTab: DeployRepoDialogTab;
  deployState: StudioDeployState | null;
  repoStatus: StudioRepoStatus | null;
  onDeployStateChange: (next: StudioDeployState) => void;
  onRepoStatusChange: (next: StudioRepoStatus) => void;
  /** 提示词部署（首选）：将整理好的部署请求直接发送到当前焦点 AI 会话。 */
  onPromptDeployToChat?: (prompt: string) => void;
  /** 当前焦点会话名称提示。 */
  focusTargetLabel?: string;
  onClose: () => void;
}

const PROVIDER_LABELS: Record<StudioRepoStatus['provider'], string> = {
  github: 'GitHub',
  gitee: 'Gitee',
  gitlab: 'GitLab',
  custom: '自定义 Git',
  none: '未绑定远程仓库',
};

/**
 * 实时预览区配套的「部署与服务器配置（默认本地）」+「代码仓库与一键推送」弹窗。
 */
export function StudioDeployRepoDialog({
  api,
  project,
  initialTab,
  deployState,
  repoStatus,
  onDeployStateChange,
  onRepoStatusChange,
  onPromptDeployToChat,
  focusTargetLabel,
  onClose,
}: StudioDeployRepoDialogProps): ReactElement {
  const [tab, setTab] = useState<DeployRepoDialogTab>(initialTab);

  // 部署与服务器配置表单状态（默认 mode = 'local'）
  const [config, setConfig] = useState<StudioDeployConfig>(
    () => deployState?.config ?? DEFAULT_STUDIO_DEPLOY_CONFIG,
  );
  const [deployNote, setDeployNote] = useState('');
  const [savingDeploy, setSavingDeploy] = useState(false);
  const [testingDeploy, setTestingDeploy] = useState(false);
  const [deploying, setDeploying] = useState(false);
  const [stoppingLocal, setStoppingLocal] = useState(false);
  const [testFeedback, setTestFeedback] = useState<{ ok: boolean; message: string; output?: string } | null>(null);
  const [lastDeployRecord, setLastDeployRecord] = useState<StudioDeployRecord | null>(
    () => deployState?.history[0] ?? null,
  );
  const [deployError, setDeployError] = useState('');

  // 代码仓库配置与推送状态
  const [remoteName, setRemoteName] = useState(repoStatus?.remoteName || 'origin');
  const [remoteUrl, setRemoteUrl] = useState(repoStatus?.remoteUrl || '');
  const [branch, setBranch] = useState(repoStatus?.targetBranch || repoStatus?.branch || 'main');
  const [userName, setUserName] = useState(repoStatus?.userName || '');
  const [userEmail, setUserEmail] = useState(repoStatus?.userEmail || '');
  const [authType, setAuthType] = useState<StudioRepoAuthType>(repoStatus?.authType || 'system');
  const [authUsername, setAuthUsername] = useState(repoStatus?.authUsername || '');
  const [authToken, setAuthToken] = useState('');
  const [sshKeyPath, setSshKeyPath] = useState(repoStatus?.sshKeyPath || '');
  const [defaultCommitMessage, setDefaultCommitMessage] = useState(repoStatus?.defaultCommitMessage || '');
  const [commitMessage, setCommitMessage] = useState('');
  const [savingRepo, setSavingRepo] = useState(false);
  const [pushingRepo, setPushingRepo] = useState(false);
  const [pushResult, setPushResult] = useState<StudioRepoPushResult | null>(null);
  const [repoError, setRepoError] = useState('');

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);

  useEffect(() => {
    if (deployState?.config) setConfig(deployState.config);
    if (deployState?.history[0]) setLastDeployRecord((prev) => prev ?? deployState.history[0]!);
  }, [deployState]);

  useEffect(() => {
    if (!repoStatus) return;
    setRemoteName(repoStatus.remoteName || 'origin');
    setRemoteUrl(repoStatus.remoteUrl || '');
    setBranch(repoStatus.targetBranch || repoStatus.branch || 'main');
    setUserName(repoStatus.userName || '');
    setUserEmail(repoStatus.userEmail || '');
    setAuthType(repoStatus.authType || 'system');
    setAuthUsername(repoStatus.authUsername || '');
    setSshKeyPath(repoStatus.sshKeyPath || '');
    setDefaultCommitMessage(repoStatus.defaultCommitMessage || '');
  }, [repoStatus]);

  const refreshRepo = useCallback(async () => {
    if (!api.getRepoStatus) return;
    try {
      const fresh = await api.getRepoStatus(project.id);
      onRepoStatusChange(fresh);
    } catch {
      /* ignore */
    }
  }, [api, onRepoStatusChange, project.id]);

  useEffect(() => {
    if (tab === 'repo') {
      void refreshRepo();
    }
  }, [tab, refreshRepo]);

  const desktopCanPickDir =
    typeof window !== 'undefined' && typeof window.daexDesktop?.chooseDirectory === 'function';

  const pickExportDir = async (): Promise<void> => {
    const picker = window.daexDesktop?.chooseDirectory;
    if (!picker) return;
    try {
      const picked = await picker(config.local.exportDir || undefined);
      if (picked) {
        setConfig((prev) => ({ ...prev, local: { ...prev.local, exportDir: picked } }));
      }
    } catch {
      /* ignore */
    }
  };

  const handleSaveDeploy = async (): Promise<StudioDeployState | null> => {
    if (!api.saveDeployConfig) return null;
    setSavingDeploy(true);
    setDeployError('');
    try {
      const next = await api.saveDeployConfig(project.id, config);
      onDeployStateChange(next);
      toast('部署与服务器配置已保存', 'info');
      return next;
    } catch (cause) {
      setDeployError(cause instanceof Error ? cause.message : '保存部署配置失败');
      return null;
    } finally {
      setSavingDeploy(false);
    }
  };

  const handleTestConnection = async (): Promise<void> => {
    if (!api.testDeployConnection) return;
    setTestingDeploy(true);
    setDeployError('');
    setTestFeedback(null);
    try {
      const res = await api.testDeployConnection(project.id, config);
      setTestFeedback(res);
    } catch (cause) {
      setTestFeedback({
        ok: false,
        message: cause instanceof Error ? cause.message : '连通性测试失败',
      });
    } finally {
      setTestingDeploy(false);
    }
  };

  const buildDeployPrompt = (): string => {
    const lines: string[] = [
      `请帮我完成当前项目「${project.name}」的部署（工作区目录：${project.rootPath}）：`,
    ];
    if (config.mode === 'local') {
      lines.push(`- 部署目标：本地服务器`);
      lines.push(`- 监听地址：${config.local.host || '127.0.0.1'}`);
      lines.push(`- 监听端口：${config.local.port > 0 ? config.local.port : '自动分配可用空闲端口'}`);
      if (config.local.exportDir.trim()) {
        lines.push(`- 本地同步导出目录：${config.local.exportDir.trim()}`);
      }
    } else if (config.mode === 'ssh') {
      lines.push(`- 部署目标：SSH 远程服务器`);
      lines.push(`- 服务器地址：${config.ssh.username || 'root'}@${config.ssh.host.trim()}:${config.ssh.port || 22}`);
      lines.push(`- 远端部署目录：${config.ssh.remotePath.trim()}`);
      if (config.ssh.privateKeyPath.trim()) {
        lines.push(`- SSH 私钥路径：${config.ssh.privateKeyPath.trim()}`);
      }
      if (config.ssh.postDeployCommand.trim()) {
        lines.push(`- 发布后命令：${config.ssh.postDeployCommand.trim()}`);
      }
      if (config.ssh.publicUrl.trim()) {
        lines.push(`- 公网访问地址：${config.ssh.publicUrl.trim()}`);
      }
    } else {
      lines.push(`- 部署目标：自定义部署命令`);
      lines.push(`- 部署命令：${config.custom.command.trim()}`);
      if (config.custom.publicUrl.trim()) {
        lines.push(`- 预期访问地址：${config.custom.publicUrl.trim()}`);
      }
    }
    if (config.outputDir.trim()) lines.push(`- 构建产物目录：${config.outputDir.trim()}`);
    if (config.buildCommand.trim()) lines.push(`- 构建命令：${config.buildCommand.trim()}`);
    if (deployNote.trim()) lines.push(`- 补充要求：${deployNote.trim()}`);
    lines.push(
      '执行要求：先确认并完成生产构建（确保无编译错误），按上述目标完成部署与启动/上传验证，最后给出可访问地址与部署结果摘要。',
    );
    return lines.join('\n');
  };

  const handlePromptDeploy = async (): Promise<void> => {
    setDeployError('');
    if (config.mode === 'ssh' && (!config.ssh.host.trim() || !config.ssh.remotePath.trim())) {
      setDeployError('请先填写远程服务器地址（Host）和远端部署目录');
      return;
    }
    if (config.mode === 'custom' && !config.custom.command.trim()) {
      setDeployError('请先填写部署命令或目标平台命令');
      return;
    }
    if (api.saveDeployConfig) {
      try {
        const saved = await api.saveDeployConfig(project.id, config);
        onDeployStateChange(saved);
      } catch {
        /* 保存配置失败不阻塞发送提示词 */
      }
    }
    const prompt = buildDeployPrompt();
    if (onPromptDeployToChat) {
      onPromptDeployToChat(prompt);
      onClose();
    } else {
      await handleRunDeploy();
    }
  };

  const handleRunDeploy = async (): Promise<void> => {
    if (!api.runDeploy) return;
    setDeploying(true);
    setDeployError('');
    try {
      if (api.saveDeployConfig) {
        const saved = await api.saveDeployConfig(project.id, config);
        onDeployStateChange(saved);
      }
      const res = await api.runDeploy(project.id, { mode: config.mode });
      onDeployStateChange(res.state);
      setLastDeployRecord(res.record);
      toast(res.record.message, res.record.ok ? 'info' : 'error');
    } catch (cause) {
      setDeployError(cause instanceof Error ? cause.message : '部署执行失败');
    } finally {
      setDeploying(false);
    }
  };

  const handleStopLocal = async (): Promise<void> => {
    if (!api.stopLocalDeploy) return;
    setStoppingLocal(true);
    try {
      const next = await api.stopLocalDeploy(project.id);
      onDeployStateChange(next);
      toast('已停止本地部署服务', 'info');
    } catch (cause) {
      setDeployError(cause instanceof Error ? cause.message : '停止本地部署服务失败');
    } finally {
      setStoppingLocal(false);
    }
  };

  const handleSaveRepo = async (): Promise<StudioRepoStatus | null> => {
    if (!api.saveRepoConfig) return null;
    setSavingRepo(true);
    setRepoError('');
    try {
      const next = await api.saveRepoConfig(project.id, {
        remoteName: remoteName.trim() || 'origin',
        remoteUrl: remoteUrl.trim(),
        branch: branch.trim() || 'main',
        userName: userName.trim() || undefined,
        userEmail: userEmail.trim() || undefined,
        defaultCommitMessage: defaultCommitMessage.trim() || undefined,
        authType,
        authUsername: authUsername.trim() || undefined,
        ...(authToken.trim() ? { authToken: authToken.trim() } : {}),
        sshKeyPath: sshKeyPath.trim() || undefined,
        initIfMissing: true,
      });
      setAuthToken('');
      onRepoStatusChange(next);
      toast('代码仓库配置已保存', 'info');
      return next;
    } catch (cause) {
      setRepoError(cause instanceof Error ? cause.message : '保存代码仓库配置失败');
      return null;
    } finally {
      setSavingRepo(false);
    }
  };

  const handlePushRepo = async (): Promise<void> => {
    if (!api.pushRepo) return;
    setPushingRepo(true);
    setRepoError('');
    setPushResult(null);
    try {
      // 如果用户在表单中刚填了或改了仓库地址/分支/认证信息，先自动保存配置再推送
      const currentTargetBranch = repoStatus?.targetBranch || repoStatus?.branch || '';
      if (
        api.saveRepoConfig &&
        (remoteUrl.trim() !== (repoStatus?.remoteUrl ?? '') ||
          branch.trim() !== currentTargetBranch ||
          remoteName.trim() !== (repoStatus?.remoteName ?? 'origin') ||
          authType !== (repoStatus?.authType ?? 'system') ||
          authUsername.trim() !== (repoStatus?.authUsername ?? '') ||
          Boolean(authToken.trim()) ||
          sshKeyPath.trim() !== (repoStatus?.sshKeyPath ?? '') ||
          !repoStatus?.isGitRepo)
      ) {
        const saved = await api.saveRepoConfig(project.id, {
          remoteName: remoteName.trim() || 'origin',
          remoteUrl: remoteUrl.trim(),
          branch: branch.trim() || 'main',
          userName: userName.trim() || undefined,
          userEmail: userEmail.trim() || undefined,
          defaultCommitMessage: defaultCommitMessage.trim() || undefined,
          authType,
          authUsername: authUsername.trim() || undefined,
          ...(authToken.trim() ? { authToken: authToken.trim() } : {}),
          sshKeyPath: sshKeyPath.trim() || undefined,
          initIfMissing: true,
        });
        setAuthToken('');
        onRepoStatusChange(saved);
      }
      const res = await api.pushRepo(project.id, {
        commitMessage: commitMessage.trim() || defaultCommitMessage.trim() || undefined,
        remoteName: remoteName.trim() || 'origin',
        branch: branch.trim() || 'main',
        autoCommit: true,
        setUpstream: true,
      });
      setPushResult(res);
      onRepoStatusChange(res.status);
      if (res.ok) {
        setCommitMessage('');
      }
      toast(res.message, res.ok ? 'info' : 'error');
    } catch (cause) {
      setRepoError(cause instanceof Error ? cause.message : '推送代码仓库失败');
    } finally {
      setPushingRepo(false);
    }
  };

  const localRuntime = deployState?.localRuntime ?? null;
  const history = deployState?.history ?? [];

  return (
    <div
      className="st-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label="部署服务器与代码仓库配置"
      data-testid="studio-deploy-repo-dialog"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="st-modal st-deploy-modal">
        <header className="st-modal__head">
          <div className="st-deploy-modal__head-left">
            <h3>部署与代码仓库 · {project.name}</h3>
            <div className="st-seg" role="tablist" aria-label="配置页签">
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'deploy'}
                data-testid="studio-deploy-tab-deploy"
                className={tab === 'deploy' ? 'is-active' : ''}
                onClick={() => setTab('deploy')}
              >
                部署与服务器
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={tab === 'repo'}
                data-testid="studio-deploy-tab-repo"
                className={tab === 'repo' ? 'is-active' : ''}
                onClick={() => {
                  setTab('repo');
                  void refreshRepo();
                }}
              >
                代码仓库{repoStatus?.dirtyCount ? ` (${repoStatus.dirtyCount})` : ''}
              </button>
            </div>
          </div>
          <button
            type="button"
            className="st-btn st-btn--ghost st-btn--xs"
            onClick={onClose}
            aria-label="关闭弹窗"
          >
            ×
          </button>
        </header>

        {tab === 'deploy' ? (
          <div className="st-deploy-panel" data-testid="studio-deploy-panel">
            {/* 部署目标选择（默认选择本地，精简无冗余小字） */}
            <div className="st-deploy-modes" role="radiogroup" aria-label="部署服务器类型">
              {(
                [
                  { id: 'local' as StudioDeployMode, title: '本地服务器（默认）' },
                  { id: 'ssh' as StudioDeployMode, title: 'SSH 远程服务器' },
                  { id: 'custom' as StudioDeployMode, title: '自定义部署命令' },
                ] as const
              ).map((item) => {
                const selected = config.mode === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    data-testid={`studio-deploy-mode-${item.id}`}
                    className={`st-deploy-mode-card${selected ? ' is-active' : ''}`}
                    onClick={() => {
                      setConfig((prev) => ({ ...prev, mode: item.id }));
                      setTestFeedback(null);
                      setDeployError('');
                    }}
                  >
                    <strong>{item.title}</strong>
                  </button>
                );
              })}
            </div>

            {/* 本地运行态横幅 */}
            {localRuntime?.running && (
              <div className="st-deploy-live-banner" data-testid="studio-deploy-local-live">
                <div className="st-deploy-live-banner__info">
                  <span className="st-status-dot is-ok" aria-hidden="true" />
                  <strong>本地部署运行中</strong>
                  <a
                    href={localRuntime.url}
                    target="_blank"
                    rel="noreferrer"
                    className="mono st-deploy-link"
                  >
                    {localRuntime.url}
                  </a>
                </div>
                <button
                  type="button"
                  className="st-btn st-btn--secondary st-btn--xs"
                  data-testid="studio-deploy-stop-local"
                  disabled={stoppingLocal}
                  onClick={() => void handleStopLocal()}
                >
                  {stoppingLocal ? '停止中…' : '停止服务'}
                </button>
              </div>
            )}

            {/* 按模式仅展示必填/核心配置，其余收进高级选项 */}
            {config.mode === 'local' && (
              <div className="st-deploy-section" data-testid="studio-deploy-local-fields">
                <div className="st-deploy-grid">
                  <label className="st-form-field">
                    <span className="st-label">监听端口（0 为自动分配）</span>
                    <input
                      className="st-input mono"
                      type="number"
                      min={0}
                      max={65535}
                      data-testid="studio-deploy-local-port"
                      value={config.local.port}
                      onChange={(e) =>
                        setConfig((prev) => ({
                          ...prev,
                          local: { ...prev.local, port: Number(e.target.value) || 0 },
                        }))
                      }
                    />
                  </label>
                  <label className="st-form-field">
                    <span className="st-label">监听地址</span>
                    <input
                      className="st-input mono"
                      value={config.local.host}
                      placeholder="127.0.0.1"
                      onChange={(e) =>
                        setConfig((prev) => ({
                          ...prev,
                          local: { ...prev.local, host: e.target.value },
                        }))
                      }
                    />
                  </label>
                </div>
                <div className="st-form-field">
                  <span className="st-label">同步导出到本地目录（选填）</span>
                  <div className="st-path-row">
                    <input
                      className="st-input mono"
                      data-testid="studio-deploy-local-export-dir"
                      value={config.local.exportDir}
                      placeholder="留空则直接在本机启动静态服务"
                      onChange={(e) =>
                        setConfig((prev) => ({
                          ...prev,
                          local: { ...prev.local, exportDir: e.target.value },
                        }))
                      }
                    />
                    {desktopCanPickDir && (
                      <button
                        type="button"
                        className="st-btn st-btn--secondary st-btn--sm"
                        onClick={() => void pickExportDir()}
                      >
                        选择目录…
                      </button>
                    )}
                  </div>
                </div>
              </div>
            )}

            {config.mode === 'ssh' && (
              <div className="st-deploy-section" data-testid="studio-deploy-ssh-fields">
                <div className="st-deploy-grid">
                  <label className="st-form-field">
                    <span className="st-label">服务器地址 (Host) *</span>
                    <input
                      className="st-input mono"
                      data-testid="studio-deploy-ssh-host"
                      value={config.ssh.host}
                      placeholder="192.168.1.100 或 server.example.com"
                      onChange={(e) =>
                        setConfig((prev) => ({
                          ...prev,
                          ssh: { ...prev.ssh, host: e.target.value },
                        }))
                      }
                    />
                  </label>
                  <label className="st-form-field">
                    <span className="st-label">远端部署目录 *</span>
                    <input
                      className="st-input mono"
                      data-testid="studio-deploy-ssh-path"
                      value={config.ssh.remotePath}
                      placeholder="/var/www/my-site"
                      onChange={(e) =>
                        setConfig((prev) => ({
                          ...prev,
                          ssh: { ...prev.ssh, remotePath: e.target.value },
                        }))
                      }
                    />
                  </label>
                  <label className="st-form-field">
                    <span className="st-label">登录用户名</span>
                    <input
                      className="st-input mono"
                      value={config.ssh.username}
                      placeholder="root"
                      onChange={(e) =>
                        setConfig((prev) => ({
                          ...prev,
                          ssh: { ...prev.ssh, username: e.target.value },
                        }))
                      }
                    />
                  </label>
                  <label className="st-form-field">
                    <span className="st-label">SSH 端口</span>
                    <input
                      className="st-input mono"
                      type="number"
                      min={1}
                      max={65535}
                      value={config.ssh.port}
                      onChange={(e) =>
                        setConfig((prev) => ({
                          ...prev,
                          ssh: { ...prev.ssh, port: Number(e.target.value) || 22 },
                        }))
                      }
                    />
                  </label>
                </div>
              </div>
            )}

            {config.mode === 'custom' && (
              <div className="st-deploy-section" data-testid="studio-deploy-custom-fields">
                <label className="st-form-field">
                  <span className="st-label">部署命令 *</span>
                  <input
                    className="st-input mono"
                    data-testid="studio-deploy-custom-cmd"
                    value={config.custom.command}
                    placeholder="例如：npx wrangler pages deploy dist 或 npx vercel --prod"
                    onChange={(e) =>
                      setConfig((prev) => ({
                        ...prev,
                        custom: { ...prev.custom, command: e.target.value },
                      }))
                    }
                  />
                </label>
              </div>
            )}

            <label className="st-form-field">
              <span className="st-label">补充部署说明（选填，提示词部署会一并发给 AI）</span>
              <input
                className="st-input"
                data-testid="studio-deploy-prompt-note"
                value={deployNote}
                placeholder="例如：配置 Nginx 反向代理、绑定域名或开启 HTTPS"
                onChange={(e) => setDeployNote(e.target.value)}
              />
            </label>

            <details className="st-deploy-advanced">
              <summary>高级选项（产物目录 / 构建命令 / SSH 私钥与发布后命令）</summary>
              <div className="st-deploy-advanced__body">
                <div className="st-deploy-grid">
                  <label className="st-form-field">
                    <span className="st-label">构建产物目录</span>
                    <input
                      className="st-input mono"
                      data-testid="studio-deploy-output-dir"
                      value={config.outputDir}
                      placeholder="dist"
                      onChange={(e) => setConfig((prev) => ({ ...prev, outputDir: e.target.value }))}
                    />
                  </label>
                  <label className="st-form-field">
                    <span className="st-label">自定义构建命令</span>
                    <input
                      className="st-input mono"
                      value={config.buildCommand}
                      placeholder="留空自动识别"
                      onChange={(e) => setConfig((prev) => ({ ...prev, buildCommand: e.target.value }))}
                    />
                  </label>
                </div>
                <label className="st-check-row st-deploy-check">
                  <input
                    type="checkbox"
                    checked={config.buildBeforeDeploy}
                    onChange={(e) =>
                      setConfig((prev) => ({ ...prev, buildBeforeDeploy: e.target.checked }))
                    }
                  />
                  <span>手动部署前自动执行构建</span>
                </label>
                {config.mode === 'ssh' && (
                  <div className="st-deploy-grid">
                    <label className="st-form-field">
                      <span className="st-label">SSH 私钥路径</span>
                      <input
                        className="st-input mono"
                        value={config.ssh.privateKeyPath}
                        placeholder="留空使用系统 SSH Agent"
                        onChange={(e) =>
                          setConfig((prev) => ({
                            ...prev,
                            ssh: { ...prev.ssh, privateKeyPath: e.target.value },
                          }))
                        }
                      />
                    </label>
                    <label className="st-form-field">
                      <span className="st-label">公网访问地址</span>
                      <input
                        className="st-input mono"
                        value={config.ssh.publicUrl}
                        placeholder="https://example.com"
                        onChange={(e) =>
                          setConfig((prev) => ({
                            ...prev,
                            ssh: { ...prev.ssh, publicUrl: e.target.value },
                          }))
                        }
                      />
                    </label>
                    <label className="st-form-field">
                      <span className="st-label">上传后远端命令</span>
                      <input
                        className="st-input mono"
                        value={config.ssh.postDeployCommand}
                        placeholder="sudo nginx -s reload"
                        onChange={(e) =>
                          setConfig((prev) => ({
                            ...prev,
                            ssh: { ...prev.ssh, postDeployCommand: e.target.value },
                          }))
                        }
                      />
                    </label>
                  </div>
                )}
                {config.mode === 'custom' && (
                  <label className="st-form-field">
                    <span className="st-label">预期访问地址</span>
                    <input
                      className="st-input mono"
                      value={config.custom.publicUrl}
                      placeholder="https://my-site.pages.dev"
                      onChange={(e) =>
                        setConfig((prev) => ({
                          ...prev,
                          custom: { ...prev.custom, publicUrl: e.target.value },
                        }))
                      }
                    />
                  </label>
                )}
              </div>
            </details>

            {testFeedback && (
              <div
                className={`st-deploy-feedback ${testFeedback.ok ? 'is-ok' : 'is-err'}`}
                role="status"
              >
                <strong>{testFeedback.message}</strong>
                {testFeedback.output && <code className="mono">{testFeedback.output}</code>}
              </div>
            )}

            {deployError && (
              <p className="st-error-banner" role="alert">
                {deployError}
              </p>
            )}

            <div className="st-deploy-actions">
              <button
                type="button"
                className="st-btn st-btn--ghost st-btn--sm"
                data-testid="studio-deploy-save"
                disabled={savingDeploy || deploying}
                onClick={() => void handleSaveDeploy()}
              >
                {savingDeploy ? '保存中…' : '保存配置'}
              </button>
              <button
                type="button"
                className="st-btn st-btn--ghost st-btn--sm"
                data-testid="studio-deploy-test"
                disabled={testingDeploy || deploying}
                onClick={() => void handleTestConnection()}
              >
                {testingDeploy ? '测试中…' : '测试连通性'}
              </button>
              <button
                type="button"
                className="st-btn st-btn--secondary st-btn--sm"
                data-testid="studio-deploy-run"
                disabled={deploying}
                title="直接在本地或通过 SSH/命令手动执行部署"
                onClick={() => void handleRunDeploy()}
              >
                {deploying ? '手动部署中…' : '手动部署'}
              </button>
              <button
                type="button"
                className="st-btn st-btn--primary st-btn--sm"
                data-testid="studio-deploy-prompt-run"
                disabled={deploying}
                title={
                  focusTargetLabel
                    ? `将部署请求直接发往 ${focusTargetLabel}`
                    : '将部署请求直接发送到左侧焦点会话，由 AI 执行部署'
                }
                onClick={() => void handlePromptDeploy()}
              >
                提示词部署
              </button>
            </div>

            {lastDeployRecord && (
              <div className="st-deploy-result" data-testid="studio-deploy-last-result">
                <div className="st-deploy-result__head">
                  <span className={`st-badge ${lastDeployRecord.ok ? 'st-badge--solid' : 'st-badge--danger'}`}>
                    {lastDeployRecord.ok ? '部署成功' : '部署失败'}
                  </span>
                  <span>{lastDeployRecord.message}</span>
                  <span className="st-muted-xs mono">{lastDeployRecord.durationMs}ms</span>
                </div>
                {lastDeployRecord.logs.length > 0 && (
                  <pre className="st-deploy-logs mono">{lastDeployRecord.logs.slice(-24).join('\n')}</pre>
                )}
              </div>
            )}

            {history.length > 1 && (
              <div className="st-deploy-history">
                <span className="st-label">最近部署记录 ({history.length})</span>
                <ul>
                  {history.slice(0, 5).map((rec) => (
                    <li key={rec.id}>
                      <span className={`st-status-dot ${rec.ok ? 'is-ok' : 'is-err'}`} />
                      <span>{rec.targetLabel}</span>
                      <span className="st-muted-xs mono">{rec.finishedAt.slice(0, 19).replace('T', ' ')}</span>
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        ) : (
          <div className="st-deploy-panel" data-testid="studio-repo-panel">
            <div className="st-repo-summary">
              <div className="st-repo-summary__row">
                <span className="st-badge">{repoStatus?.isGitRepo ? 'Git 已初始化' : '未初始化 Git'}</span>
                <span className="st-badge st-badge--muted">
                  {PROVIDER_LABELS[repoStatus?.provider ?? 'none']}
                </span>
                <span className="st-muted-xs mono">
                  分支：{repoStatus?.branch || branch} · 待提交改动 {repoStatus?.dirtyCount ?? 0} 项
                </span>
                <button
                  type="button"
                  className="st-btn st-btn--ghost st-btn--xs"
                  onClick={() => void refreshRepo()}
                >
                  ↻ 刷新状态
                </button>
              </div>
              {repoStatus?.lastCommit && (
                <p className="st-muted-xs mono">
                  最近提交：{repoStatus.lastCommit.shortSha} · {repoStatus.lastCommit.message}（{repoStatus.lastCommit.author}）
                </p>
              )}
            </div>

            <div className="st-deploy-section">
              <label className="st-form-field">
                <span className="st-label">远程仓库地址 (Git URL) *</span>
                <input
                  className="st-input mono"
                  data-testid="studio-repo-url-input"
                  value={remoteUrl}
                  placeholder="例如：https://gitee.com/your-org/my-site.git 或 git@github.com:org/repo.git"
                  onChange={(e) => setRemoteUrl(e.target.value)}
                />
              </label>

              <div className="st-deploy-grid">
                <label className="st-form-field">
                  <span className="st-label">推送分支</span>
                  <input
                    className="st-input mono"
                    data-testid="studio-repo-branch-input"
                    value={branch}
                    placeholder="main"
                    onChange={(e) => setBranch(e.target.value)}
                  />
                </label>
                <label className="st-form-field">
                  <span className="st-label">远端别名</span>
                  <input
                    className="st-input mono"
                    value={remoteName}
                    placeholder="origin"
                    onChange={(e) => setRemoteName(e.target.value)}
                  />
                </label>
                <label className="st-form-field">
                  <span className="st-label">提交者名称（选填）</span>
                  <input
                    className="st-input"
                    value={userName}
                    placeholder="留空沿用本机 Git 全局配置"
                    onChange={(e) => setUserName(e.target.value)}
                  />
                </label>
                <label className="st-form-field">
                  <span className="st-label">提交者邮箱（选填）</span>
                  <input
                    className="st-input mono"
                    value={userEmail}
                    placeholder="you@example.com"
                    onChange={(e) => setUserEmail(e.target.value)}
                  />
                </label>
              </div>

              <div className="st-deploy-grid">
                <label className="st-form-field">
                  <span className="st-label">推送认证方式</span>
                  <select
                    className="st-input"
                    data-testid="studio-repo-auth-type"
                    value={authType}
                    onChange={(e) => setAuthType(e.target.value as StudioRepoAuthType)}
                  >
                    <option value="system">沿用本机 Git 凭据 / SSH Agent（默认）</option>
                    <option value="token">HTTPS 个人访问令牌（Token）</option>
                    <option value="ssh_key">指定 SSH 私钥路径</option>
                  </select>
                </label>
                {authType === 'token' && (
                  <label className="st-form-field">
                    <span className="st-label">仓库登录用户名（选填）</span>
                    <input
                      className="st-input mono"
                      value={authUsername}
                      placeholder={userName || '留空默认使用提交者名称'}
                      onChange={(e) => setAuthUsername(e.target.value)}
                    />
                  </label>
                )}
                {authType === 'token' && (
                  <label className="st-form-field">
                    <span className="st-label">
                      个人访问令牌 Token{repoStatus?.hasAuthToken ? '（已保存，留空保持不变）' : ''}
                    </span>
                    <input
                      className="st-input mono"
                      type="password"
                      data-testid="studio-repo-auth-token"
                      value={authToken}
                      placeholder={repoStatus?.hasAuthToken ? '••••••••（重新输入将覆盖）' : '输入 Gitee / GitHub Personal Access Token'}
                      onChange={(e) => setAuthToken(e.target.value)}
                    />
                  </label>
                )}
                {authType === 'ssh_key' && (
                  <label className="st-form-field">
                    <span className="st-label">SSH 私钥路径</span>
                    <input
                      className="st-input mono"
                      data-testid="studio-repo-ssh-key"
                      value={sshKeyPath}
                      placeholder="例如：C:/Users/you/.ssh/id_ed25519"
                      onChange={(e) => setSshKeyPath(e.target.value)}
                    />
                  </label>
                )}
              </div>

              <label className="st-form-field">
                <span className="st-label">本次提交说明（留空将自动生成提交说明）</span>
                <input
                  className="st-input"
                  data-testid="studio-repo-commit-input"
                  value={commitMessage}
                  placeholder={defaultCommitMessage || '例如：feat: 更新首页视觉与路由跳转'}
                  onChange={(e) => setCommitMessage(e.target.value)}
                />
              </label>
            </div>

            {repoStatus && repoStatus.changedFiles.length > 0 && (
              <div className="st-repo-changes">
                <span className="st-label">待提交变更 ({repoStatus.changedFiles.length})</span>
                <ul className="mono">
                  {repoStatus.changedFiles.slice(0, 12).map((f) => (
                    <li key={`${f.status}:${f.path}`}>
                      <span className="st-repo-changes__code">{f.status}</span>
                      <span>{f.path}</span>
                    </li>
                  ))}
                  {repoStatus.changedFiles.length > 12 && (
                    <li className="st-muted-xs">… 其余 {repoStatus.changedFiles.length - 12} 项</li>
                  )}
                </ul>
              </div>
            )}

            {repoError && (
              <p className="st-error-banner" role="alert">
                {repoError}
              </p>
            )}

            <div className="st-deploy-actions">
              <button
                type="button"
                className="st-btn st-btn--secondary st-btn--sm"
                data-testid="studio-repo-save"
                disabled={savingRepo || pushingRepo}
                onClick={() => void handleSaveRepo()}
              >
                {savingRepo ? '保存中…' : '保存仓库配置'}
              </button>
              <button
                type="button"
                className="st-btn st-btn--primary st-btn--sm"
                data-testid="studio-repo-push-btn"
                disabled={pushingRepo || !remoteUrl.trim()}
                onClick={() => void handlePushRepo()}
              >
                {pushingRepo ? '正在提交并推送…' : '一键提交并推送仓库'}
              </button>
            </div>

            {pushResult && (
              <div className="st-deploy-result" data-testid="studio-repo-push-result">
                <div className="st-deploy-result__head">
                  <span className={`st-badge ${pushResult.ok ? 'st-badge--solid' : 'st-badge--danger'}`}>
                    {pushResult.ok ? '推送成功' : '推送失败'}
                  </span>
                  <span>{pushResult.message}</span>
                </div>
                {pushResult.output.length > 0 && (
                  <pre className="st-deploy-logs mono">{pushResult.output.join('\n')}</pre>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
