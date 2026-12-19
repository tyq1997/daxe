-- TAN-9839：智能体注册表扩展（adapter 配置、设备维度、探测状态）
-- 既有 agents 行保持不变；新列全部带默认值/NULL，迁移可重复执行。

alter table agents add column preset_key text;
alter table agents add column adapter_type text not null default 'custom';
alter table agents add column command text;
alter table agents add column args text not null default '[]';
alter table agents add column env text not null default '{}';
alter table agents add column cwd text;
alter table agents add column device_id text;
alter table agents add column scope text not null default 'local' check (scope in ('local', 'remote'));
alter table agents add column enabled integer not null default 1 check (enabled in (0, 1));
alter table agents add column installed_version text;
alter table agents add column available_models text not null default '[]';
alter table agents add column health text not null default 'unknown';
alter table agents add column health_detail text;
alter table agents add column last_heartbeat_at text;

create index if not exists idx_agents_health on agents (health);
create index if not exists idx_agents_adapter on agents (adapter_type);
create unique index if not exists agents_preset_key_unique on agents (preset_key) where preset_key is not null;