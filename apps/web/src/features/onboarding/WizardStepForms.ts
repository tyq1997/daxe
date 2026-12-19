import { createElement, useEffect, useImperativeHandle, useRef, useState, type ReactElement, type Ref } from 'react';
import { createApiClient } from '../../lib/api.ts';

/**
 * 向导前 3 步的真实表单（TAN-10041）：
 * - workspace：保存本机默认工作目录（服务端 ~/.daex/workspace.json，run 未指定 repoPath 时使用）；
 * - agent：从预设接入一个 agent（POST /api/agents）；
 * - issue：创建第一个 issue（POST /api/onboarding/issue）。
 *
 * 所有请求走 createApiClient()（自动带 x-daex-token），不裸 fetch；
 * client / adapters 可注入，便于 DOM 测试。
 */

export const WORKSPACE_STORAGE_KEY = 'daex.workspace';

type ApiClient = ReturnType<typeof createApiClient>;

declare global {
  interface Window {
    daexDesktop?: {
      chooseDirectory?: (current?: string) => Promise<string | null>;
      createDirectory?: (current?: string) => Promise<string | null>;
    };
  }
}

export interface WorkspaceStepProps {
  initial?: string;
  client?: ApiClient;
  onSave?: (path: string) => void;
  loadInitial?: boolean;
  commitRef?: Ref<() => Promise<void>>;
}

export function WorkspaceStep({ initial = '', client, onSave, loadInitial, commitRef }: WorkspaceStepProps): ReactElement {
  const [path, setPath] = useState(initial);
  const [saved, setSaved] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const edited = useRef(false);
  const pending = useRef<Promise<void> | null>(null);
  const desktopAvailable =
    typeof window !== 'undefined' && typeof window.daexDesktop?.chooseDirectory === 'function';

  useEffect(() => {
    if (!loadInitial || !client) return;
    const controller = new AbortController();
    void client.get<{ path: string | null }>('/api/onboarding/workspace', { signal: controller.signal })
      .then(({ path: configured }) => {
        if (!controller.signal.aborted && !edited.current && configured) setPath(configured);
      }).catch(() => {});
    return () => controller.abort();
  }, [client, loadInitial]);

  const choose = async (create = false): Promise<void> => {
    const picker = create ? window.daexDesktop?.createDirectory : window.daexDesktop?.chooseDirectory;
    if (!picker) return;
    try {
      const picked = await picker(path);
      if (picked) {
        edited.current = true;
        setPath(picked);
        setError('');
      }
      // 取消（null）不报错
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : create ? '创建文件夹失败' : '无法打开文件夹选择器');
    }
  };

  const save = async (): Promise<void> => {
    const value = path.trim();
    if (pending.current) return pending.current;
    if (!value || saved === value) return;
    setError('');
    setSaved(null);
    setSaving(true);
    const request = (async () => {
      const api = client ?? createApiClient();
      const result = await api.post<{ path: string }>('/api/onboarding/workspace', { path: value });
      try {
        localStorage.setItem(WORKSPACE_STORAGE_KEY, result.path);
      } catch {
        /* 隐私模式忽略 */
      }
      setSaved(result.path);
      setPath(result.path);
      onSave?.(result.path);
    })();
    pending.current = request;
    try { await request; } catch (cause) {
      setError(cause instanceof Error ? cause.message : '保存工作目录失败');
      throw cause;
    } finally {
      pending.current = null;
      setSaving(false);
    }
  };
  useImperativeHandle(commitRef, () => async () => { if (edited.current) await save(); });
  const saveFromButton = () => { void save().catch(() => {}); };

  return createElement(
    'div',
    { className: 'wizard-step wizard-step--workspace', 'data-testid': 'step-workspace' },
    createElement('label', { className: 'wizard-field', htmlFor: 'workspace-path' }, '默认工作目录（选填）'),
    createElement(
      'div',
      { className: 'wizard-path-row' },
      createElement('input', {
        'aria-label': '工作目录路径',
        id: 'workspace-path',
        'data-testid': 'workspace-input',
        value: path,
        placeholder: '/Users/me/projects 或 C:\\work\\repo',
        disabled: saving,
        'aria-invalid': Boolean(error),
        'aria-describedby': error ? 'workspace-save-error' : undefined,
        onChange: (event: { target: { value: string } }) => { edited.current = true; setPath(event.target.value); setError(''); },
        onKeyDown: (event: KeyboardEvent) => {
          if (event.key === 'Enter') saveFromButton();
        },
      }),
      desktopAvailable
        ? createElement(
            'button',
            {
              type: 'button',
              className: 'wizard-button',
              'data-testid': 'workspace-choose',
              disabled: saving,
              onClick: () => void choose(),
            },
            '选择文件夹…',
          )
        : null,
      desktopAvailable && window.daexDesktop?.createDirectory ? createElement('button', {
        type: 'button', className: 'wizard-button', disabled: saving, 'data-testid': 'workspace-create',
        onClick: () => void choose(true),
      }, '创建文件夹') : null,
      createElement('button', {
        type: 'button', className: 'wizard-button', disabled: saving || !path.trim() || saved === path.trim(),
        'data-testid': 'workspace-save', onClick: saveFromButton,
      }, saving ? '保存中…' : '保存'),
    ),
    desktopAvailable
      ? null
      : createElement(
          'p',
          { className: 'wizard-hint', 'data-testid': 'workspace-browser-hint' },
          '浏览器模式无法读取系统文件夹，请手动输入绝对路径。',
        ),
    saved && (saved === path.trim())
      ? createElement('p', { className: 'wizard-hint workflow-notice', role: 'status', 'data-testid': 'workspace-saved' }, `已保存：${saved}`)
      : null,
    error
      ? createElement('p', { className: 'wizard-error workflow-error', role: 'alert', id: 'workspace-save-error', 'data-testid': 'workspace-error' }, error)
      : null,
  );
}

export { AgentStep } from './AgentStep.tsx';

export interface IssueStepApi {
  client?: ApiClient;
  createIssue?: (input: { title: string; description?: string }) => Promise<{ identifier: string }>;
}

export function IssueStep({ api = {} }: { api?: IssueStepApi }): ReactElement {
  const client = api.client ?? createApiClient();
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const create = async (): Promise<void> => {
    if (!title.trim()) {
      setStatus('标题必填');
      return;
    }
    setBusy(true);
    setStatus('');
    try {
      const input = { title: title.trim(), ...(description.trim() ? { description: description.trim() } : {}) };
      const issue = await (api.createIssue
        ? api.createIssue(input)
        : client.post<{ identifier: string }>('/api/onboarding/issue', input));
      setStatus(`已创建 ${issue.identifier}`);
    } catch (error) {
      setStatus(error instanceof Error ? error.message : '创建失败');
    } finally {
      setBusy(false);
    }
  };
  return createElement(
    'div',
    { className: 'wizard-step wizard-step--issue', 'data-testid': 'step-issue' },
    createElement('input', {
      'aria-label': '事项标题',
      'data-testid': 'issue-title',
      placeholder: '用一句话描述要完成的事',
      value: title,
      onChange: (event: { target: { value: string } }) => setTitle(event.target.value),
    }),
    createElement('textarea', {
      'aria-label': '事项描述（可选）',
      'data-testid': 'issue-description',
      rows: 3,
      value: description,
      onChange: (event: { target: { value: string } }) => setDescription(event.target.value),
    }),
    createElement(
      'button',
      { type: 'button', disabled: busy, 'data-testid': 'issue-create', onClick: () => void create() },
      busy ? '创建中…' : '创建事项',
    ),
    status ? createElement('p', { className: 'wizard-hint', 'data-testid': 'issue-status' }, status) : null,
  );
}
