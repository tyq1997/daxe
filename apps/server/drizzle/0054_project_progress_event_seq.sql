-- TAN-11092 返修：给进度事件补充稳定的提交序号。
-- 同一毫秒可对同一事项连续写入；随机 UUID 的字典序不能代表提交顺序。
-- seq 由写入方在同一事务内按 MAX(seq)+1 分配，回放时按 occurred_at, seq 排序。
ALTER TABLE project_progress_events ADD COLUMN seq INTEGER;
UPDATE project_progress_events SET seq = rowid WHERE seq IS NULL;

CREATE INDEX IF NOT EXISTS idx_ppe_replay_order
  ON project_progress_events (occurred_at, seq, id);
