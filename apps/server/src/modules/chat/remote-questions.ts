import { z } from 'zod';
import type { DbHandle } from '../../db/client.ts';
import { appError } from '../../http/errors.ts';

const label = z.string().trim().min(1).max(500);
const item = z.object({
  question: z.string().trim().min(1).max(4000),
  header: label.optional(), detail: z.string().max(12000).optional(),
  multiSelect: z.boolean(), allowCustom: z.boolean(), optional: z.boolean().optional(),
  constraints: z.object({
    type: z.enum(['string', 'number', 'integer', 'boolean', 'array']),
    minimum: z.number().optional(), maximum: z.number().optional(),
    minLength: z.number().int().nonnegative().optional(), maxLength: z.number().int().nonnegative().optional(),
    minItems: z.number().int().nonnegative().optional(), maxItems: z.number().int().nonnegative().optional(),
  }).strict().optional(),
  options: z.array(z.object({ label, description: z.string().max(1500).optional() }).strict()).max(40),
}).strict();
export const QuestionRequest = z.object({ id: z.string().uuid(), items: z.array(item).min(1).max(12) }).strict();
export const QuestionAnswer = z.object({
  turnId: z.string().min(1).max(160), id: z.string().uuid(),
  answers: z.array(z.object({ selected: z.array(z.number().int().nonnegative()).max(40),
    custom: z.string().trim().max(8000).optional() }).strict()).min(1).max(12),
}).strict();
type Question = z.infer<typeof QuestionRequest>;
type Row = { id: string; items: string; answer: string | null; createdAt: string; turnId: string };
export type RemoteQuestion = Question & { turnId: string; createdAt: string; submitted: boolean };

type QuestionTask = { phase: string; session?: { agentId: string; id: string };
  activity?: { runner: { agentId: string }; sessionId?: string }; resolutionSession?: { agentId: string; id: string } };

export function questionSession(task: QuestionTask) {
  if (task.phase === 'blocked') return task.resolutionSession;
  if (task.phase === 'reviewing' || task.phase === 'working' || task.phase === 'approved') {
    if (task.activity?.sessionId) return { id: task.activity.sessionId, agentId: task.activity.runner.agentId };
    if (task.phase === 'working') return task.session;
  }
  return undefined;
}

export function patrolQuestion(db: DbHandle, task: QuestionTask) {
  const session = questionSession(task);
  return session && currentRemoteQuestion(db, session.agentId, session.id, true);
}

export function questionBlocker(question: RemoteQuestion) {
  return { reason: '待你回答', code: 'awaiting-answer', mode: 'manual', at: question.createdAt,
    suggestion: question.submitted ? '已提交，等待原会话接收。' : '选择答案后将直接返回原会话。' };
}

export function ensureQuestionTable(db: DbHandle) {
  db.sqlite.exec(`CREATE TABLE IF NOT EXISTS remote_chat_questions (
    outbox_id TEXT NOT NULL, question_id TEXT NOT NULL, items TEXT NOT NULL,
    answer TEXT, created_at TEXT NOT NULL, closed INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(outbox_id,question_id))`);
}

// The authenticated worker can only receive its own in-flight answer. Closed
// IDs are tombstones so that a delayed poll cannot reopen an answered card.
export function exchangeQuestion(db: DbHandle, agent: string, turn: string,
  request: Question | undefined, closed: string | undefined) {
  return db.sqlite.transaction(() => {
    const live = db.sqlite.prepare("SELECT 1 FROM remote_chat_outbox WHERE agent_id=? AND id=? AND status='running' AND cancel_requested=0")
      .get(agent, turn);
    if (!live) return { ok: false };
    if (closed) {
      const answered = db.sqlite.prepare('SELECT 1 FROM remote_chat_questions WHERE outbox_id=? AND question_id=? AND closed=0 AND answer IS NOT NULL')
        .get(turn, closed);
      db.sqlite.prepare("UPDATE remote_chat_questions SET closed=1,answer=NULL,items='[]' WHERE outbox_id=? AND question_id=?")
        .run(turn, closed);
      return { ok: true, received: !!answered };
    }
    if (!request) return { ok: false };
    const items = JSON.stringify(request.items);
    db.sqlite.prepare(`INSERT OR IGNORE INTO remote_chat_questions(outbox_id,question_id,items,created_at)
      VALUES(?,?,?,?)`).run(turn, request.id, items, new Date().toISOString());
    const row = db.sqlite.prepare('SELECT answer FROM remote_chat_questions WHERE outbox_id=? AND question_id=? AND items=? AND closed=0')
      .get(turn, request.id, items) as { answer: string | null } | undefined;
    return row ? { ok: true, questionId: request.id, ...(row.answer ? { answers: JSON.parse(row.answer) } : {}) } : { ok: false };
  })();
}

export function currentRemoteQuestion(db: DbHandle, agent: string, session: string, patrolOnly = false): RemoteQuestion | undefined {
  if (!db.sqlite.prepare("SELECT 1 FROM sqlite_master WHERE name='remote_chat_questions'").get()) return;
  const row = db.sqlite.prepare(`SELECT o.id AS turnId,q.question_id AS id,q.items,q.answer,q.created_at AS createdAt
    FROM remote_chat_outbox o JOIN remote_chat_questions q ON q.outbox_id=o.id
    WHERE o.agent_id=? AND o.session_id=? AND o.status='running' AND o.cancel_requested=0 AND q.closed=0
    AND ${patrolOnly ? '' : 'NOT'} EXISTS(SELECT 1 FROM remote_chat_outbox_options p WHERE p.outbox_id=o.id AND p.non_interactive=1)
    ORDER BY q.rowid LIMIT 1`).get(agent, session) as Row | undefined;
  if (row) return { id: row.id, turnId: row.turnId, items: JSON.parse(row.items), submitted: !!row.answer, createdAt: row.createdAt };
}

export function submitRemoteAnswer(db: DbHandle, agent: string, session: string, input: unknown, patrolOnly = false) {
  const parsed = QuestionAnswer.safeParse(input);
  if (!parsed.success) throw appError('VALIDATION_ERROR', '答案格式有误');
  const { turnId, id, answers } = parsed.data;
  return db.sqlite.transaction(() => {
    const question = currentRemoteQuestion(db, agent, session, patrolOnly);
    if (!question || question.turnId !== turnId || question.id !== id || question.submitted)
      throw appError('CONFLICT', '问题已回答或已失效，请刷新');
    if (question.items.length !== answers.length || answers.some(({ selected, custom }, i) => {
      const q = question.items[i]!;
      if (!selected.length && !custom) return !q.optional;
      const rule = q.constraints;
      if (rule?.type === 'array' && (selected.length < (rule.minItems ?? 0) || selected.length > (rule.maxItems ?? 40)))
        throw appError('VALIDATION_ERROR', '请按要求选择选项数量');
      if (custom && (rule?.type === 'number' || rule?.type === 'integer')) {
        const value = Number(custom);
        if (!Number.isFinite(value) || (rule.type === 'integer' && !Number.isSafeInteger(value)) ||
            value < (rule.minimum ?? -Infinity) || value > (rule.maximum ?? Infinity))
          throw appError('VALIDATION_ERROR', '请输入有效范围内的' + (rule.type === 'integer' ? '整数' : '数字'));
      }
      if (custom && rule?.type === 'string' && ([...custom].length < (rule.minLength ?? 0) || [...custom].length > (rule.maxLength ?? 8000)))
        throw appError('VALIDATION_ERROR', '请按要求填写回答长度');
      return new Set(selected).size !== selected.length || selected.some(index => index >= q.options.length) ||
        (!!custom && !q.allowCustom) ||
        (!q.multiSelect && selected.length + Number(!!custom) > 1);
    })) throw appError('VALIDATION_ERROR', '请按问题选项填写完整答案');
    const saved = db.sqlite.prepare(`UPDATE remote_chat_questions SET answer=? WHERE outbox_id=? AND question_id=?
      AND closed=0 AND answer IS NULL`).run(JSON.stringify(answers), turnId, id);
    if (!saved.changes) throw appError('CONFLICT', '该问题已被其他窗口回答');
    return { submitted: true };
  }).immediate();
}
