import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { closeDatabase, openDatabase, resolveDbPath } from './client.ts';
import { migrateDatabase } from './migrate.ts';
import { backupDatabase } from '../scripts/backup.ts';
import { countSeed, seedDatabase } from '../scripts/seed.ts';
import { AppError } from '../http/errors.ts';
import { McpAuthService } from '../modules/mcp-auth/service.ts';

const REQUIRED_TABLES = [
  'activities',
  'agents',
  'agent_worker_keys',
  'automation_patrol_baseline_issues',
  'automation_patrol_commands',
  'automation_patrol_leases',
  'automation_patrol_merge_diagnoses',
  'automation_patrol_reports',
  'automation_patrol_report_logs',
  'chat_messages',
  'chat_cloud_events',
  'chat_cloud_messages',
  'chat_cloud_bridge_claims',
  'chat_cloud_native_threads',
  'chat_cloud_receipts',
  'chat_cloud_thread_devices',
  'chat_cloud_threads',
  'chat_cloud_turns',
  'chats',
  'usage_budgets',
  'usage_budget_approvals',
  'usage_budget_audit',
  'usage_prices',
  'usage_records',
  'comments',
  'cycles',
  'issue_labels',
  'issue_relations',
  'issue_counters',
  'keys',
  'legacy_migration_ledger',
  'memory_derivations',
  'memory_derivation_embeddings',
  'memory_derivation_fts',
  'memory_derivation_meta',
  'memory_derivation_sources',
  'memory_deriver_state',
  'memory_embeddings',
  'memory_entries',
  'memory_fts',
  'provider_settings',
  'issues',
  'kb_chunks',
  'kb_collections',
  'kb_documents',
  'kb_index_jobs',
  'kb_sources',
  'labels',
  'milestones',
  'priorities',
  'project_agents',
  'project_dependencies',
  'project_members',
  'projects',
  'project_labels',
  'project_label_links',
  'sync_id_map',
  'notification_read_cursors',
  'notification_receipts',
  'providers',
  'run_events',
  'mcp_audit_log',
  'mcp_credentials',
  'mcp_connections',
  'mcp_worker_credentials',
  'mcp_call_audit',
  'bug_feedback',
  'idempotency_keys',
  'runs',
  'studio_projects',
  'studio_sessions',
  'studio_templates',
  'studio_template_versions',
  'studio_template_registries',
  'studio_design_presets',
  'teams',
  'views',
  'view_favorites',
  'workflow_states',
];

function tempDb(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), 'daex-db-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'daex.db');
}

test('空库迁移成功、重复执行幂等、WAL 与全部表存在', (t) => {
  const path = tempDb(t);
  const handle = openDatabase(path);
  try {
    const first = migrateDatabase(handle);
    assert.deepEqual(first, [
      '0001_init.sql',
      '0002_keys.sql',
      '0003_issue_counters.sql',
      '0003_kb.sql',
      '0004_views.sql',
      '0005_provider_settings.sql',
      '0006_agent_registry.sql',
      '0007_agent_detect_args.sql',
      '0008_milestones.sql',
      '0009_usage.sql',
      '0010_run_results.sql',
      '0012_mcp_control.sql',
      '0013_policy_approvals.sql',
      '0014_runs_active_awaiting.sql',
      '0015_dispatch.sql',
      '0016_auth.sql',
      '0017_sync.sql',
      '0018_devices.sql',
      '0018_teams_roles.sql',
      '0019_agent_team.sql',
      '0019_audit_log.sql',
      '0020_kb_acl.sql',
      '0021_issue_sort_order.sql',
      '0021_projects_team.sql',
      '0022_chat_sessions.sql',
      '0022_comments_inbox.sql',
      '0023_admin_users.sql',
      '0024_project_priority.sql',
      '0025_project_health.sql',
      '0026_project_updates.sql',
      '0027_local_user.sql',
      '0028_email_verification.sql',
      '0029_agent_worker_keys.sql',
      '0030_agent_seed_retire.sql',
      '0030_project_teams.sql',
      '0031_mcp_auth.sql',
      '0031_shared_views.sql',
      '0031_workflow_state_config.sql',
      '0032_issue_state_open.sql',
      '0033_agent_platforms.sql',
      '0033_cycles.sql',
      '0033_project_dependencies.sql',
      '0033_project_labels.sql',
      '0033_project_members.sql',
      '0033_triage.sql',
      '0034_mcp_connections.sql',
      '0034_project_update_health.sql',
      '0034_team_resources.sql',
      '0035_project_update_recipients.sql',
      '0035_schedule_sync.sql',
      '0036_mcp_worker_credentials.sql',
      '0037_schedule_worker_dispatches.sql',
      '0038_mcp_worker_credential_expiry.sql',
      '0038_schedule_delivery_confirmations.sql',
      '0039_mcp_worker_credential_expiry_iso.sql',
      '0039_schedule_confirmation_versions.sql',
      '0040_label_groups.sql',
      '0040_schedule_claim_versions.sql',
      '0041_schedule_claim_payload.sql',
      '0042_agent_adapter_config.sql',
      '0042_agent_memory_connections.sql',
      '0042_dispatch_assignment_source.sql',
      '0042_dispatch_plans.sql',
      '0042_initiatives.sql',
      '0042_issue_templates.sql',
      '0042_project_checklist_resources.sql',
      '0042_team_hierarchy.sql',
      '0043_platform_config.sql',
      '0044_registration_codes.sql',
      '0045_model_connections.sql',
      '0046_agent_connections.sql',
      '0047_memory_scope_policy.sql',
      '0048_agent_worker_registrations.sql',
      '0049_schedule_proposals.sql',
      '0050_dispatch_issue_sessions.sql',
      '0051_legacy_history_migration.sql',
      '0052_model_connection_devices.sql',
      '0052_openclaw_gateway.sql',
      '0053_project_progress_events.sql',
      '0053_project_update_links.sql',
      '0054_project_progress_event_seq.sql',
      '0055_usage_gateway_contract.sql',
      '0056_usage_team_budget.sql',
      '0057_agent_connection_model_catalog.sql',
      '0058_model_catalog_profile_time.sql',
      '0059_model_catalog_profile_order.sql',
      '0060_mcp_worker_audit_team.sql',
      '0061_agent_unlimited_concurrency.sql',
      '0062_native_agent_chat.sql',
      '0063_agent_team_memberships.sql',
      '0064_account_workspace.sql',
      '0065_local_memory_imports.sql',
      '0066_automation_patrol.sql',
      '0067_workbuddy_session_models.sql',
      '0068_forum.sql',
      '0069_forum_audit_actor.sql',
      '0070_workbuddy_patrol_sessions.sql',
      '0071_conversation_memory.sql',
      '0072_native_chat_preferences.sql',
      '0073_inbox_admin_messages.sql',
      '0074_admin_messages.sql',
      '0074_dispatch_model.sql',
      '0075_memory_relay.sql',
      '0076_dispatch_model_selection.sql',
      '0077_patrol_merge_diagnosis.sql',
      '0077_patrol_wake.sql',
      '0078_and6_persistence.sql',
      '0079_device_lease_capabilities.sql',
      '0080_and7_sync_scope.sql',
      '0081_patrol_capacity.sql',
      '0082_and15_cloud_chat.sql',
      '0083_and8_sync_id_map.sql',
      '0084_patrol_multi.sql',
      '0085_and13_notifications.sql',
      '0086_patrol_control.sql',
      '0087_patrol_report.sql',
      '0088_and17_cloud_bridge.sql',
      '0089_patrol_archive.sql',
      '0090_device_agent_local_sync.sql',
      '0091_patrol_id_scope.sql',
      '0092_desktop_auto_sync.sql',
      '0093_smart_preview_jobs.sql',
      '0094_usage_efficiency_budget.sql',
      '0095_native_reply_health.sql',
      '0096_device_mcp_evidence.sql',
      '0097_bug_feedback.sql',
      '0098_memory_backend.sql',
      '0099_memory_vector_deriver.sql',
      '0100_memory_engine_config.sql',
      '0101_account_relay.sql',
      '0102_builtin_memory.sql',
      '0103_studio_runtime.sql',
      '0104_studio_annotations.sql',
      '0105_studio_templates.sql',
    ]);

    const second = migrateDatabase(handle);
    assert.deepEqual(second, []);

    const mode = handle.sqlite.pragma('journal_mode', { simple: true });
    assert.equal(mode, 'wal');
    assert.equal(handle.sqlite.pragma('foreign_keys', { simple: true }), 1);

    const tables = handle.sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all()
      .map((row) => (row as { name: string }).name);
    for (const table of REQUIRED_TABLES) assert.ok(tables.includes(table), `缺少表 ${table}`);
    for (const table of [
      'schedule_configs', 'schedule_runs', 'schedule_snapshots', 'schedule_dispatches', 'schedule_delivery_confirmations',
    ]) {
      assert.ok(tables.includes(table), `TAN-11027 缺少表 ${table}`);
    }
    assert.ok(tables.includes('schedule_proposals'), 'TAN-11077 缺少表 schedule_proposals');
    const proposalColumns = (
      handle.sqlite.prepare('PRAGMA table_info(schedule_proposals)').all() as Array<{ name: string }>
    ).map((column) => column.name);
    for (const column of [
      'config_id', 'snapshot_key', 'plan_id', 'state', 'reason', 'blocked', 'analysis', 'preview', 'decision_at',
    ]) {
      assert.ok(proposalColumns.includes(column), `schedule_proposals.${column} 未迁移`);
    }
    assert.ok(tables.includes('agent_memory_connections'), 'TAN-11026 缺少表 agent_memory_connections');
    // TAN-11076：作用域、同意、保留策略与反馈回执列必须真正落库。
    assert.ok(tables.includes('agent_memory_feedback'), 'TAN-11076 缺少表 agent_memory_feedback');
    const memoryColumns = (
      handle.sqlite.prepare('PRAGMA table_info(agent_memory_connections)').all() as Array<{ name: string }>
    ).map((column) => column.name);
    for (const column of [
      'user_id', 'project_id', 'connection_id', 'consent', 'consent_at',
      'write_policy', 'retention_days', 'deactivated_at', 'deleted_at',
    ]) {
      assert.ok(memoryColumns.includes(column), `agent_memory_connections.${column} 未迁移`);
    }
    const feedbackColumns = (
      handle.sqlite.prepare('PRAGMA table_info(agent_memory_feedback)').all() as Array<{ name: string }>
    ).map((column) => column.name);
    for (const column of ['agent_id', 'team_id', 'kind', 'receipt', 'detail', 'created_at']) {
      assert.ok(feedbackColumns.includes(column), `agent_memory_feedback.${column} 未迁移`);
    }
    // TAN-11056：会话连接记录与事件历史是新表，旧库升级不应触碰既有 agents/runs。
    for (const table of ['agent_connections', 'agent_connection_events']) {
      assert.ok(tables.includes(table), `TAN-11056 缺少表 ${table}`);
    }
    const connectionColumns = (
      handle.sqlite.prepare('PRAGMA table_info(agent_connections)').all() as Array<{ name: string }>
    ).map((column) => column.name);
    for (const column of [
      'agent_id', 'platform_id', 'device_id', 'account_ref', 'cwd', 'session_key',
      'upstream_session_id', 'last_run_id', 'last_job_id', 'model_state', 'mcp_state', 'memory_state',
    ]) {
      assert.ok(connectionColumns.includes(column), `agent_connections.${column} 未迁移`);
    }
    // TAN-11074：设备级 Worker 注册与事件历史。
    for (const table of ['agent_worker_registrations', 'agent_worker_registration_events']) {
      assert.ok(tables.includes(table), `TAN-11074 缺少表 ${table}`);
    }
    const workerRegColumns = (
      handle.sqlite.prepare('PRAGMA table_info(agent_worker_registrations)').all() as Array<{ name: string }>
    ).map((column) => column.name);
    for (const column of [
      'agent_id', 'device_id', 'team_id', 'account_ref', 'platform_id',
      'allowed_dirs_json', 'capabilities_json', 'status', 'presence', 'revoked_at',
    ]) {
      assert.ok(workerRegColumns.includes(column), `agent_worker_registrations.${column} 未迁移`);
    }
    // TAN-11078：issue-run-session 绑定与结果。
    assert.ok(tables.includes('dispatch_issue_sessions'), 'TAN-11078 缺少表 dispatch_issue_sessions');
    const sessionColumns = (
      handle.sqlite.prepare('PRAGMA table_info(dispatch_issue_sessions)').all() as Array<{ name: string }>
    ).map((column) => column.name);
    for (const column of [
      'issue_id', 'run_id', 'agent_id', 'team_id', 'connection_id', 'session_key', 'device_id',
      'registration_id', 'account_ref', 'platform_id', 'priority', 'selection', 'status',
      'claim_version', 'claim_hash', 'outcome', 'result', 'lease_until', 'recovered_from', 'finished_at',
    ]) {
      assert.ok(sessionColumns.includes(column), `dispatch_issue_sessions.${column} 未迁移`);
    }
    // TAN-11028：调度计划与建单去重台账。
    for (const table of ['dispatch_plans', 'dispatch_create_ledger']) {
      assert.ok(tables.includes(table), `TAN-11028 缺少表 ${table}`);
    }
    const planColumns = (handle.sqlite.prepare('PRAGMA table_info(dispatch_plans)').all() as Array<{ name: string }>)
      .map((column) => column.name);
    for (const column of ['team_id', 'plan_key', 'preview', 'analysis', 'results']) {
      assert.ok(planColumns.includes(column), `dispatch_plans.${column} 未迁移`);
    }
    const runColumns = (handle.sqlite.prepare('PRAGMA table_info(schedule_runs)').all() as Array<{ name: string }>)
      .map((column) => column.name);
    assert.ok(runColumns.includes('dedupe_key'), 'schedule_runs.dedupe_key 未迁移');
    assert.ok(runColumns.includes('delivered'), 'schedule_runs.delivered 未迁移');
    const dispatchColumns = (handle.sqlite.prepare('PRAGMA table_info(schedule_dispatches)').all() as Array<{ name: string }>)
      .map((column) => column.name);
    assert.ok(dispatchColumns.includes('claimed_version'), 'schedule_dispatches.claimed_version 未迁移');
    assert.ok(dispatchColumns.includes('claimed_hash'), 'schedule_dispatches.claimed_hash 未迁移');
    assert.ok(dispatchColumns.includes('claimed_payload_hash'), 'schedule_dispatches.claimed_payload_hash 未迁移');

    // TAN-11029：失败重派需要区分自动指派与人工指派。
    const jobColumns = (handle.sqlite.prepare('PRAGMA table_info(dispatch_jobs)').all() as Array<{ name: string }>)
      .map((column) => column.name);
    assert.ok(jobColumns.includes('assignment_source'), 'dispatch_jobs.assignment_source 未迁移');

    // TAN-11024：平台迁移必须真正落列，且旧行有安全默认值。
    const columns = handle.sqlite.prepare('PRAGMA table_info(agents)').all() as Array<{ name: string }>;
    const names = columns.map((column) => column.name);
    assert.ok(names.includes('platform_id'), 'agents.platform_id 未迁移');
    assert.ok(names.includes('connection_state'), 'agents.connection_state 未迁移');
    assert.ok(names.includes('capabilities_snapshot'), 'agents.capabilities_snapshot 未迁移');
    handle.sqlite.prepare(
      `INSERT INTO agents (id, name, adapter_type, created_at, updated_at, version)
       VALUES ('legacy-agent', '旧实例', 'codex', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 1)`,
    ).run();
    const legacy = handle.sqlite.prepare(
      'SELECT platform_id, connection_state, capabilities_snapshot FROM agents WHERE id = ?',
    ).get('legacy-agent') as { platform_id: string | null; connection_state: string; capabilities_snapshot: string };
    assert.equal(legacy.platform_id, null, '旧行不猜平台，由 adapter_type 推导');
    assert.equal(legacy.connection_state, 'unknown');
    assert.equal(legacy.capabilities_snapshot, '{}');

    const workerCredentialColumns = (
      handle.sqlite.prepare('PRAGMA table_info(mcp_worker_credentials)').all() as Array<{ name: string }>
    ).map((column) => column.name);
    for (const column of ['connection_id', 'agent_id', 'token_hash', 'scopes_json', 'revoked_at']) {
      assert.ok(workerCredentialColumns.includes(column), `mcp_worker_credentials 缺少字段 ${column}`);
    }
  } finally {
    closeDatabase(handle);
  }
});

test('0032 放开状态 CHECK：旧库升级保留事项/关联/FTS，且可写入自定义状态', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-db-upgrade-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const partialDir = join(dir, 'partial');
  mkdirSync(partialDir);
  const fullDir = resolve(import.meta.dirname, '../../drizzle');
  for (const file of readdirSync(fullDir)) {
    if (file.endsWith('.sql') && file <= '0031_workflow_state_config.sql') {
      copyFileSync(join(fullDir, file), join(partialDir, file));
    }
  }

  const path = join(dir, 'db.sqlite');
  const before = openDatabase(path);
  migrateDatabase(before, partialDir);
  before.sqlite.prepare("INSERT INTO teams (id, name, key) VALUES ('t1', 'A', 'ALP')").run();
  before.sqlite.prepare("INSERT INTO labels (id, name, team_id) VALUES ('l1', 'bug', 't1')").run();
  before.sqlite
    .prepare(`INSERT INTO issues (id, identifier, title, state, creator_type, creator_id, team_id, description)
      VALUES ('i1', 'ALP-1', 'hello', 'todo', 'user', 'u1', 't1', 'desc')`)
    .run();
  before.sqlite.prepare("INSERT INTO issue_labels (issue_id, label_id) VALUES ('i1', 'l1')").run();
  before.sqlite
    .prepare("INSERT INTO comments (id, issue_id, author_type, author_id, body) VALUES ('c1', 'i1', 'user', 'u1', 'hi')")
    .run();
  before.sqlite
    .prepare("INSERT INTO activities (id, kind, actor_type, actor_id, issue_id) VALUES ('a1', 'issue.created', 'user', 'u1', 'i1')")
    .run();
  closeDatabase(before);

  const handle = openDatabase(path);
  try {
    const migrationName = '0032_issue_state_open.sql';
    const failingDir = join(dir, 'failing-rebuild');
    mkdirSync(failingDir);
    const rebuild = readFileSync(join(fullDir, migrationName), 'utf8');
    writeFileSync(join(failingDir, migrationName), rebuild + '\nSELECT * FROM missing_table_for_rollback;');
    assert.throws(() => migrateDatabase(handle, failingDir), /missing_table_for_rollback/);
    assert.equal(handle.sqlite.pragma('foreign_keys', { simple: true }), 1);
    assert.equal(handle.sqlite.pragma('legacy_alter_table', { simple: true }), 0);
    const oldDdl = handle.sqlite.prepare("SELECT sql FROM sqlite_master WHERE name = 'issues'").get() as { sql: string };
    assert.match(oldDdl.sql, /CHECK \(state IN/);
    assert.equal(handle.sqlite.prepare('SELECT 1 FROM schema_migrations WHERE name = ?').get(migrationName), undefined);
    // 旧库补齐 0032 后继续执行后续迁移，含 0033 项目标签与归档字段。
    assert.deepEqual(migrateDatabase(handle, fullDir), [
      '0032_issue_state_open.sql',
      '0033_agent_platforms.sql',
      '0033_cycles.sql',
      '0033_project_dependencies.sql',
      '0033_project_labels.sql',
      '0033_project_members.sql',
      '0033_triage.sql',
      '0034_mcp_connections.sql',
      '0034_project_update_health.sql',
      '0034_team_resources.sql',
      '0035_project_update_recipients.sql',
      '0035_schedule_sync.sql',
      '0036_mcp_worker_credentials.sql',
      '0037_schedule_worker_dispatches.sql',
      '0038_mcp_worker_credential_expiry.sql',
      '0038_schedule_delivery_confirmations.sql',
      '0039_mcp_worker_credential_expiry_iso.sql',
      '0039_schedule_confirmation_versions.sql',
      '0040_label_groups.sql',
      '0040_schedule_claim_versions.sql',
      '0041_schedule_claim_payload.sql',
      '0042_agent_adapter_config.sql',
      '0042_agent_memory_connections.sql',
      '0042_dispatch_assignment_source.sql',
      '0042_dispatch_plans.sql',
      '0042_initiatives.sql',
      '0042_issue_templates.sql',
      '0042_project_checklist_resources.sql',
      '0042_team_hierarchy.sql',
      '0043_platform_config.sql',
      '0044_registration_codes.sql',
      '0045_model_connections.sql',
      '0046_agent_connections.sql',
      '0047_memory_scope_policy.sql',
      '0048_agent_worker_registrations.sql',
      '0049_schedule_proposals.sql',
      '0050_dispatch_issue_sessions.sql',
      '0051_legacy_history_migration.sql',
      '0052_model_connection_devices.sql',
      '0052_openclaw_gateway.sql',
      '0053_project_progress_events.sql',
      '0053_project_update_links.sql',
      '0054_project_progress_event_seq.sql',
      '0055_usage_gateway_contract.sql',
      '0056_usage_team_budget.sql',
      '0057_agent_connection_model_catalog.sql',
      '0058_model_catalog_profile_time.sql',
      '0059_model_catalog_profile_order.sql',
      '0060_mcp_worker_audit_team.sql',
      '0061_agent_unlimited_concurrency.sql',
      '0062_native_agent_chat.sql',
      '0063_agent_team_memberships.sql',
      '0064_account_workspace.sql',
      '0065_local_memory_imports.sql',
      '0066_automation_patrol.sql',
      '0067_workbuddy_session_models.sql',
      '0068_forum.sql',
      '0069_forum_audit_actor.sql',
      '0070_workbuddy_patrol_sessions.sql',
      '0071_conversation_memory.sql',
      '0072_native_chat_preferences.sql',
      '0073_inbox_admin_messages.sql',
      '0074_admin_messages.sql',
      '0074_dispatch_model.sql',
      '0075_memory_relay.sql',
      '0076_dispatch_model_selection.sql',
      '0077_patrol_merge_diagnosis.sql',
      '0077_patrol_wake.sql',
      '0078_and6_persistence.sql',
      '0079_device_lease_capabilities.sql',
      '0080_and7_sync_scope.sql',
      '0081_patrol_capacity.sql',
      '0082_and15_cloud_chat.sql',
      '0083_and8_sync_id_map.sql',
      '0084_patrol_multi.sql',
      '0085_and13_notifications.sql',
      '0086_patrol_control.sql',
      '0087_patrol_report.sql',
      '0088_and17_cloud_bridge.sql',
      '0089_patrol_archive.sql',
      '0090_device_agent_local_sync.sql',
      '0091_patrol_id_scope.sql',
      '0092_desktop_auto_sync.sql',
      '0093_smart_preview_jobs.sql',
      '0094_usage_efficiency_budget.sql',
      '0095_native_reply_health.sql',
      '0096_device_mcp_evidence.sql',
      '0097_bug_feedback.sql',
      '0098_memory_backend.sql',
      '0099_memory_vector_deriver.sql',
      '0100_memory_engine_config.sql',
      '0101_account_relay.sql',
      '0102_builtin_memory.sql',
      '0103_studio_runtime.sql',
      '0104_studio_annotations.sql',
      '0105_studio_templates.sql',
    ]);
    assert.deepEqual(migrateDatabase(handle, fullDir), []);
    const platformColumns = (handle.sqlite.prepare('PRAGMA table_info(agents)').all() as Array<{ name: string }>)
      .map((column) => column.name);
    assert.ok(platformColumns.includes('platform_id'), '旧库补迁移后应有 platform_id');
    assert.ok(platformColumns.includes('connection_state'), '旧库补迁移后应有 connection_state');
    assert.equal(handle.sqlite.pragma('foreign_keys', { simple: true }), 1);
    assert.deepEqual(handle.sqlite.pragma('foreign_key_check'), []);
    assert.equal((handle.sqlite.prepare('SELECT state FROM issues WHERE id = ?').get('i1') as { state: string }).state, 'todo');
    assert.equal((handle.sqlite.prepare('SELECT COUNT(*) AS n FROM issue_labels').get() as { n: number }).n, 1);
    assert.equal((handle.sqlite.prepare('SELECT COUNT(*) AS n FROM comments').get() as { n: number }).n, 1);
    assert.equal((handle.sqlite.prepare('SELECT COUNT(*) AS n FROM activities').get() as { n: number }).n, 1);
    const ddl = (handle.sqlite.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'issues'").get() as { sql: string }).sql;
    assert.ok(!/CHECK \(state IN/.test(ddl), 'issues.state 不应再有六值 CHECK');
    handle.sqlite
      .prepare(`INSERT INTO issues (id, identifier, title, state, creator_type, creator_id, team_id)
        VALUES ('i2', 'ALP-2', 'custom', 'triage', 'user', 'u1', 't1')`)
      .run();
    const triggers = handle.sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name LIKE 'issues_fts%'")
      .all() as Array<{ name: string }>;
    assert.deepEqual(triggers.map((row) => row.name).sort(), [
      'issues_fts_delete',
      'issues_fts_insert',
      'issues_fts_update',
    ]);
    assert.equal(
      (handle.sqlite.prepare("SELECT rowid FROM issue_fts WHERE issue_fts MATCH 'hello'").all() as unknown[]).length,
      1,
    );
  } finally {
    closeDatabase(handle);
  }
});

test('0038/0039 旧库升级：桥接凭据到期格式归一，到期前/到期时/到期后按时间戳判断', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'daex-mcp-expiry-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = join(dir, 'daex.db');
  const partialDir = join(dir, 'partial');
  mkdirSync(partialDir);
  const fullDir = resolve(import.meta.dirname, '../../drizzle');
  for (const file of readdirSync(fullDir)) {
    if (file.endsWith('.sql') && file <= '0036_mcp_worker_credentials.sql') {
      copyFileSync(join(fullDir, file), join(partialDir, file));
    }
  }

  const before = openDatabase(dbPath);
  migrateDatabase(before, partialDir);
  const createdAt = '2026-12-02T00:00:00.000Z';
  before.sqlite.prepare(
    'INSERT INTO teams (id, name, key, created_at, updated_at, version) VALUES (?, ?, ?, ?, ?, 1)',
  ).run('team-e', '到期团队', 'EXP', createdAt, createdAt);
  before.sqlite.prepare(
    `INSERT INTO agents (id, name, adapter_type, team_id, command, created_at, updated_at, version)
     VALUES (?, ?, 'external', ?, NULL, ?, ?, 1)`,
  ).run('agent-e', '到期 Agent', 'team-e', createdAt, createdAt);
  before.sqlite.prepare(
    `INSERT INTO mcp_connections
       (id, user_id, platform_id, name, mode, credential_id, agent_id, scopes, binding, team_ids, created_at)
     VALUES (?, ?, ?, ?, 'bridge', ?, ?, ?, 'remote', ?, ?)`,
  ).run('conn-e', 'user-e', 'doubao', '旧桥接', 'cred-e', 'agent-e', '["write"]', '["team-e"]', createdAt);
  const token = `daxe_agent_${'x'.repeat(43)}`;
  before.sqlite.prepare(
    `INSERT INTO mcp_worker_credentials
       (id, connection_id, agent_id, token_hash, scopes_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run('cred-e', 'conn-e', 'agent-e', createHash('sha256').update(token).digest('hex'), '["write"]', createdAt);
  closeDatabase(before);

  const handle = openDatabase(dbPath);
  try {
    assert.deepEqual(migrateDatabase(handle, fullDir), [
      '0037_schedule_worker_dispatches.sql',
      '0038_mcp_worker_credential_expiry.sql',
      '0038_schedule_delivery_confirmations.sql',
      '0039_mcp_worker_credential_expiry_iso.sql',
      '0039_schedule_confirmation_versions.sql',
      '0040_label_groups.sql',
      '0040_schedule_claim_versions.sql',
      '0041_schedule_claim_payload.sql',
      '0042_agent_adapter_config.sql',
      '0042_agent_memory_connections.sql',
      '0042_dispatch_assignment_source.sql',
      '0042_dispatch_plans.sql',
      '0042_initiatives.sql',
      '0042_issue_templates.sql',
      '0042_project_checklist_resources.sql',
      '0042_team_hierarchy.sql',
      '0043_platform_config.sql',
      '0044_registration_codes.sql',
      '0045_model_connections.sql',
      '0046_agent_connections.sql',
      '0047_memory_scope_policy.sql',
      '0048_agent_worker_registrations.sql',
      '0049_schedule_proposals.sql',
      '0050_dispatch_issue_sessions.sql',
      '0051_legacy_history_migration.sql',
      '0052_model_connection_devices.sql',
      '0052_openclaw_gateway.sql',
      '0053_project_progress_events.sql',
      '0053_project_update_links.sql',
      '0054_project_progress_event_seq.sql',
      '0055_usage_gateway_contract.sql',
      '0056_usage_team_budget.sql',
      '0057_agent_connection_model_catalog.sql',
      '0058_model_catalog_profile_time.sql',
      '0059_model_catalog_profile_order.sql',
      '0060_mcp_worker_audit_team.sql',
      '0061_agent_unlimited_concurrency.sql',
      '0062_native_agent_chat.sql',
      '0063_agent_team_memberships.sql',
      '0064_account_workspace.sql',
      '0065_local_memory_imports.sql',
      '0066_automation_patrol.sql',
      '0067_workbuddy_session_models.sql',
      '0068_forum.sql',
      '0069_forum_audit_actor.sql',
      '0070_workbuddy_patrol_sessions.sql',
      '0071_conversation_memory.sql',
      '0072_native_chat_preferences.sql',
      '0073_inbox_admin_messages.sql',
      '0074_admin_messages.sql',
      '0074_dispatch_model.sql',
      '0075_memory_relay.sql',
      '0076_dispatch_model_selection.sql',
      '0077_patrol_merge_diagnosis.sql',
      '0077_patrol_wake.sql',
      '0078_and6_persistence.sql',
      '0079_device_lease_capabilities.sql',
      '0080_and7_sync_scope.sql',
      '0081_patrol_capacity.sql',
      '0082_and15_cloud_chat.sql',
      '0083_and8_sync_id_map.sql',
      '0084_patrol_multi.sql',
      '0085_and13_notifications.sql',
      '0086_patrol_control.sql',
      '0087_patrol_report.sql',
      '0088_and17_cloud_bridge.sql',
      '0089_patrol_archive.sql',
      '0090_device_agent_local_sync.sql',
      '0091_patrol_id_scope.sql',
      '0092_desktop_auto_sync.sql',
      '0093_smart_preview_jobs.sql',
      '0094_usage_efficiency_budget.sql',
      '0095_native_reply_health.sql',
      '0096_device_mcp_evidence.sql',
      '0097_bug_feedback.sql',
      '0098_memory_backend.sql',
      '0099_memory_vector_deriver.sql',
      '0100_memory_engine_config.sql',
      '0101_account_relay.sql',
      '0102_builtin_memory.sql',
      '0103_studio_runtime.sql',
      '0104_studio_annotations.sql',
      '0105_studio_templates.sql',
    ]);
    const row = handle.sqlite.prepare(
      'SELECT expires_at AS expiresAt FROM mcp_worker_credentials WHERE id = ?',
    ).get('cred-e') as { expiresAt: string };
    assert.equal(row.expiresAt, '2026-12-03T00:00:00.000Z', '旧库空格时间必须归一为 ISO 8601');
    assert.ok(!row.expiresAt.includes(' '), '到期时间不能再使用带空格格式');

    let clock = Date.parse(createdAt);
    const auth = new McpAuthService(handle, {
      verifyUser: () => ({ userId: 'user-e', displayName: '用户' }),
      listTeams: () => [{ id: 'team-e', role: 'owner' }],
      now: () => new Date(clock),
    });
    const bearer = `Bearer ${token}`;
    clock = Date.parse(row.expiresAt) - 1000;
    assert.equal(auth.resolve(bearer).id, 'agent-e', '到期前仍可使用');
    clock = Date.parse(row.expiresAt);
    assert.throws(() => auth.resolve(bearer), (error: unknown) => error instanceof AppError && error.code === 'UNAUTHORIZED',
      '到期时刻即失效');
    clock = Date.parse(row.expiresAt) + 1000;
    assert.throws(() => auth.resolve(bearer), (error: unknown) => error instanceof AppError && error.code === 'UNAUTHORIZED',
      '到期后继续失效');
  } finally {
    closeDatabase(handle);
  }
});

test('种子数据 8 issue / 6 状态 / 4 优先级，删除 project 后 issue 保留且 projectId 置空', (t) => {
  const handle = openDatabase(tempDb(t));
  try {
    migrateDatabase(handle);
    seedDatabase(handle);
    const counts = countSeed(handle);
    assert.equal(counts.issues, 8);
    assert.equal(counts.states, 6);
    assert.equal(counts.priorities, 4);

    const project = handle.sqlite
      .prepare('SELECT default_agent_id, auto_assign_new_issues FROM projects WHERE id = ?')
      .get('project-m0') as { default_agent_id: string; auto_assign_new_issues: number };
    // TAN-10996：全新库只有显式 seed 创建的 Demo Agent，无系统预置实例。
    assert.equal(project.default_agent_id, 'agent-demo');
    assert.equal(project.auto_assign_new_issues, 1);

    handle.sqlite.prepare('DELETE FROM projects WHERE id = ?').run('project-m0');
    const issue = handle.sqlite
      .prepare('SELECT project_id FROM issues WHERE id = ?')
      .get('issue-1') as { project_id: string | null } | undefined;
    assert.ok(issue, '删除 project 后 issue 不应丢失');
    assert.equal(issue.project_id, null);
  } finally {
    closeDatabase(handle);
  }
});

test('备份生成快照并清理过期文件', async (t) => {
  const path = tempDb(t);
  const handle = openDatabase(path);
  try {
    migrateDatabase(handle);
    seedDatabase(handle);
    const backupDir = join(path, '..', 'backups');
    const snapshot = await backupDatabase(handle, backupDir, 7);
    assert.ok(existsSync(snapshot), '快照文件应存在');
    assert.ok(snapshot.endsWith('.db'));
  } finally {
    closeDatabase(handle);
  }
});

test('开发/生产数据库路径规则', () => {
  assert.ok(resolveDbPath({}).endsWith(join('.data', 'daex.db')));
  assert.ok(resolveDbPath({ NODE_ENV: 'production' }).includes('.daex'));
  assert.equal(resolveDbPath({ DAEX_DB_PATH: 'C:/tmp/custom.db' }).endsWith('custom.db'), true);
});

test('SQLite 初始化性能 PRAGMA：WAL / NORMAL / busy_timeout / MEMORY 临时表 / 16MB 缓存', (t) => {
  const handle = openDatabase(tempDb(t));
  try {
    assert.equal(String(handle.sqlite.pragma('journal_mode', { simple: true })).toLowerCase(), 'wal');
    // TAN-11229：新库必须在建表前写入 auto_vacuum=INCREMENTAL，闲时才能按需 incremental_vacuum。
    assert.equal(handle.sqlite.pragma('auto_vacuum', { simple: true }), 2, 'auto_vacuum=INCREMENTAL');
    assert.equal(handle.sqlite.pragma('synchronous', { simple: true }), 1, 'synchronous=NORMAL');
    assert.equal(handle.sqlite.pragma('busy_timeout', { simple: true }), 5000);
    assert.equal(handle.sqlite.pragma('temp_store', { simple: true }), 2, 'temp_store=MEMORY');
    assert.equal(handle.sqlite.pragma('cache_size', { simple: true }), -16000, 'cache_size=16MB');
    assert.equal(handle.sqlite.pragma('foreign_keys', { simple: true }), 1, '外键约束保持开启');
  } finally {
    closeDatabase(handle);
  }
});

test('0102 保留 SQLite 记忆、模型设置与关闭的记忆授权，移除废弃配置', t => {
  const path = tempDb(t);
  const old = path + '-schema';
  mkdirSync(old);
  const dir = resolve(import.meta.dirname, '../../drizzle');
  for (const file of readdirSync(dir)) {
    if (file.endsWith('.sql') && file < '0102') copyFileSync(join(dir, file), join(old, file));
  }
  const handle = openDatabase(path);
  try {
    migrateDatabase(handle, old);
    const db = handle.sqlite;
    db.exec(`
      INSERT INTO memory_engine_config (id, backend, embedding_model, deriver_enabled, updated_at)
        VALUES (1, 'builtin', 'existing', 0, datetime('now'));
      INSERT INTO agents (id, name, adapter_type, adapter_config)
        VALUES ('memory-test', 'test', 'coze', '{"enable":{"honcho":false,"mcp":true}}');
      INSERT INTO memory_entries (id, team_id, scope_type, scope_id, session_key, author, content, created_at, updated_at)
        VALUES ('old', 'team', 'team', 't', 'k', 'a', 'preserved', datetime('now'), datetime('now'));
      INSERT INTO keys (id, provider, label, ciphertext, iv, tag, masked, last4)
        VALUES ('retired', 'memory-engine', 'honcho', 'test', 'test', 'test', 'test', 'test');
    `);
    migrateDatabase(handle);
    assert.deepEqual(db.prepare('SELECT * FROM memory_entries').pluck().all(), ['old']);
    assert.deepEqual(db.prepare('SELECT backend, embedding_model, deriver_enabled FROM memory_engine_config').get(),
      { backend: 'builtin', embedding_model: 'existing', deriver_enabled: 0 });
    assert.equal(db.prepare("SELECT id FROM keys WHERE id='retired'").get(), undefined);
    const config = db.prepare("SELECT adapter_config FROM agents WHERE id='memory-test'").pluck().get() as string;
    assert.deepEqual(JSON.parse(config).enable, { mcp: true, memory: false });
  } finally {
    closeDatabase(handle);
  }
});
