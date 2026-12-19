import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useAgentRegistryRevision } from '../../hooks/use-agent-registry-revision.ts';
import { ApiError } from '../../lib/api.ts';
import { createSessionApiClient } from '../auth/session.ts';
import { createLabelApi, createLabelGroupApi } from '../labels/api.ts';
import { LabelPicker } from '../labels/label-components.tsx';
import type { LabelGroupRecord, LabelRecord } from '../labels/types.ts';
import { readCurrentTeam } from '../teams/team-context.ts';
import { cachedWorkflowStates, workflowStates } from '../workflow-states/api.ts';
import { boardColumns, LEGACY_STATES, workflowStateName } from '../workflow-states/model.ts';
import { AssigneePicker } from './AssigneePicker.tsx';
import { initials, issueAssignees } from './assignee-model.ts';
import { mapApiIssue, type IssueApiRow } from './data.ts';
import { createIssueApi, type IssuePropertyPatch } from './issues-api.ts';
import { PriorityBadge, PriorityMenu } from './priority.tsx';
import type { IssueRow } from './types.ts';

type Field = 'state' | 'priority' | 'assignee' | 'labels';
const titles: Record<Field, string> = {
  state: '设置状态', priority: '设置优先级', assignee: '设置负责人', labels: '编辑标签',
};
const fields: Field[] = ['state', 'labels', 'priority', 'assignee'];
export type IssueQuickControls = Readonly<Record<Field, JSX.Element>>;

interface EditorOptions {
  labels?: LabelRecord[];
  groups?: LabelGroupRecord[];
  selectedLabelIds?: string[];
  assignees?: Awaited<ReturnType<typeof issueAssignees>>;
  states?: ReturnType<typeof boardColumns>;
}

interface Props {
  issue: IssueRow;
  labels?: readonly Pick<LabelRecord, 'id' | 'name' | 'color'>[];
  assigneeName?: string;
  onSaved(issue: IssueRow, labelUpdates?: LabelRecord[]): void;
  layout?: 'board' | 'list';
  columnState?: { label: string; color: string };
  compose?(controls: IssueQuickControls): JSX.Element;
}

export function IssueQuickActions({ issue, labels = [], assigneeName, onSaved, layout = 'board', columnState, compose }: Props): JSX.Element {
  const [editor, setEditor] = useState<{ field: Field; trigger: HTMLButtonElement } | null>(null);
  const [options, setOptions] = useState<EditorOptions | null>(null);
  const [position, setPosition] = useState({ top: 0, left: 0, above: false });
  const [problem, setProblem] = useState('');
  const [retry, setRetry] = useState(0);
  const [saving, setSaving] = useState(false);
  const menu = useRef<HTMLDivElement>(null);
  const writeInProgress = useRef(false);
  const teamId = issue.teamId ?? readCurrentTeam(globalThis.localStorage) ?? undefined;
  const client = useMemo(() => createSessionApiClient(teamId, { onError: () => {} }), [teamId]);
  const field = editor?.field;
  const registryRevision = useAgentRegistryRevision(field === 'assignee');

  useEffect(() => {
    if (!field) return;
    let active = true;
    const load = async (): Promise<EditorOptions> => {
      if (field === 'state') return { states: boardColumns(teamId ? await workflowStates(teamId) : null) };
      if (field === 'assignee') return { assignees: await issueAssignees(client, teamId) };
      if (field === 'labels') {
        const labelsApi = createLabelApi({ client });
        const [effective, attached, groups] = await Promise.all([
          labelsApi.list({ scope: 'effective' }),
          labelsApi.issueLabels(issue.id),
          createLabelGroupApi({ client }).list({ scope: 'effective' }),
        ]);
        const byId = new Map(attached.map((label) => [label.id, label]));
        for (const label of effective) byId.set(label.id, label);
        return { labels: [...byId.values()], groups, selectedLabelIds: attached.map((label) => label.id) };
      }
      return {};
    };
    void load().then((value) => {
      if (active) { setOptions(value); setProblem(''); }
    }).catch((error: unknown) => {
      if (active) setProblem(error instanceof Error ? error.message : '加载选项失败');
    });
    return () => { active = false; };
  }, [client, field, issue.id, registryRevision, retry, teamId]);

  useEffect(() => {
    if (!editor) return;
    const { trigger } = editor;
    const place = () => {
      const rect = trigger.getBoundingClientRect();
      const above = window.innerHeight - rect.bottom < 330 && rect.top > window.innerHeight - rect.bottom;
      const width = Math.min(290, window.innerWidth - 16);
      setPosition({
        left: Math.max(8, Math.min(rect.left, window.innerWidth - width - 8)),
        top: above ? rect.top - 6 : rect.bottom + 6,
        above,
      });
    };
    const outside = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!writeInProgress.current && !trigger.contains(target) && !menu.current?.contains(target)) setEditor(null);
    };
    place();
    document.addEventListener('pointerdown', outside);
    window.addEventListener('resize', place);
    window.addEventListener('scroll', place, true);
    return () => {
      document.removeEventListener('pointerdown', outside);
      window.removeEventListener('resize', place);
      window.removeEventListener('scroll', place, true);
    };
  }, [editor]);

  useEffect(() => {
    if (!editor) return;
    const target = menu.current?.querySelector<HTMLElement>('input, [aria-checked="true"], [aria-pressed="true"], button');
    (target ?? menu.current)?.focus({ preventScroll: true });
  }, [editor, options]);

  const close = (): void => {
    if (writeInProgress.current) return;
    setEditor(null);
    editor?.trigger.focus({ preventScroll: true });
  };

  const save = async (patch: IssuePropertyPatch, name?: string): Promise<void> => {
    if (writeInProgress.current) return;
    writeInProgress.current = true;
    setSaving(true);
    setProblem('');
    const path = `/api/issues/${encodeURIComponent(issue.id)}`;
    try {
      const version = issue.version ?? (await client.get<IssueApiRow>(path)).version;
      if (version === undefined) throw new Error('事项版本暂不可用，请刷新');
      const result = await createIssueApi({ client }).setProperties(issue.id, version, patch);
      const next = { ...issue, ...mapApiIssue({ ...issue, ...result,
        createdAt: result.createdAt ?? issue.createdAt, updatedAt: result.updatedAt ?? issue.updatedAt }) };
      if (next.assignee && name) next.assignee.name = name;
      onSaved(next, patch.labelIds ? options?.labels : undefined);
      setEditor(null);
      editor?.trigger.focus({ preventScroll: true });
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        try {
          const current = await client.get<IssueApiRow>(path);
          onSaved({ ...issue, ...mapApiIssue(current) });
          if (field === 'labels') setOptions((old) => old ? { ...old, selectedLabelIds: current.labelIds ?? [] } : old);
          setProblem('事项已被更新。已刷新，请重新选择后保存。');
        } catch {
          setProblem('事项已被更新，暂时无法读取最新版本，请刷新后重试。');
        }
      } else {
        setProblem(error instanceof Error ? error.message : '保存失败，请重试');
      }
    } finally {
      writeInProgress.current = false;
      setSaving(false);
    }
  };

  const issueLabels = labels.filter((label) => issue.labelIds?.includes(label.id));
  const name = assigneeName || issue.assignee?.name;
  const labelCount = issue.labelIds?.length ?? 0;
  const menuState = options?.states?.find(({ state }) => state === issue.state);
  const teamState = teamId ? cachedWorkflowStates(teamId).find(({ key }) => key === issue.state) : undefined;
  const fallback = LEGACY_STATES.find(({ key }) => key === issue.state);
  const stateColor = menuState?.color || teamState?.color || columnState?.color || fallback?.color;
  const stateName = menuState?.label ?? workflowStateName(issue.state, teamState?.name ?? columnState?.label);
  const display: Record<Field, React.ReactNode> = {
    state: <span className="issue-card__state" style={{ backgroundColor: stateColor }} aria-hidden="true" />,
    priority: <PriorityBadge priority={issue.priority} />,
    assignee: <span className={`lw-avatar${name ? '' : ' lw-avatar--empty'}`}>{name ? initials(name) : '·'}</span>,
    labels: issueLabels[0]
      ? <span className="lw-label" style={{ borderColor: issueLabels[0].color, color: issueLabels[0].color }}>{issueLabels[0].name}{labelCount > 1 ? ` +${labelCount - 1}` : ''}</span>
      : <span className="issue-quick-label-count">{labelCount ? `标签 ${labelCount}` : '+ 标签'}</span>,
  };
  const hint: Record<Field, string> = {
    state: stateName, priority: '', assignee: name ?? '未指派',
    labels: issueLabels.map((label) => label.name).join('、'),
  };

  const control = (key: Field): JSX.Element => (
    <button type="button" key={key} className={`issue-quick__button issue-quick__button--${key}`}
      aria-label={titles[key]} title={[titles[key], hint[key]].filter(Boolean).join(' · ')}
      aria-haspopup="dialog" aria-expanded={field === key} disabled={saving}
      onPointerDown={(event) => event.stopPropagation()}
      onTouchStart={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation();
        if (field === key) { close(); return; }
        setProblem('');
        setOptions(null);
        setEditor({ field: key, trigger: event.currentTarget });
      }}>
      {display[key]}
    </button>
  );

  return (
    <>
      {compose ? compose({
        state: control('state'), labels: control('labels'),
        priority: control('priority'), assignee: control('assignee'),
      }) : <div className={`issue-quick issue-quick--${layout}`} data-issue-quick>{fields.map(control)}</div>}
      {editor && createPortal(
        <div ref={menu} tabIndex={-1} role="dialog" aria-label={titles[editor.field]}
          className={`issue-quick-menu${position.above ? ' issue-quick-menu--above' : ''}`}
          style={{ top: position.top, left: position.left }}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => event.stopPropagation()}
          onKeyDown={(event) => {
            if (event.key === 'Escape') { event.preventDefault(); close(); }
            event.stopPropagation();
          }}>
          <header><strong>{titles[editor.field]}</strong><button type="button" onClick={close} aria-label="关闭快捷编辑" disabled={saving}>×</button></header>
          {problem && <p className="lw-error" role="alert">{problem}</p>}
          {!options && (problem
            ? <button type="button" className="btn" onClick={() => { setProblem(''); setRetry((n) => n + 1); }}>重试</button>
            : <p className="muted" role="status">正在加载…</p>)}
          {saving && <p className="muted" role="status">正在保存…</p>}
          {options && <fieldset disabled={saving} className="issue-quick-menu__body">
            {field === 'priority' && <PriorityMenu compact={false} value={issue.priority}
              onSelect={(priority) => priority === issue.priority ? close() : void save({ priority })} />}
            {options.states?.map(({ state, label, color }) => (
              <button type="button" className="issue-quick-menu__option" key={state}
                aria-pressed={state === issue.state} onClick={() => state === issue.state ? close() : void save({ state })}>
                <span className="label-popover__dot" style={{ background: color }} aria-hidden="true" />{label}
              </button>
            ))}
            {options.assignees && <AssigneePicker {...options.assignees} value={issue.assignee ?? null}
              onChange={(next) => {
                const choices = next?.type === 'agent' ? options.assignees?.agents : options.assignees?.people;
                void save({ assigneeType: next?.type ?? null, assigneeId: next?.id ?? null },
                  choices?.find((item) => item.id === next?.id)?.name);
              }} />}
            {options.labels && <LabelPicker key={issue.version} labels={options.labels}
              {...(options.groups ? { groups: options.groups } : {})}
              selectedIds={options.selectedLabelIds ?? issue.labelIds ?? []} saving={saving} onSave={(labelIds) => void save({ labelIds })} />}
          </fieldset>}
        </div>,
        document.body,
      )}
    </>
  );
}
