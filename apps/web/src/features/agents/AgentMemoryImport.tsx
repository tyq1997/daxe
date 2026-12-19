import { useEffect, useRef, useState } from 'react';
import { createApiClient, type ApiClient } from '../../lib/api.ts';
import { agentTeamHeaders } from './team-auth.ts';

const kinds = { session: '会话', skill: '技能', plugin: '插件', note: '记忆文档' } as const;
type Kind = keyof typeof kinds;
const allKinds = Object.keys(kinds) as Kind[];
export type ImportTeam = { id: string; name: string };
export type AgentMemoryImport = { destination: 'personal' | 'team'; teamId?: string } & (
  { mode: 'local'; kinds: Kind[] } | { mode: 'text'; content: string }
);

export function useAgentMemoryImport() {
  const desktop = typeof window !== 'undefined' && !!window.daexDesktop;
  const [enabled, setEnabled] = useState(false);
  const [mode, setMode] = useState<'local' | 'text'>(desktop ? 'local' : 'text');
  const [target, setTarget] = useState('');
  const [selected, setSelected] = useState<Kind[]>(allKinds);
  const [content, setContent] = useState('');
  const [error, setError] = useState('');
  const [reading, setReading] = useState(false);
  const version = useRef(0);

  function reset() {
    version.current++;
    setReading(false);
    setEnabled(false);
    setContent('');
    setTarget('');
    setError('');
    setSelected(allKinds);
    setMode(desktop ? 'local' : 'text');
  }
  function validate(): AgentMemoryImport | false | undefined {
    if (!enabled) return;
    const problem = !target
      ? '请选择记忆导入位置。'
      : mode === 'local'
        ? !selected.length
          ? '请选择要导入的类型。'
          : ''
        : reading
          ? '正在读取文件，请稍候。'
          : !content.trim()
            ? '请填写要导入的记忆。'
            : '';
    if (problem) {
      setError(problem);
      return false;
    }
    const scope =
      target === 'personal'
        ? { destination: 'personal' as const }
        : { destination: 'team' as const, teamId: target.slice(5) };
    return mode === 'local'
      ? { ...scope, mode, kinds: selected }
      : { ...scope, mode, content: content.trim() };
  }
  async function readFile(file: File) {
    const attempt = ++version.current;
    setReading(true);
    setError('');
    try {
      if (file.size > 128_000 || !/\.(?:txt|md|jsonl?)$/i.test(file.name))
        throw Error('请选择不超过 128 KB 的文本记忆文件。');
      const text = await file.text();
      if (text.length > 32_000 || text.includes('\0'))
        throw Error('记忆文件必须是文本，单次最多导入 32,000 字符。');
      if (attempt === version.current) setContent(text);
    } catch (cause) {
      if (attempt === version.current)
        setError(cause instanceof Error ? cause.message : '无法读取记忆文件');
    } finally {
      if (attempt === version.current) setReading(false);
    }
  }
  return {
    enabled,
    setEnabled,
    mode,
    setMode,
    target,
    setTarget,
    selected,
    setSelected,
    content,
    setContent,
    error,
    setError,
    reading,
    readFile,
    desktop,
    reset,
    validate,
  };
}

export function AgentMemoryImportFields({
  editor: e,
  teams,
  disabled = false,
}: {
  editor: ReturnType<typeof useAgentMemoryImport>;
  teams: readonly ImportTeam[];
  disabled?: boolean;
}) {
  const [sources, setSources] = useState('');
  useEffect(() => {
    if (!e.enabled || e.mode !== 'local') return;
    const controller = new AbortController();
    setSources('正在检查本机资料…');
    createApiClient({ onError: () => {} })
      .get<{ sources: { platform: string; count: number }[] }>(
        '/api/agent-memory/library/local-sources',
        { signal: controller.signal },
      )
      .then(({ sources: found }) => {
        if (!controller.signal.aborted)
          setSources(
            found.length
              ? found.map((s) => s.platform + ' ' + s.count + ' 项').join('、')
              : '未找到可读取的本机资料。',
          );
      })
      .catch(() => {
        if (!controller.signal.aborted) setSources('暂时无法预览本机资料。');
      });
    return () => controller.abort();
  }, [e.enabled, e.mode]);
  return (
    <fieldset
      disabled={disabled}
      className="agent-editor__memory-import"
      aria-label="智能体记忆导入"
    >
      <label className="agent-editor__memory-toggle">
        <input
          type="checkbox"
          checked={e.enabled}
          onChange={(event) => {
            e.setEnabled(event.target.checked);
            e.setError('');
          }}
        />
        导入智能体记忆
      </label>
      {e.enabled && (
        <>
          <label className="agent-field">
            导入到
            <select
              aria-label="导入到"
              value={e.target}
              onChange={(event) => {
                e.setTarget(event.target.value);
                e.setError('');
              }}
            >
              <option value="">选择导入位置</option>
              <option value="personal">个人记忆</option>
              {teams.map((t) => (
                <option key={t.id} value={'team:' + t.id}>
                  团队 · {t.name}
                </option>
              ))}
            </select>
          </label>
          {e.target && (
            <small>
              {e.target === 'personal'
                ? '导入的记忆仅本人可见。'
                : '所选团队的成员可以查看导入的记忆。'}
            </small>
          )}
          {e.desktop && (
            <label className="agent-field">
              来源
              <select
                aria-label="来源"
                value={e.mode}
                onChange={(event) => {
                  e.setMode(event.target.value === 'text' ? 'text' : 'local');
                  e.setError('');
                }}
              >
                <option value="local">本机所有智能体</option>
                <option value="text">选择文件或粘贴文本</option>
              </select>
            </label>
          )}
          {e.mode === 'local' ? (
            <>
              <div className="memory-import-kinds">
                {allKinds.map((kind) => (
                  <label key={kind}>
                    <input
                      type="checkbox"
                      checked={e.selected.includes(kind)}
                      onChange={(event) => {
                        e.setSelected(
                          event.target.checked
                            ? [...e.selected, kind]
                            : e.selected.filter((k) => k !== kind),
                        );
                        e.setError('');
                      }}
                    />
                    {kinds[kind]}
                  </label>
                ))}
              </div>
              <small role="status">{sources}</small>
            </>
          ) : (
            <>
              <label className="agent-field">
                选择记忆文件
                <input
                  aria-label="选择记忆文件"
                  type="file"
                  accept=".txt,.md,.json,.jsonl"
                  onChange={(event) => {
                    const file = event.currentTarget.files?.[0];
                    event.currentTarget.value = '';
                    if (file) void e.readFile(file);
                  }}
                />
              </label>
              <label className="agent-field">
                确认导入内容
                <textarea
                  rows={4}
                  maxLength={32000}
                  value={e.content}
                  disabled={e.reading}
                  placeholder="粘贴记忆，或检查上面选中的文件内容"
                  onChange={(event) => {
                    e.setContent(event.target.value);
                    e.setError('');
                  }}
                />
              </label>
            </>
          )}
          {e.error && (
            <p className="field-error" role="alert">
              {e.error}
            </p>
          )}
        </>
      )}
    </fieldset>
  );
}

export async function importAgentMemory(
  client: ApiClient,
  agentId: string,
  data: AgentMemoryImport,
) {
  const { mode, ...body } = data;
  await client.post(
    '/api/agent-memory/library/' + (mode === 'local' ? 'local-import' : 'entries'),
    { ...body, agentId },
    { headers: agentTeamHeaders(data.teamId) },
  );
}
