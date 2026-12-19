-- TAN-11163 回滚：删除轮巡并发租约表及设备租约资源采样列。
DROP INDEX IF EXISTS patrol_capacity_expiry;
DROP TABLE IF EXISTS patrol_capacity_leases;
ALTER TABLE device_leases DROP COLUMN resource_sample;
