/**
 * TAN-11196：Tab 2 · 测试报告卡片（命令、通过率、耗时、失败项置顶与日志筛选）。
 */

import { useMemo, useState } from 'react';
import {
  formatDurationMs,
  formatReviewTime,
  type TestFailure,
  type TestReportSummary,
} from './types.ts';

export interface TestReportTabProps {
  report: TestReportSummary | null;
  source?: 'patrol' | 'run';
  loading?: boolean;
  onFixFailure?: (failure: TestFailure) => Promise<{ ok: boolean; label: string; href?: string }>;
}

const ERROR_LINE_RE = /fail|error|assert|✖|not ok|exception|traceback|expected|actual|\bat\s+/i;

function statusBadge(status: TestReportSummary['status']): { tone: 'done' | 'blocked' | 'wait'; label: string } {
  if (status === 'passed') return { tone: 'done', label: '全部通过' };
  if (status === 'failed') return { tone: 'blocked', label: '部分失败' };
  return { tone: 'wait', label: '状态未知' };
}

export function TestReportTab({
  report,
  source = 'patrol',
  loading = false,
  onFixFailure,
}: TestReportTabProps): JSX.Element {
  const [onlyErrors, setOnlyErrors] = useState(false);
  const [copied, setCopied] = useState(false);
  const [sendingIndex, setSendingIndex] = useState<number | null>(null);
  const [sentResults, setSentResults] = useState<Record<number, { ok: boolean; label: string; href?: string }>>({});

  const filteredOutput = useMemo(() => {
    const raw = report?.outputExcerpt ?? '';
    if (!raw || !onlyErrors) return raw;
    const matched = raw
      .split(/\r?\n/)
      .filter((line) => ERROR_LINE_RE.test(line));
    return matched.length > 0 ? matched.join('\n') : '（当前日志摘录中未匹配到错误行）';
  }, [report?.outputExcerpt, onlyErrors]);

  if (loading) {
    return (
      <div className="ir-state-box" role="status" data-testid="test-report-loading">
        <div className="ir-skeleton-line" />
        <div className="ir-skeleton-line is-mid" />
        <span className="ir-muted">正在加载测试报告…</span>
      </div>
    );
  }

  if (!report) {
    return (
      <div className="ir-state-box" data-testid="test-report-empty">
        <span className="ir-muted">暂无测试报告记录，待智能体自测或合并门禁验证后展示。</span>
      </div>
    );
  }

  const badge = statusBadge(report.status);
  const triggerLabel = source === 'patrol' ? '合并门禁 / 轮巡验证' : '智能体自测';
  const countSummary = [
    report.passed !== null ? `通过 ${report.passed}` : null,
    report.failed !== null ? `失败 ${report.failed}` : null,
    report.skipped !== null ? `跳过 ${report.skipped}` : null,
  ]
    .filter(Boolean)
    .join(' · ');

  const handleCopyLog = async (): Promise<void> => {
    if (!report.outputExcerpt) return;
    try {
      await navigator.clipboard?.writeText(report.outputExcerpt);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
    }
  };

  const handleFix = async (failure: TestFailure, index: number): Promise<void> => {
    if (!onFixFailure) return;
    setSendingIndex(index);
    try {
      const result = await onFixFailure(failure);
      setSentResults((prev) => ({ ...prev, [index]: result }));
    } catch (cause) {
      setSentResults((prev) => ({
        ...prev,
        [index]: {
          ok: false,
          label: cause instanceof Error ? cause.message : '发送失败',
        },
      }));
    } finally {
      setSendingIndex(null);
    }
  };

  return (
    <div className="ir-panel-stack" data-testid="test-report-tab">
      {/* 顶部概览条 */}
      <div className="ir-report-summary">
        <div className="ir-row">
          <span className="ir-pill" data-tone={badge.tone} data-testid="test-report-status">
            {badge.label}
            {report.total !== null ? ` · ${report.passed ?? 0} / ${report.total}` : ''}
          </span>
          {report.command && <code className="ir-branch-pill mono">{report.command}</code>}
          {countSummary && <span className="mono ir-muted">{countSummary}</span>}
        </div>
        <div className="ir-row ir-subtle mono">
          <span>耗时 {formatDurationMs(report.durationMs)}</span>
          <span>·</span>
          <span>{triggerLabel}</span>
          {report.finishedAt && (
            <>
              <span>·</span>
              <span>{formatReviewTime(report.finishedAt)}</span>
            </>
          )}
        </div>
      </div>

      {/* 失败用例优先区 */}
      {report.failures.length > 0 && (
        <section className="ir-failures-box" aria-label="失败用例列表" data-testid="test-report-failures">
          <div className="ir-failures-box__head">
            <strong>失败用例（{report.failures.length}）</strong>
            <span className="ir-subtle">已置顶高亮，可直接发回执行智能体修复</span>
          </div>
          <ul className="ir-failures-list">
            {report.failures.map((failure, index) => {
              const receipt = sentResults[index];
              return (
                <li key={`${failure.test}-${index}`} className="ir-failure-card">
                  <div className="ir-failure-card__top">
                    <div>
                      <div className="ir-failure-card__name">{failure.test}</div>
                      <div className="ir-failure-card__msg mono">{failure.message}</div>
                    </div>
                    {onFixFailure && (
                      <div className="ir-row">
                        {receipt ? (
                          <span className="ir-pill" data-tone={receipt.ok ? 'active' : 'blocked'}>
                            {receipt.label}
                          </span>
                        ) : (
                          <button
                            type="button"
                            className="ir-btn ir-btn-sm ir-btn-blue"
                            data-testid={`test-fix-failure-${index}`}
                            disabled={sendingIndex === index}
                            onClick={() => void handleFix(failure, index)}
                          >
                            {sendingIndex === index ? '派发中…' : '发回智能体修复此失败'}
                          </button>
                        )}
                        {receipt?.href && (
                          <a className="ir-link-btn" href={receipt.href}>
                            查看会话 ↗
                          </a>
                        )}
                      </div>
                    )}
                  </div>
                  {failure.stack && (
                    <details className="ir-failure-stack">
                      <summary>展开错误堆栈</summary>
                      <pre className="mono">{failure.stack}</pre>
                    </details>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {/* 完整输出日志区 */}
      <section className="ir-log-box" aria-label="测试输出日志">
        <div className="ir-log-box__head">
          <strong>执行输出日志</strong>
          <div className="ir-row">
            <label className="ir-check-inline">
              <input
                type="checkbox"
                checked={onlyErrors}
                data-testid="test-log-errors-only"
                onChange={(event) => setOnlyErrors(event.target.checked)}
              />
              <span>只看错误行</span>
            </label>
            {report.outputExcerpt && (
              <button
                type="button"
                className="ir-btn ir-btn-sm"
                data-testid="test-log-copy"
                onClick={() => void handleCopyLog()}
              >
                {copied ? '已复制' : '复制日志'}
              </button>
            )}
          </div>
        </div>
        {report.outputExcerpt ? (
          <pre className="ir-terminal-box mono" data-testid="test-log-output">
            {filteredOutput}
          </pre>
        ) : (
          <div className="ir-state-box">
            <span className="ir-muted">本次测试未附带原始文本日志摘录。</span>
          </div>
        )}
      </section>
    </div>
  );
}
