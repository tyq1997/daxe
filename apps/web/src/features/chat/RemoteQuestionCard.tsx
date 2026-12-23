import { useRef, useState } from 'react';

export type RemoteQuestion = {
  id: string; turnId: string; createdAt: string; submitted: boolean;
  items: Array<{ header?: string; question: string; detail?: string; multiSelect: boolean; allowCustom: boolean;
    optional?: boolean; constraints?: { type: string; minimum?: number; maximum?: number; minItems?: number; maxItems?: number; minLength?: number; maxLength?: number };
    options: Array<{ label: string; description?: string }> }>;
};
type Answer = { selected: number[]; custom?: string };
export type RemoteAnswer = { id: string; turnId: string; answers: Answer[] };

export function RemoteQuestionCard({ question, submit, title }: {
  question: RemoteQuestion; submit: (input: RemoteAnswer) => Promise<void>; title?: string;
}) {
  const [answers, setAnswers] = useState<Answer[]>(() => question.items.map(() => ({ selected: [] })));
  const [error, setError] = useState('');
  const [sending, setSending] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const lock = useRef(false);
  const done = submitted || question.submitted;
  const disabled = done || sending;
  const direct = question.items.length === 1 && !question.items[0]!.multiSelect;
  const complete = answers.every((a, i) => question.items[i]?.optional || a.selected.length || a.custom?.trim());
  const textEntry = answers.some(a => a.custom?.trim());
  async function send(values: Answer[]) {
    if (disabled || lock.current) return;
    lock.current = true;
    setSending(true);
    setError('');
    try {
      await submit({ turnId: question.turnId, id: question.id, answers: values });
      setSubmitted(true);
    } catch (err) {
      lock.current = false;
      setError(err instanceof Error ? err.message : '提交失败，请重试');
    } finally { setSending(false); }
  }
  return <section className="daxe-question" aria-label="待你回答">
    <div className="daxe-question__head">
      <strong role="status">{done ? '已提交，等待原会话接收' : sending ? '正在提交…' : '待你回答'}</strong>
      {title && <b>{title}</b>}
    </div>
    {question.items.map((item, i) => {
      const answer = answers[i]!;
      const rule = item.constraints;
      const hint = rule && [
        rule.type === 'integer' ? '整数' : rule.type === 'number' ? '数字' : '',
        rule.minimum != null && '最小值 ' + rule.minimum, rule.maximum != null && '最大值 ' + rule.maximum,
        rule.minItems != null && '至少选 ' + rule.minItems + ' 项', rule.maxItems != null && '至多选 ' + rule.maxItems + ' 项',
        rule.minLength != null && '至少 ' + rule.minLength + ' 字', rule.maxLength != null && '至多 ' + rule.maxLength + ' 字',
      ].filter(Boolean).join(' · ');
      return <fieldset key={i} disabled={disabled}>
        <legend>{item.header && <small>{item.header} · </small>}{item.question}{item.optional && '（可跳过）'}</legend>
        {hint && <small>{hint}</small>}
        {item.detail && <p>{item.detail}</p>}
        {!!item.options.length && <small>{direct ? '点击选项即回答' : item.multiSelect ? '可多选' : '请选择一项'}</small>}
        {item.options.map((option, j) => {
          const picked = answer.selected.includes(j);
          return <button type="button" className="daxe-question__choice" aria-pressed={picked} disabled={disabled} key={j}
            onClick={() => {
              const selected = !item.multiSelect ? [j] : picked ? answer.selected.filter(n => n !== j) : [...answer.selected, j];
              const next = answers.map((a, k) => k === i ? { ...(item.multiSelect ? a : {}), selected } : a);
              setAnswers(next);
              if (direct) void send(next);
            }}>
            <span aria-hidden="true">{picked ? '✓' : j + 1}</span>
            <span>{option.label}{option.description && <small>{option.description}</small>}</span>
          </button>;
        })}
        {item.allowCustom && <textarea rows={2} maxLength={8000} aria-label={item.question + ' 补充回答'}
          placeholder={item.options.length ? '或输入其他回答' : '请输入回答'} value={answer.custom ?? ''}
          onChange={event => setAnswers(answers.map((a, k) => k === i
            ? { selected: item.multiSelect ? a.selected : [], custom: event.target.value } : a))} />}
      </fieldset>;
    })}
    {(!direct || textEntry || question.items[0]?.optional || !question.items[0]?.options.length) && !done &&
      <button type="button" className="lw-primary" disabled={!complete || disabled} onClick={() => void send(answers)}>{answers.every(a => !a.selected.length && !a.custom?.trim()) && complete ? '跳过' : '提交回答'}</button>}
    {error && <p role="alert" className="lw-error">{error}</p>}
  </section>;
}
