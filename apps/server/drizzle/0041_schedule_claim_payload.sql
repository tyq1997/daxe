-- TAN-11027 返修：领取回执还要记录实际发给 Worker 的载荷指纹。
-- 该值与领取时的版本/内容指纹一起在领取事务结束时固化，之后不再可变。
ALTER TABLE schedule_dispatches ADD COLUMN claimed_payload_hash TEXT;
