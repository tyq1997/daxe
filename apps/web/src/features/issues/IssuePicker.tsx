/** TAN-11008：按编号或标题搜索事项的复用选择器。 */
import { useEffect, useMemo, useState } from 'react';
import type { ApiClient } from '../../lib/api.ts';
import { API_PAGE_LIMIT, mapApiIssue, type IssueApiPage } from './data.ts';
import { filterIssueOptions, issueToOption, type IssueOption } from './issue-picker-model.ts';

export type { IssueOption } from './issue-picker-model.ts';
export { filterIssueOptions } from './issue-picker-model.ts';

export interface IssuePickerProps {
  client: ApiClient;
  teamId?: string;
  excludeIds?: readonly string[];
  selectedId?: string | null;
  onSelect: (issue: IssueOption) => void;
  placeholder?: string;
  testIdPrefix?: string;
  /** 归档项仍展示（置灰）以便追溯；设为 false 可完全隐藏。 */
  includeArchived?: boolean;
}

export function IssuePicker({
  client,
  teamId,
  excludeIds = [],
  selectedId = null,
  onSelect,
  placeholder = '搜索编号或标题',
  testIdPrefix = 'issue-picker',
  includeArchived = true,
}: IssuePickerProps): JSX.Element {
  const [query, setQuery] = useState('');
  const [options, setOptions] = useState<IssueOption[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError('');
    const timer = setTimeout(() => {
      const term = query.trim();
      void client
        .get<IssueApiPage>('/api/issues', {
          query: {
            limit: API_PAGE_LIMIT,
            includeArchived: true,
            ...(teamId ? { teamId } : {}),
            ...(term ? { search: term } : {}),
          },
        })
        .then((data) => {
          if (cancelled) return;
          setOptions((data.items ?? []).map((row) => issueToOption(mapApiIssue(row))));
        })
        .catch((reason: unknown) => {
          if (cancelled) return;
          setError(reason instanceof Error ? reason.message : '搜索事项失败');
        })
        .finally(() => {
          if (!cancelled) setLoading(false);
        });
    }, 220);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [client, query, teamId]);

  const visible = useMemo(
    () => filterIssueOptions(options, query, excludeIds, includeArchived).slice(0, 20),
    [options, query, excludeIds, includeArchived],
  );

  return (
    <div className="issue-picker" data-testid={testIdPrefix}>
      <input
        type="search"
        className="issue-picker__search"
        placeholder={placeholder}
        aria-label={placeholder}
        value={query}
        onChange={(event) => setQuery(event.target.value)}
      />
      {loading && <p className="issue-picker__hint">搜索中…</p>}
      {error && (
        <p className="issue-picker__error" role="alert" data-testid={`${testIdPrefix}-error`}>
          {error}
        </p>
      )}
      {!loading && !error && visible.length === 0 && (
        <p className="issue-picker__hint">没有匹配的事项</p>
      )}
      <ul className="issue-picker__list">
        {visible.map((option) => {
          const archived = Boolean(option.archivedAt);
          return (
            <li key={option.id}>
              <button
                type="button"
                className={`issue-picker__option${option.id === selectedId ? ' is-selected' : ''}`}
                data-testid={`${testIdPrefix}-option-${option.identifier}`}
                disabled={archived}
                aria-disabled={archived}
                onClick={() => onSelect(option)}
              >
                <span className="mono issue-picker__id">{option.identifier}</span>
                <span className="issue-picker__title">{option.title}</span>
                {archived && <span className="issue-picker__archived">已归档</span>}
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
