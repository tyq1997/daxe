-- TAN-11027 返修：Worker 领取时必须记录本次收到的事项版本/内容指纹。
-- 调度器确认只接受与领取时同一版本的 run；确认后发生修改的版本保留重投资格。
ALTER TABLE schedule_dispatches ADD COLUMN claimed_version INTEGER;
ALTER TABLE schedule_dispatches ADD COLUMN claimed_hash TEXT;
