import { sql } from 'drizzle-orm';
import {
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  uniqueIndex,
  type AnySQLiteColumn,
} from 'drizzle-orm/sqlite-core';

const now = sql`(strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`;

const createdAt = () => text('created_at').notNull().default(now);
const updatedAt = () => text('updated_at').notNull().default(now);
const version = () => integer('version').notNull().default(1);

export const teams = sqliteTable('teams', {
  id: text('id').primaryKey(),
  name: text('name').notNull(),
  key: text('key').notNull(),
  createdBy: text('created_by').notNull().default('local-user'),
  icon: text('icon'),
  /** TAN-11022：团队时区（IANA）与默认周期长度（天）。 */
  timezone: text('timezone').notNull().default('Asia/Shanghai'),
  cycleLengthDays: integer('cycle_length_days').notNull().default(14),
  /** TAN-11021：团队 Triage 分诊开关，默认关闭。 */
  triageEnabled: integer('triage_enabled').notNull().default(0),
  /** TAN-11012：团队允许/归档的模板字段（JSON）。 */
  templateFieldPolicy: text('template_field_policy')
    .notNull()
    .default(
      sql`'{"allowedFields":["title","description","state","priority","assigneeType","assigneeId","labelIds","projectId","estimate","dueAt"],"archivedFields":[]}'`,
    ),
  /**
   * TAN-11005：父团队（自引用）。父团队删除时置空，子团队升为根团队。
   * 成环与越权由服务层校验（见 modules/teams/hierarchy.ts）。
   */
  parentTeamId: text('parent_team_id').references((): AnySQLiteColumn => teams.id, { onDelete: 'set null' }),
  /** TAN-11005：按领域继承开关，0=用本团队配置（默认），1=跟随父团队。 */
  inheritStates: integer('inherit_states').notNull().default(0),
  inheritCycles: integer('inherit_cycles').notNull().default(0),
  inheritLabels: integer('inherit_labels').notNull().default(0),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
  version: version(),
}, (table) => [uniqueIndex('teams_creator_key_unique').on(table.createdBy, table.key), index('idx_teams_key').on(table.key)]);

/** TAN-11022：团队周期。 */
export const cycles = sqliteTable(
  'cycles',
  {
    id: text('id').primaryKey(),
    teamId: text('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    number: integer('number').notNull(),
    startsAt: text('starts_at').notNull(),
    endsAt: text('ends_at').notNull(),
    timezone: text('timezone').notNull().default('Asia/Shanghai'),
    status: text('status').notNull().default('upcoming'),
    enabled: integer('enabled').notNull().default(1),
    carryoverRule: text('carryover_rule').notNull().default('rollover'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (table) => [
    uniqueIndex('cycles_team_number_unique').on(table.teamId, table.number),
    index('idx_cycles_team').on(table.teamId, table.status),
    index('idx_cycles_window').on(table.startsAt, table.endsAt),
  ],
);

export const agents = sqliteTable('agents', {
  id: text('id').primaryKey(),
  ownerUserId: text('owner_user_id').notNull().default('local-user'),
  name: text('name').notNull(),
  description: text('description'),
  status: text('status').notNull().default('offline'),
  capabilities: text('capabilities').notNull().default('[]'),
  scopeProjectIds: text('scope_project_ids').notNull().default('[]'),
  maxConcurrentRuns: integer('max_concurrent_runs').notNull().default(1),
  unlimitedConcurrency: integer('unlimited_concurrency', { mode: 'boolean' }).notNull().default(false),
  modelRef: text('model_ref'),
  /** 自动处理模式（唯一数据源，dispatcher 读取）：off/assigned/labeled/all。 */
  autoProcessMode: text('auto_process_mode').notNull().default('assigned'),
  /** labeled 模式下允许自动领取的标签（JSON 数组）。 */
  autoProcessLabels: text('auto_process_labels').notNull().default('[]'),
  /** TAN-9839：注册表字段（preset/adapter 配置、设备维度、探测状态）。 */
  presetKey: text('preset_key'),
  adapterType: text('adapter_type').notNull().default('custom'),
  command: text('command'),
  args: text('args').notNull().default('[]'),
  /** probe 专用参数（默认 --version）；绝不使用运行 args，避免误跑业务命令。 */
  detectArgs: text('detect_args').notNull().default('["--version"]'),
  env: text('env').notNull().default('{}'),
  cwd: text('cwd'),
  deviceId: text('device_id'),
  scope: text('scope').notNull().default('local'),
  enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
  installedVersion: text('installed_version'),
  availableModels: text('available_models').notNull().default('[]'),
  health: text('health').notNull().default('unknown'),
  healthDetail: text('health_detail'),
  lastHeartbeatAt: text('last_heartbeat_at'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
  version: version(),
  /** TAN-9891：归属团队；NULL = 个人 Agent。 */
  teamId: text('team_id'),
  /** TAN-11024：八平台选择器；旧行 NULL，由 adapter_type 推导。 */
  platformId: text('platform_id'),
  /** TAN-11024：unknown / unverified / connected / disconnected。 */
  connectionState: text('connection_state').notNull().default('unknown'),
  /** TAN-11024：最近一次能力探测快照（JSON）。 */
  capabilitiesSnapshot: text('capabilities_snapshot').notNull().default('{}'),
  /** TAN-11037：平台专属可选配置（JSON，非敏感偏好；不存密钥）。 */
  platformConfig: text('platform_config').notNull().default('{}'),
  /** TAN-11181：桌面库里的稳定智能体 ID；与 owner_user_id + device_id 组成同步幂等键。 */
  localAgentId: text('local_agent_id'),
  /** TAN-11181：external 等远程类型的真实桥接在线依据（桌面库 chatBridgeReady）。 */
  chatBridgeReady: integer('chat_bridge_ready', { mode: 'boolean' }).notNull().default(false),
  /**
   * TAN-11033：平台专属非敏感配置（JSON），首批用于扣子 Coze：
   * botId / apiBase / 执行方式 / 轮询间隔 / 能力开关。凭据不进这里。
   */
  adapterConfig: text('adapter_config').notNull().default('{}'),
  /**
   * TAN-10996：种子来源标记。'seed' = 系统预置实例（已从活跃注册表移除，
   * 仅保留历史运行/评论/审计）；NULL/'user' = 用户添加或授权连接的 Agent。
   */
  seedSource: text('seed_source'),
});

export const priorities = sqliteTable('priorities', {
  id: text('id').primaryKey(),
  key: text('key').notNull().unique(),
  name: text('name').notNull(),
  position: integer('position').notNull(),
  color: text('color').notNull().default('#6B6B72'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
});

export const workflowStates = sqliteTable(
  'workflow_states',
  {
    id: text('id').primaryKey(),
    teamId: text('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    name: text('name').notNull(),
    category: text('category').notNull(),
    position: integer('position').notNull(),
    color: text('color').notNull().default('#6B6B72'),
    /** TAN-11004：停用状态（is_active=0）不再供新建/指派，旧值迁移到 replaces_key。 */
    isActive: integer('is_active', { mode: 'boolean' }).notNull().default(true),
    /** TAN-11004：新建事项的默认状态，每团队唯一。 */
    isDefault: integer('is_default', { mode: 'boolean' }).notNull().default(false),
    /** TAN-11004：停用时的替换状态 key（同团队内）。 */
    replacesKey: text('replaces_key'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (table) => [
    uniqueIndex('workflow_states_team_key_unique').on(table.teamId, table.key),
    uniqueIndex('workflow_states_team_position_unique').on(table.teamId, table.position),
    index('idx_workflow_states_team').on(table.teamId),
    uniqueIndex('workflow_states_team_default_unique')
      .on(table.teamId)
      .where(sql`${table.isDefault} = 1`),
  ],
);

export const projects = sqliteTable(
  'projects',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    slug: text('slug').notNull().unique(),
    description: text('description'),
    state: text('state').notNull().default('planned'),
    priority: text('priority').notNull().default('none'),
    health: text('health').notNull().default('on_track'),
    defaultAgentId: text('default_agent_id').references(() => agents.id, { onDelete: 'set null' }),
    autoAssignNewIssues: integer('auto_assign_new_issues', { mode: 'boolean' })
      .notNull()
      .default(true),
    /** 旧单团队归属列；新归属以 project_teams 为准，写入时同步主团队。 */
    teamId: text('team_id'),
    leadId: text('lead_id'),
    /** TAN-11015：项目归档时间；归档项目默认不出现在列表。 */
    archivedAt: text('archived_at'),
    startAt: text('start_at'),
    targetAt: text('target_at'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (table) => [
    index('idx_projects_default_agent').on(table.defaultAgentId),
    index('idx_projects_state').on(table.state),
    index('idx_projects_team').on(table.teamId),
  ],
);

/** TAN-11013：一个项目可归属多个团队，其中一个可设为主团队。 */
export const projectTeams = sqliteTable(
  'project_teams',
  {
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    teamId: text('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
    isPrimary: integer('is_primary', { mode: 'boolean' }).notNull().default(false),
    createdAt: createdAt(),
  },
  (table) => [
    primaryKey({ columns: [table.projectId, table.teamId] }),
    index('idx_project_teams_team').on(table.teamId, table.projectId),
  ],
);

/** TAN-11023：工作区级目标层；归档通过 archived_at 保留历史。 */
export const initiatives = sqliteTable(
  'initiatives',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    description: text('description'),
    ownerId: text('owner_id'),
    state: text('state').notNull().default('planned'),
    /** workspace=全部可见；teams=仅 initiative_teams 中的团队可见。 */
    visibility: text('visibility').notNull().default('workspace'),
    /** 自引用外键在 0042_initiatives.sql 中声明，避免 Drizzle 自引用类型递归。 */
    parentId: text('parent_id'),
    startAt: text('start_at'),
    targetAt: text('target_at'),
    archivedAt: text('archived_at'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (table) => [
    index('idx_initiatives_parent').on(table.parentId),
    index('idx_initiatives_state').on(table.state),
  ],
);

/** TAN-11023：一个计划可组合多个跨团队项目。 */
export const initiativeProjects = sqliteTable(
  'initiative_projects',
  {
    initiativeId: text('initiative_id')
      .notNull()
      .references(() => initiatives.id, { onDelete: 'cascade' }),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    addedAt: createdAt(),
  },
  (table) => [
    primaryKey({ columns: [table.initiativeId, table.projectId] }),
    index('idx_initiative_projects_project').on(table.projectId),
  ],
);

/** TAN-11023：可见范围限定团队；为空表示工作区可见。 */
export const initiativeTeams = sqliteTable(
  'initiative_teams',
  {
    initiativeId: text('initiative_id')
      .notNull()
      .references(() => initiatives.id, { onDelete: 'cascade' }),
    teamId: text('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'cascade' }),
  },
  (table) => [
    primaryKey({ columns: [table.initiativeId, table.teamId] }),
    index('idx_initiative_teams_team').on(table.teamId),
  ],
);

/** TAN-11015：项目标签独立作用域（team_id 为空 = 工作区标签），与事项标签 labels 隔离。 */
export const projectLabels = sqliteTable(
  'project_labels',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    color: text('color').notNull().default('#6B6B72'),
    description: text('description'),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'cascade' }),
    isActive: integer('is_active', { mode: 'boolean' }).notNull().default(true),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (table) => [
    uniqueIndex('project_labels_team_name_unique').on(table.teamId, table.name),
    index('idx_project_labels_team').on(table.teamId, table.isActive),
  ],
);

/** TAN-11015：项目-标签多对多关联，删除标签/项目均级联，不影响事项标签。 */
export const projectLabelLinks = sqliteTable(
  'project_label_links',
  {
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    labelId: text('label_id')
      .notNull()
      .references(() => projectLabels.id, { onDelete: 'cascade' }),
    createdAt: createdAt(),
  },
  (table) => [
    primaryKey({ columns: [table.projectId, table.labelId] }),
    index('idx_project_label_links_label').on(table.labelId, table.projectId),
  ],
);

export const projectUpdates = sqliteTable(
  'project_updates',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    body: text('body').notNull(),
    health: text('health').notNull().default('on_track'),
    /** TAN-11016：update / dependency_added / dependency_removed；TAN-11020 增加 update_edited / update_revoked。 */
    kind: text('kind').notNull().default('update'),
    authorId: text('author_id'),
    /** TAN-11020：编辑/撤销事件指向被更正的原事件；原事件永久保留。 */
    supersedesId: text('supersedes_id'),
    /** TAN-11020：发布时选定的通知对象 ID（不含作者）；仅保存对象，不执行投递。 */
    selectedRecipientIds: text('selected_recipient_ids').notNull().default('[]'),
    /** TAN-11090：关联里程碑稳定 ID；目标删除后仍保留，供界面给出可返回状态。 */
    milestoneId: text('milestone_id'),
    /** TAN-11090：关联事项稳定 ID；授权范围外不下发目标详情。 */
    issueId: text('issue_id'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (table) => [
    index('idx_project_updates_project').on(table.projectId, table.createdAt),
    index('idx_project_updates_kind').on(table.projectId, table.kind, table.createdAt),
  ],
);

/** TAN-11016：project_id 被 depends_on_project_id 阻塞；反向查询派生 blocks。 */
export const projectDependencies = sqliteTable(
  'project_dependencies',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    dependsOnProjectId: text('depends_on_project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    createdById: text('created_by_id'),
    createdAt: createdAt(),
  },
  (table) => [
    uniqueIndex('project_dependencies_unique').on(table.projectId, table.dependsOnProjectId),
    index('idx_project_dependencies_depends_on').on(table.dependsOnProjectId),
  ],
);

export const projectAgents = sqliteTable(
  'project_agents',
  {
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    agentId: text('agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    role: text('role').notNull().default('member'),
    createdAt: createdAt(),
  },
  (table) => [
    primaryKey({ columns: [table.projectId, table.agentId] }),
    index('idx_project_agents_agent').on(table.agentId),
  ],
);

/** TAN-11014：项目人类成员；Agent 成员池仍由 project_agents 管理。 */
export const projectMembers = sqliteTable(
  'project_members',
  {
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    userId: text('user_id').notNull(),
    /** AND-6：项目内角色，沿用团队角色词表；负责人默认 owner。 */
    role: text('role').notNull().default('member'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (table) => [
    primaryKey({ columns: [table.projectId, table.userId] }),
    index('idx_project_members_user').on(table.userId, table.projectId),
  ],
);

/** TAN-11017：项目概览清单项。与 issues 表严格分离：无 DCL 编号/工作流状态/负责人。 */
export const projectChecklistItems = sqliteTable(
  'project_checklist_items',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    title: text('title').notNull(),
    isDone: integer('is_done').notNull().default(0),
    position: integer('position').notNull().default(0),
    createdById: text('created_by_id'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (table) => [index('idx_project_checklist_project').on(table.projectId, table.position)],
);

/**
 * TAN-11017：项目资源 = 知识库已有文档的引用或外部链接登记。
 * kb_document_id 故意不加外键：移除资源只删本行，kb_sources / kb_documents 源文档保留。
 */
export const projectResources = sqliteTable(
  'project_resources',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    title: text('title').notNull(),
    url: text('url'),
    kbDocumentId: text('kb_document_id'),
    kbSourcePath: text('kb_source_path'),
    position: integer('position').notNull().default(0),
    createdById: text('created_by_id'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (table) => [
    index('idx_project_resources_project').on(table.projectId, table.position),
    index('idx_project_resources_document').on(table.kbDocumentId),
  ],
);

/** TAN-11011：事项标签组。team_id 为空表示全局组，被所有团队继承。 */
export const labelGroups = sqliteTable(
  'label_groups',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'set null' }),
    position: integer('position').notNull().default(0),
    /** 互斥组内只允许一个标签被选中（勾选新标签会替换旧标签）。 */
    isExclusive: integer('is_exclusive', { mode: 'boolean' }).notNull().default(false),
    isActive: integer('is_active', { mode: 'boolean' }).notNull().default(true),
    /** 停用后组内标签迁移到的目标组。 */
    replacesGroupId: text('replaces_group_id'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (table) => [
    uniqueIndex('label_groups_team_name_unique').on(table.teamId, table.name),
    index('idx_label_groups_team').on(table.teamId),
  ],
);

export const labels = sqliteTable(
  'labels',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    color: text('color').notNull().default('#6B6B72'),
    description: text('description'),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'set null' }),
    /** TAN-11011：所属标签组；为空表示尚未分组。 */
    groupId: text('group_id').references(() => labelGroups.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (table) => [
    uniqueIndex('labels_team_name_unique').on(table.teamId, table.name),
    index('idx_labels_team').on(table.teamId),
    index('idx_labels_group').on(table.groupId),
  ],
);

/** TAN-11012：团队/工作区事项模板；team_id 为空表示工作区共享模板。 */
export const issueTemplates = sqliteTable(
  'issue_templates',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    description: text('description'),
    teamId: text('team_id').references(() => teams.id, { onDelete: 'cascade' }),
    valuesJson: text('values_json').notNull().default('{}'),
    customFieldsJson: text('custom_fields_json').notNull().default('[]'),
    isActive: integer('is_active', { mode: 'boolean' }).notNull().default(true),
    /** 每个团队或工作区最多一个默认模板，由部分唯一索引保证。 */
    isDefault: integer('is_default', { mode: 'boolean' }).notNull().default(false),
    createdBy: text('created_by').notNull().default('local-user'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (table) => [
    index('idx_issue_templates_team_active').on(table.teamId, table.isActive),
    index('idx_issue_templates_name').on(table.name),
    uniqueIndex('issue_templates_team_name_unique')
      .on(table.teamId, table.name)
      .where(sql`${table.teamId} is not null`),
    uniqueIndex('issue_templates_workspace_name_unique')
      .on(table.name)
      .where(sql`${table.teamId} is null`),
    uniqueIndex('issue_templates_team_default_unique')
      .on(table.teamId)
      .where(sql`${table.teamId} is not null and ${table.isDefault} = 1`),
    uniqueIndex('issue_templates_workspace_default_unique')
      .on(table.isDefault)
      .where(sql`${table.teamId} is null and ${table.isDefault} = 1`),
  ],
);

export const issueCounters = sqliteTable('issue_counters', {
  teamId: text('team_id')
    .primaryKey()
    .references(() => teams.id, { onDelete: 'cascade' }),
  nextValue: integer('next_value').notNull().default(1),
});

export const issues = sqliteTable(
  'issues',
  {
    id: text('id').primaryKey(),
    identifier: text('identifier').notNull().unique(),
    title: text('title').notNull(),
    description: text('description'),
    state: text('state').notNull().default('backlog'),
    sortOrder: integer('sort_order').notNull().default(0),
    priority: text('priority').notNull().default('none'),
    assigneeType: text('assignee_type'),
    assigneeId: text('assignee_id'),
    creatorType: text('creator_type').notNull(),
    creatorId: text('creator_id').notNull(),
    teamId: text('team_id')
      .notNull()
      .references(() => teams.id, { onDelete: 'restrict' }),
    projectId: text('project_id').references(() => projects.id, { onDelete: 'set null' }),
    milestoneId: text('milestone_id'),
    cycleId: text('cycle_id'),
    parentId: text('parent_id').references((): AnySQLiteColumn => issues.id, {
      onDelete: 'set null',
    }),
    estimate: integer('estimate'),
    dueAt: text('due_at'),
    archivedAt: text('archived_at'),
    /** TAN-11021：分诊状态（NULL=非分诊项；pending/accepted/deferred/rejected/duplicate）。 */
    triageState: text('triage_state'),
    /** TAN-11021：进入分诊队列的来源。 */
    triageSource: text('triage_source'),
    /** TAN-11021：最近一次分诊动作的原因。 */
    triageReason: text('triage_reason'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (table) => [
    index('idx_issues_team_state').on(table.teamId, table.state),
    index('idx_issues_project').on(table.projectId),
    index('idx_issues_assignee').on(table.assigneeType, table.assigneeId),
    index('idx_issues_updated').on(table.updatedAt),
    index('idx_issues_cycle').on(table.cycleId),
    index('idx_issues_triage').on(table.teamId, table.triageState),
  ],
);

export const milestones = sqliteTable(
  'milestones',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    description: text('description'),
    targetAt: text('target_at'),
    state: text('state').notNull().default('open'),
    position: integer('position').notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (table) => [index('idx_milestones_project').on(table.projectId, table.position)],
);

export const issueLabels = sqliteTable(
  'issue_labels',
  {
    issueId: text('issue_id')
      .notNull()
      .references(() => issues.id, { onDelete: 'cascade' }),
    labelId: text('label_id')
      .notNull()
      .references(() => labels.id, { onDelete: 'cascade' }),
  },
  (table) => [primaryKey({ columns: [table.issueId, table.labelId] })],
);

export const issueRelations = sqliteTable(
  'issue_relations',
  {
    id: text('id').primaryKey(),
    type: text('type').notNull(),
    issueId: text('issue_id')
      .notNull()
      .references(() => issues.id, { onDelete: 'cascade' }),
    relatedIssueId: text('related_issue_id')
      .notNull()
      .references(() => issues.id, { onDelete: 'cascade' }),
    createdByType: text('created_by_type').notNull(),
    createdById: text('created_by_id').notNull(),
    /** AND-6：软删除标记；重复添加同一关系时复活该行并递增版本。 */
    deletedAt: text('deleted_at'),
    deletedBy: text('deleted_by'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (table) => [
    uniqueIndex('issue_relations_unique').on(table.type, table.issueId, table.relatedIssueId),
    index('idx_issue_relations_related').on(table.relatedIssueId),
  ],
);

export const comments = sqliteTable(
  'comments',
  {
    id: text('id').primaryKey(),
    issueId: text('issue_id')
      .notNull()
      .references(() => issues.id, { onDelete: 'cascade' }),
    authorType: text('author_type').notNull(),
    authorId: text('author_id').notNull(),
    body: text('body').notNull(),
    parentId: text('parent_id').references((): AnySQLiteColumn => comments.id, {
      onDelete: 'set null',
    }),
    editedAt: text('edited_at'),
    /** AND-6：软删除标记；删除后保留正文与版本，列表按 deleted_at 过滤。 */
    deletedAt: text('deleted_at'),
    deletedBy: text('deleted_by'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (table) => [index('idx_comments_issue_time').on(table.issueId, table.createdAt)],
);

export const activities = sqliteTable(
  'activities',
  {
    id: text('id').primaryKey(),
    kind: text('kind').notNull(),
    actorType: text('actor_type').notNull(),
    actorId: text('actor_id').notNull(),
    issueId: text('issue_id').references(() => issues.id, { onDelete: 'set null' }),
    changes: text('changes').notNull().default('[]'),
    metadata: text('metadata').notNull().default('{}'),
    createdAt: createdAt(),
  },
  (table) => [index('idx_activities_issue_time').on(table.issueId, table.createdAt)],
);

/**
 * AND-6：跨资源统一变更账本。业务更新与账本写入必须在同一事务内完成，
 * 供客户端按实体版本增量应用与审计。
 */
export const entityChanges = sqliteTable(
  'entity_changes',
  {
    id: text('id').primaryKey(),
    teamId: text('team_id').notNull().default(''),
    projectId: text('project_id'),
    entityType: text('entity_type').notNull(),
    entityId: text('entity_id').notNull(),
    action: text('action').notNull(),
    version: version(),
    actorType: text('actor_type').notNull().default('user'),
    actorId: text('actor_id').notNull().default('local-user'),
    changes: text('changes_json').notNull().default('[]'),
    metadata: text('metadata_json').notNull().default('{}'),
    createdAt: createdAt(),
  },
  (table) => [
    index('idx_entity_changes_entity').on(table.entityType, table.entityId, table.createdAt),
    index('idx_entity_changes_team').on(table.teamId, table.createdAt),
    index('idx_entity_changes_project').on(table.projectId, table.createdAt),
  ],
);

/**
 * TAN-11092：事项状态的追加式账本。无 issues 外键，事项删除后仍保留离场事件，
 * 以便按日回放项目/里程碑的真实进度。
 */
export const projectProgressEvents = sqliteTable(
  'project_progress_events',
  {
    id: text('id').primaryKey(),
    issueId: text('issue_id').notNull(),
    teamId: text('team_id').notNull(),
    projectId: text('project_id'),
    previousProjectId: text('previous_project_id'),
    milestoneId: text('milestone_id'),
    previousMilestoneId: text('previous_milestone_id'),
    stateCategory: text('state_category').notNull(),
    archived: integer('archived', { mode: 'boolean' }).notNull().default(false),
    deleted: integer('deleted', { mode: 'boolean' }).notNull().default(false),
    occurredAt: text('occurred_at').notNull(),
    /** 同一 UTC 时刻内的稳定提交序号；由写入方在事务内单调递增分配。 */
    seq: integer('seq'),
    kind: text('kind').notNull(),
    actorType: text('actor_type'),
    actorId: text('actor_id'),
  },
  (table) => [
    index('idx_ppe_issue_time').on(table.issueId, table.occurredAt, table.id),
    index('idx_ppe_project_time').on(table.projectId, table.milestoneId, table.occurredAt),
    index('idx_ppe_replay_order').on(table.occurredAt, table.seq, table.id),
  ],
);

export const providers = sqliteTable(
  'providers',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    kind: text('kind').notNull(),
    baseUrl: text('base_url').notNull(),
    viaGateway: integer('via_gateway', { mode: 'boolean' }).notNull().default(true),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (table) => [index('idx_providers_enabled').on(table.enabled)],
);

export const runs = sqliteTable(
  'runs',
  {
    id: text('id').primaryKey(),
    agentId: text('agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    issueId: text('issue_id').references(() => issues.id, { onDelete: 'set null' }),
    status: text('status').notNull(),
    startedAt: text('started_at'),
    finishedAt: text('finished_at'),
    exitCode: integer('exit_code'),
    errorCode: text('error_code'),
    errorMessage: text('error_message'),
    logPath: text('log_path'),
    diffPath: text('diff_path'),
    inputTokens: integer('input_tokens').notNull().default(0),
    outputTokens: integer('output_tokens').notNull().default(0),
    costMicroYuan: integer('cost_micro_yuan').notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (table) => [
    index('idx_runs_agent_status').on(table.agentId, table.status),
    index('idx_runs_issue').on(table.issueId),
  ],
);

export const runEvents = sqliteTable(
  'run_events',
  {
    id: text('id').primaryKey(),
    runId: text('run_id')
      .notNull()
      .references(() => runs.id, { onDelete: 'cascade' }),
    seq: integer('seq').notNull(),
    type: text('type').notNull(),
    payload: text('payload').notNull().default('{}'),
    createdAt: createdAt(),
  },
  (table) => [uniqueIndex('run_events_run_seq_unique').on(table.runId, table.seq)],
);

/**
 * API Key 保险库：只存密文与展示元数据，绝不存明文。
 * 主密钥在 ~/.daex/master.key（0600），由 modules/secrets 读取。
 */
export const secretKeys = sqliteTable(
  'keys',
  {
    id: text('id').primaryKey(),
    provider: text('provider').notNull(),
    label: text('label').notNull(),
    ciphertext: text('ciphertext').notNull(),
    iv: text('iv').notNull(),
    tag: text('tag').notNull(),
    /** 展示用掩码，如 sk-...abcd；不含明文。 */
    masked: text('masked').notNull(),
    last4: text('last4').notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    lastUsedAt: text('last_used_at'),
    version: version(),
  },
  (table) => [
    uniqueIndex('keys_provider_label_unique').on(table.provider, table.label),
    index('idx_keys_provider').on(table.provider),
  ],
);

export const chats = sqliteTable(
  'chats',
  {
    id: text('id').primaryKey(),
    title: text('title').notNull(),
    issueId: text('issue_id').references(() => issues.id, { onDelete: 'set null' }),
    agentId: text('agent_id').references(() => agents.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (table) => [index('idx_chats_updated').on(table.updatedAt)],
);

export const chatMessages = sqliteTable(
  'chat_messages',
  {
    id: text('id').primaryKey(),
    chatId: text('chat_id')
      .notNull()
      .references(() => chats.id, { onDelete: 'cascade' }),
    role: text('role').notNull(),
    content: text('content').notNull(),
    createdAt: createdAt(),
  },
  (table) => [index('idx_chat_messages_chat_time').on(table.chatId, table.createdAt)],
);

export type TeamRow = typeof teams.$inferSelect;
export type AgentRow = typeof agents.$inferSelect;
export type ProjectRow = typeof projects.$inferSelect;
export type IssueRow = typeof issues.$inferSelect;
export type IssueTemplateRow = typeof issueTemplates.$inferSelect;
export type CommentRow = typeof comments.$inferSelect;
export type RunRow = typeof runs.$inferSelect;
export type SecretKeyRow = typeof secretKeys.$inferSelect;
export type ChatRow = typeof chats.$inferSelect;

/** provider 级设置：默认标记、模型/备注、最近一次测试结果（不含密钥）。 */
export const providerSettings = sqliteTable('provider_settings', {
  provider: text('provider').primaryKey(),
  baseUrl: text('base_url').notNull().default(''),
  model: text('model').notNull().default(''),
  note: text('note').notNull().default(''),
  isDefault: integer('is_default', { mode: 'boolean' }).notNull().default(false),
  status: text('status').notNull().default('untested'),
  latencyMs: integer('latency_ms'),
  testedModel: text('tested_model'),
  errorMessage: text('error_message'),
  updatedAt: updatedAt(),
});

export type ProviderSettingsRow = typeof providerSettings.$inferSelect;

/**
 * TAN-11040：模型网关连接记录（BYOK）。
 *
 * - scope=personal 时 owner_key=`personal:<user>`，team_id 为空；
 * - scope=team 时 owner_key=`team:<team>`，team_id 同步冗余便于审计；
 * - credential_ref 指向 keys 表（vault），本表永不保存明文/密文；
 * - model_aliases 是 { 别名: 上游模型名 } 的 JSON，探测结果单独落列。
 */
export const modelConnections = sqliteTable(
  'model_connections',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    scope: text('scope').notNull().default('personal'),
    ownerKey: text('owner_key').notNull(),
    teamId: text('team_id'),
    protocol: text('protocol').notNull().default('openai-compatible'),
    baseUrl: text('base_url').notNull(),
    /** TAN-11053 返修：非空时回环地址属于该设备，必须经设备隧道访问真实上游。 */
    deviceId: text('device_id'),
    credentialRef: text('credential_ref').notNull(),
    modelAliases: text('model_aliases').notNull().default('{}'),
    probeStatus: text('probe_status').notNull().default('untested'),
    probeLatencyMs: integer('probe_latency_ms'),
    probeModel: text('probe_model'),
    probeError: text('probe_error'),
    probedAt: text('probed_at'),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (table) => [
    uniqueIndex('model_connections_owner_name_unique').on(table.ownerKey, table.name),
    index('idx_model_connections_owner').on(table.ownerKey),
    index('idx_model_connections_team').on(table.teamId),
    index('idx_model_connections_device').on(table.deviceId),
  ],
);

export type ModelConnectionRow = typeof modelConnections.$inferSelect;

/**
 * TAN-11026/11076：Agent 与统一 团队记忆的绑定。
 * TAN-11076 增加用户/项目/连接作用域、同意与保留策略；connection_id 只记录来源，
 * 不改写 C01 的 agent_connections 或上游会话 ID。
 */
export const agentMemoryConnections = sqliteTable(
  'agent_memory_connections',
  {
    agentId: text('agent_id')
      .primaryKey()
      .references(() => agents.id, { onDelete: 'cascade' }),
    teamId: text('team_id').notNull(),
    platformId: text('platform_id'),
    state: text('state').notNull().default('connected'),
    sourceIdentity: text('source_identity').notNull(),
    userId: text('user_id').notNull().default('local-user'),
    projectId: text('project_id'),
    connectionId: text('connection_id'),
    consent: text('consent').notNull().default('granted'),
    consentAt: text('consent_at'),
    writePolicy: text('write_policy').notNull().default('read_write'),
    retentionDays: integer('retention_days').notNull().default(90),
    lastCheckAt: text('last_check_at'),
    lastCheckStatus: text('last_check_status'),
    lastCheckDetail: text('last_check_detail'),
    deactivatedAt: text('deactivated_at'),
    deletedAt: text('deleted_at'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    index('idx_agent_memory_connections_team').on(table.teamId, table.state),
    index('idx_agent_memory_connections_scope').on(table.teamId, table.userId, table.projectId),
  ],
);

/** TAN-11076：同意/写入/保留/停用/删除等反馈与回执台账。 */
export const agentMemoryFeedback = sqliteTable(
  'agent_memory_feedback',
  {
    id: text('id').primaryKey(),
    agentId: text('agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    teamId: text('team_id').notNull(),
    kind: text('kind').notNull(),
    receipt: text('receipt').notNull().unique(),
    detail: text('detail').notNull().default('{}'),
    createdAt: createdAt(),
  },
  (table) => [
    index('idx_agent_memory_feedback_agent').on(table.agentId, table.createdAt),
    index('idx_agent_memory_feedback_receipt').on(table.receipt),
  ],
);

export type AgentMemoryConnectionRow = typeof agentMemoryConnections.$inferSelect;
export type AgentMemoryFeedbackRow = typeof agentMemoryFeedback.$inferSelect;

/**
 * TAN-11056：Agent 原生会话连接记录。
 * 与 model_connections（模型网关 BYOK）不同：这里绑定的是平台原生会话/CLI 会话，
 * 与 runs（单次执行）也不同：连接记录跨重启存在，run/job 只是最近一次回执。
 */
export const agentConnections = sqliteTable(
  'agent_connections',
  {
    id: text('id').primaryKey(),
    agentId: text('agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    platformId: text('platform_id').notNull().default(''),
    deviceId: text('device_id').notNull().default(''),
    /** vault 凭据引用；只在 keys 表保存密文，本列不是密钥。 */
    accountRef: text('account_ref').notNull().default(''),
    cwd: text('cwd').notNull().default(''),
    sessionKey: text('session_key').notNull(),
    upstreamSessionId: text('upstream_session_id'),
    /** new / loaded / resumed / pending_rebind / canceled / awaiting_approval。 */
    state: text('state').notNull().default('new'),
    lastRunId: text('last_run_id'),
    lastJobId: text('last_job_id'),
    probeStatus: text('probe_status').notNull().default('unverified'),
    probeDetail: text('probe_detail'),
    probedAt: text('probed_at'),
    /** 三类能力分开存，不合并成一个“已连接”布尔值。 */
    modelState: text('model_state').notNull().default('unverified'),
    mcpState: text('mcp_state').notNull().default('unverified'),
    memoryState: text('memory_state').notNull().default('unverified'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (table) => [
    uniqueIndex('agent_connections_identity_unique').on(
      table.agentId,
      table.platformId,
      table.deviceId,
      table.accountRef,
      table.cwd,
      table.sessionKey,
    ),
    index('idx_agent_connections_agent_state').on(table.agentId, table.state),
    index('idx_agent_connections_upstream').on(table.upstreamSessionId),
    index('idx_agent_connections_run').on(table.lastRunId),
  ],
);

/** TAN-11056：会话事件历史；kind 明确区分新开/加载/续接/历史/取消/审批与三类能力。 */
export const agentConnectionEvents = sqliteTable(
  'agent_connection_events',
  {
    id: text('id').primaryKey(),
    connectionId: text('connection_id')
      .notNull()
      .references(() => agentConnections.id, { onDelete: 'cascade' }),
    runId: text('run_id'),
    jobId: text('job_id'),
    kind: text('kind').notNull(),
    detail: text('detail').notNull().default('{}'),
    createdAt: createdAt(),
  },
  (table) => [
    index('idx_agent_connection_events_connection').on(table.connectionId, table.createdAt),
    index('idx_agent_connection_events_run').on(table.runId),
  ],
);

/**
 * TAN-11108：每个连接 + 模型一份字段级证据投影。
 * 事件历史保留审计轨迹；目录读取此表，避免固定事件视窗截断导致旧模型消失。
 */
export const agentConnectionModelCatalog = sqliteTable(
  'agent_connection_model_catalog',
  {
    connectionId: text('connection_id')
      .notNull()
      .references(() => agentConnections.id, { onDelete: 'cascade' }),
    modelId: text('model_id').notNull(),
    state: text('state'),
    alias: text('alias'),
    profile: text('profile'),
    profileAt: text('profile_at'),
    profileSeq: integer('profile_seq').notNull().default(0),
    tiersJson: text('tiers_json'),
    billingSource: text('billing_source'),
    priceJson: text('price_json'),
    verified: integer('verified').notNull().default(0),
    observedAt: text('observed_at'),
    eventAt: text('event_at').notNull(),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    primaryKey({ columns: [table.connectionId, table.modelId] }),
    index('idx_agent_connection_model_catalog_connection').on(table.connectionId, table.modelId),
  ],
);

export type AgentConnectionRow = typeof agentConnections.$inferSelect;
export type AgentConnectionEventRow = typeof agentConnectionEvents.$inferSelect;
export type AgentConnectionModelCatalogRow = typeof agentConnectionModelCatalog.$inferSelect;

/**
 * TAN-11065：OpenClaw Gateway 授权会话。作用域 key 由凭据引用+设备+会话名哈希派生，
 * 唯一索引保证同一把 key 换设备不会复用同一条会话；库里只存引用与 scope，不存令牌。
 */
export const openClawGatewaySessions = sqliteTable(
  'openclaw_gateway_sessions',
  {
    id: text('id').primaryKey(),
    connectionId: text('connection_id')
      .notNull()
      .references(() => agentConnections.id, { onDelete: 'cascade' }),
    scopeKey: text('scope_key').notNull(),
    platformId: text('platform_id').notNull().default('openclaw'),
    deviceId: text('device_id').notNull(),
    accountRef: text('account_ref').notNull(),
    sessionKey: text('session_key').notNull(),
    ownerId: text('owner_id').notNull(),
    teamId: text('team_id'),
    scopesJson: text('scopes_json').notNull().default('[]'),
    configJson: text('config_json').notNull().default('{}'),
    upstreamSessionId: text('upstream_session_id'),
    state: text('state').notNull().default('attached'),
    lastCursor: integer('last_cursor').notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    uniqueIndex('openclaw_gateway_scope_unique').on(table.scopeKey),
    index('idx_openclaw_gateway_connection').on(table.connectionId),
    index('idx_openclaw_gateway_owner').on(table.ownerId, table.teamId),
  ],
);

export type OpenClawGatewaySessionRow = typeof openClawGatewaySessions.$inferSelect;

/** 用量记录（TAN-9865）：一次模型调用一行，费用按 micro-USD 存整数。 */
export const usageRecords = sqliteTable(
  'usage_records',
  {
    id: text('id').primaryKey(),
    runId: text('run_id'),
    provider: text('provider').notNull(),
    model: text('model').notNull(),
    projectId: text('project_id'),
    agentId: text('agent_id'),
    promptTokens: integer('prompt_tokens').notNull().default(0),
    completionTokens: integer('completion_tokens').notNull().default(0),
    totalTokens: integer('total_tokens').notNull().default(0),
    costMicroUsd: integer('cost_micro_usd').notNull().default(0),
    latencyMs: integer('latency_ms'),
    createdAt: createdAt(),
    /** TAN-11095：服务端请求 ID；NULL 表示历史行/未知，0 不适用于文本。 */
    requestId: text('request_id'),
    /** TAN-11095：客户端请求的模型别名（未使用别名时为 NULL）。 */
    modelAlias: text('model_alias'),
    /** TAN-11095：网关已解析（实际发给上游）的模型；与上游确认模型分开存。 */
    resolvedModel: text('resolved_model'),
    /** TAN-11095：上游响应回读的模型；无回读时为 NULL（不回退成已解析模型）。 */
    upstreamModel: text('upstream_model'),
    /**
     * TAN-11095：经可信上下文解析出的连接标识。
     * 只落本地审计行；公开汇总/查询接口不返回该字段，避免跨团队识别。
     */
    connectionRef: text('connection_ref'),
    /** TAN-11095：上游明示的缓存 token；未上报为 NULL，明示 0 保留为 0。 */
    cachedTokens: integer('cached_tokens'),
    /** TAN-11095：是否有价格表报价；NULL 未知 / 0 无报价 / 1 有报价。 */
    priced: integer('priced'),
    /** TAN-11096：服务端可信上下文解析出的团队归属；NULL 表示无归属/历史行。 */
    teamId: text('team_id'),
    /** TAN-11200：执行归属的事项；由 run 或调用方回写。 */
    issueId: text('issue_id'),
    /** TAN-11200：同一事项的返修次数；用于首次通过率。 */
    reworkCount: integer('rework_count'),
    /** TAN-11200：本次执行耗时；用于平均耗时。 */
    durationMs: integer('duration_ms'),
  },
  (table) => [
    index('idx_usage_created').on(table.createdAt),
    index('idx_usage_provider').on(table.provider, table.model),
    index('idx_usage_agent').on(table.agentId),
    index('idx_usage_project').on(table.projectId),
    index('idx_usage_issue').on(table.issueId),
    index('idx_usage_records_team_id').on(table.teamId),
    uniqueIndex('idx_usage_request_id')
      .on(table.requestId)
      .where(sql`${table.requestId} IS NOT NULL`),
  ],
);

export type UsageRecordRow = typeof usageRecords.$inferSelect;

/** 预算：global 一条 + 可选团队预算（团队行 id='team:<teamId>'）。 */
export const usageBudgets = sqliteTable('usage_budgets', {
  id: text('id').primaryKey(),
  scope: text('scope').notNull().default('global'),
  limitMicroUsd: integer('limit_micro_usd').notNull(),
  currency: text('currency').notNull().default('USD'),
  updatedAt: text('updated_at').notNull().default(''),
  /** TAN-11096：团队预算归属；NULL 仍是原全局预算。 */
  teamId: text('team_id'),
  /** TAN-11200：项目级预算归属。 */
  projectId: text('project_id'),
  /** TAN-11200：智能体级预算归属。 */
  agentId: text('agent_id'),
  /** TAN-11200：monthly=自然月；custom=period_start/period_end。 */
  period: text('period').notNull().default('monthly'),
  periodStart: text('period_start'),
  periodEnd: text('period_end'),
  /** TAN-11200：软告警阈值（默认 0.8）。 */
  thresholdRatio: real('threshold_ratio').notNull().default(0.8),
  /** TAN-11200：临时放行截止时间；未到期前解除 100% 硬拦截。 */
  releaseUntil: text('release_until'),
  releaseReason: text('release_reason'),
  note: text('note'),
});

export type UsageBudgetRow = typeof usageBudgets.$inferSelect;

/** 价格表覆盖（micro-USD/token）；内置价格在 modules/usage/pricing.ts。 */
export const usagePrices = sqliteTable(
  'usage_prices',
  {
    provider: text('provider').notNull(),
    model: text('model').notNull(),
    inputMicroUsdPerToken: integer('input_micro_usd_per_token').notNull(),
    outputMicroUsdPerToken: integer('output_micro_usd_per_token').notNull(),
    updatedAt: text('updated_at').notNull().default(''),
  },
  (table) => [primaryKey({ columns: [table.provider, table.model] })],
);

export type UsagePriceRow = typeof usagePrices.$inferSelect;

/** TAN-11200：预算超限解锁/追加额度/临时放行审批单。 */
export const usageBudgetApprovals = sqliteTable(
  'usage_budget_approvals',
  {
    id: text('id').primaryKey(),
    budgetId: text('budget_id').notNull(),
    teamId: text('team_id'),
    projectId: text('project_id'),
    agentId: text('agent_id'),
    scope: text('scope').notNull(),
    scopeId: text('scope_id').notNull(),
    periodKey: text('period_key').notNull().default(''),
    status: text('status').notNull().default('pending'),
    kind: text('kind').notNull().default('budget_unlock'),
    reason: text('reason'),
    requestedLimitMicroUsd: integer('requested_limit_micro_usd').notNull().default(0),
    requestedExtraMicroUsd: integer('requested_extra_micro_usd').notNull().default(0),
    grantedExtraMicroUsd: integer('granted_extra_micro_usd').notNull().default(0),
    releaseUntil: text('release_until'),
    releaseReason: text('release_reason'),
    spentMicroUsd: integer('spent_micro_usd').notNull().default(0),
    requestedByType: text('requested_by_type').notNull().default('system'),
    requestedById: text('requested_by_id').notNull().default('budget-engine'),
    decidedByType: text('decided_by_type'),
    decidedById: text('decided_by_id'),
    decidedAt: text('decided_at'),
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [
    index('idx_usage_budget_approval_budget').on(table.budgetId, table.status),
    index('idx_usage_budget_approval_team').on(table.teamId, table.createdAt),
  ],
);

export type UsageBudgetApprovalRow = typeof usageBudgetApprovals.$inferSelect;

/** TAN-11200：预算审计追加账本（哈希链；禁止 UPDATE/DELETE）。 */
export const usageBudgetAudit = sqliteTable(
  'usage_budget_audit',
  {
    seq: integer('seq').primaryKey({ autoIncrement: true }),
    id: text('id').notNull().unique(),
    event: text('event').notNull(),
    scope: text('scope').notNull(),
    scopeId: text('scope_id').notNull(),
    budgetId: text('budget_id'),
    teamId: text('team_id'),
    projectId: text('project_id'),
    agentId: text('agent_id'),
    periodKey: text('period_key').notNull().default(''),
    decision: text('decision'),
    amountMicroUsd: integer('amount_micro_usd'),
    spentMicroUsd: integer('spent_micro_usd'),
    limitMicroUsd: integer('limit_micro_usd'),
    currency: text('currency'),
    actorType: text('actor_type').notNull().default('system'),
    actorId: text('actor_id').notNull().default('budget-engine'),
    detail: text('detail'),
    metadataJson: text('metadata_json').notNull().default('{}'),
    prevHash: text('prev_hash').notNull().default(''),
    hash: text('hash').notNull(),
    createdAt: text('created_at').notNull(),
  },
  (table) => [
    index('idx_usage_budget_audit_scope').on(table.scope, table.scopeId, table.seq),
    index('idx_usage_budget_audit_event').on(table.event, table.createdAt),
  ],
);

export type UsageBudgetAuditRow = typeof usageBudgetAudit.$inferSelect;

/** TAN-11027：调度配置/运行/快照（SQLite）。 */
export const scheduleConfigs = sqliteTable('schedule_configs', {
  id: text('id').primaryKey(),
  scope: text('scope').notNull(),
  refId: text('ref_id').notNull(),
  agentId: text('agent_id').notNull(),
  goal: text('goal'),
  conditions: text('conditions').notNull().default('{}'),
  frequencySeconds: integer('frequency_seconds').notNull().default(300),
  paused: integer('paused', { mode: 'boolean' }).notNull().default(false),
  nextRunAt: text('next_run_at'),
  leaseUntil: text('lease_until'),
  cursor: text('cursor').notNull().default(''),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
  version: version(),
});

export const scheduleRuns = sqliteTable('schedule_runs', {
  id: text('id').primaryKey(),
  configId: text('config_id').notNull(),
  scope: text('scope').notNull(),
  refId: text('ref_id').notNull(),
  state: text('state').notNull(),
  dedupeKey: text('dedupe_key').notNull().unique(),
  changed: integer('changed').notNull().default(0),
  delivered: integer('delivered').notNull().default(0),
  cursor: text('cursor').notNull().default(''),
  detail: text('detail'),
  startedAt: text('started_at').notNull(),
  finishedAt: text('finished_at'),
});

export const scheduleSnapshots = sqliteTable('schedule_snapshots', {
  scope: text('scope').notNull(),
  refId: text('ref_id').notNull(),
  itemKey: text('item_key').notNull(),
  contentHash: text('content_hash').notNull(),
  updatedAt: text('updated_at').notNull(),
});

/** TAN-11077：固定快照生成的变更/派单提案；审批前不写事项、不推进游标。 */
export const scheduleProposals = sqliteTable(
  'schedule_proposals',
  {
    id: text('id').primaryKey(),
    configId: text('config_id').notNull(),
    scope: text('scope').notNull(),
    refId: text('ref_id').notNull(),
    teamId: text('team_id').notNull(),
    snapshotKey: text('snapshot_key').notNull(),
    snapshot: text('snapshot').notNull().default('[]'),
    planId: text('plan_id'),
    state: text('state').notNull().default('pending'),
    reason: text('reason'),
    blocked: text('blocked').notNull().default('[]'),
    analysis: text('analysis').notNull().default('{}'),
    preview: text('preview').notNull().default('[]'),
    detail: text('detail'),
    decisionBy: text('decision_by'),
    decisionNote: text('decision_note'),
    decisionAt: text('decision_at'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (table) => [uniqueIndex('idx_schedule_proposals_key').on(table.configId, table.snapshotKey)],
);

/** TAN-11028：调度计划的输入、分析依据与应用结果（(team_id, plan_key) 唯一）。 */
export const dispatchPlans = sqliteTable('dispatch_plans', {
  id: text('id').primaryKey(),
  teamId: text('team_id').notNull(),
  planKey: text('plan_key').notNull(),
  objective: text('objective').notNull(),
  selection: text('selection').notNull().default('{}'),
  request: text('request').notNull().default('{}'),
  state: text('state').notNull().default('planned'),
  analysis: text('analysis').notNull().default('{}'),
  preview: text('preview').notNull().default('[]'),
  operations: text('operations').notNull().default('[]'),
  results: text('results').notNull().default('[]'),
  recomputeOf: text('recompute_of'),
  createdByType: text('created_by_type').notNull(),
  createdById: text('created_by_id').notNull(),
  createdAt: createdAt(),
  appliedAt: text('applied_at'),
  version: version(),
});

/** TAN-11028：跨计划的建单去重台账（同一团队内一个 dedupeKey 只对应一条事项）。 */
export const dispatchCreateLedger = sqliteTable(
  'dispatch_create_ledger',
  {
    teamId: text('team_id').notNull(),
    dedupeKey: text('dedupe_key').notNull(),
    issueId: text('issue_id')
      .notNull()
      .references(() => issues.id, { onDelete: 'cascade' }),
    planId: text('plan_id').notNull(),
    createdAt: createdAt(),
  },
  (table) => [primaryKey({ columns: [table.teamId, table.dedupeKey] })],
);

/** TAN-11074：设备级 Worker 注册记录。账号/团队/设备/目录/能力按完整身份唯一。 */
export const agentWorkerRegistrations = sqliteTable(
  'agent_worker_registrations',
  {
    id: text('id').primaryKey(),
    agentId: text('agent_id')
      .notNull()
      .references(() => agents.id, { onDelete: 'cascade' }),
    deviceId: text('device_id').notNull(),
    teamId: text('team_id').notNull(),
    accountRef: text('account_ref').notNull(),
    platformId: text('platform_id').notNull(),
    allowedDirsJson: text('allowed_dirs_json').notNull().default('[]'),
    capabilitiesJson: text('capabilities_json').notNull().default('[]'),
    status: text('status').notNull().default('active'),
    presence: text('presence').notNull().default('offline'),
    lastHeartbeatAt: text('last_heartbeat_at'),
    lastSeenAt: text('last_seen_at'),
    revokedAt: text('revoked_at'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (table) => [
    uniqueIndex('idx_agent_worker_reg_identity').on(
      table.teamId,
      table.agentId,
      table.deviceId,
      table.accountRef,
      table.platformId,
    ),
    index('idx_agent_worker_reg_lookup').on(table.agentId, table.status, table.deviceId),
    index('idx_agent_worker_reg_team').on(table.teamId, table.status, table.presence),
  ],
);

/** TAN-11074：注册/心跳/重连/撤销/任务回执事件；撤销后仍可读。 */
export const agentWorkerRegistrationEvents = sqliteTable('agent_worker_registration_events', {
  id: text('id').primaryKey(),
  registrationId: text('registration_id')
    .notNull()
    .references(() => agentWorkerRegistrations.id, { onDelete: 'cascade' }),
  runId: text('run_id'),
  kind: text('kind').notNull(),
  detailJson: text('detail_json').notNull().default('{}'),
  createdAt: createdAt(),
}, (table) => [
  index('idx_agent_worker_reg_event_list').on(table.registrationId, table.createdAt),
  index('idx_agent_worker_reg_event_run').on(table.runId),
]);

export type AgentWorkerRegistrationRow = typeof agentWorkerRegistrations.$inferSelect;
export type AgentWorkerRegistrationEventRow = typeof agentWorkerRegistrationEvents.$inferSelect;

/**
 * TAN-11078：issue-run-session 绑定与结果。
 * 一条事项同一时间只允许一个活跃会话；run_id 唯一保证重复回执只落一行。
 * 只保存设备/账号/注册的 ID 或引用，不保存任何令牌。
 */
export const dispatchIssueSessions = sqliteTable('dispatch_issue_sessions', {
  id: text('id').primaryKey(),
  issueId: text('issue_id')
    .notNull()
    .references(() => issues.id, { onDelete: 'cascade' }),
  runId: text('run_id')
    .notNull()
    .references(() => runs.id, { onDelete: 'cascade' }),
  agentId: text('agent_id')
    .notNull()
    .references(() => agents.id, { onDelete: 'cascade' }),
  teamId: text('team_id').notNull(),
  connectionId: text('connection_id').references(() => agentConnections.id, { onDelete: 'set null' }),
  sessionKey: text('session_key').notNull().default(''),
  deviceId: text('device_id').notNull().default(''),
  registrationId: text('registration_id').references(() => agentWorkerRegistrations.id, { onDelete: 'set null' }),
  accountRef: text('account_ref').notNull().default(''),
  platformId: text('platform_id').notNull().default(''),
  priority: text('priority').notNull().default('none'),
  claimSource: text('claim_source').notNull().default('worker'),
  selection: text('selection').notNull().default('{}'),
  /** running / recovering / completed / failed / revoked / released。 */
  status: text('status').notNull().default('running'),
  claimVersion: integer('claim_version'),
  claimHash: text('claim_hash'),
  outcome: text('outcome'),
  result: text('result'),
  leaseUntil: text('lease_until'),
  recoveredFrom: text('recovered_from'),
  createdAt: createdAt(),
  updatedAt: updatedAt(),
  finishedAt: text('finished_at'),
  version: version(),
}, (table) => [
  uniqueIndex('idx_dispatch_issue_session_run').on(table.runId),
  index('idx_dispatch_issue_session_agent').on(table.agentId, table.status),
  index('idx_dispatch_issue_session_device').on(table.deviceId, table.status),
  index('idx_dispatch_issue_session_team').on(table.teamId, table.status),
]);

export type DispatchIssueSessionRow = typeof dispatchIssueSessions.$inferSelect;

/* -------------------------------------------------------------------------
 * TAN-11118 / F01：技术论坛（全局社区数据，不按 team_id 隔离）
 * 与 drizzle/0068_forum.sql 一一对应。
 * ---------------------------------------------------------------------- */

export const forumBoards = sqliteTable(
  'forum_boards',
  {
    slug: text('slug').primaryKey(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    postingTip: text('posting_tip').notNull().default(''),
    position: integer('position').notNull().default(0),
    announceOnly: integer('announce_only', { mode: 'boolean' }).notNull().default(false),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [index('idx_forum_boards_position').on(table.position, table.slug)],
);

export const forumTopics = sqliteTable(
  'forum_topics',
  {
    id: text('id').primaryKey(),
    ref: text('ref').notNull(),
    boardSlug: text('board_slug')
      .notNull()
      .references(() => forumBoards.slug, { onDelete: 'restrict' }),
    authorId: text('author_id'),
    authorName: text('author_name').notNull().default(''),
    status: text('status').notNull().default('draft'),
    reviewStatus: text('review_status').notNull().default('none'),
    title: text('title').notNull().default(''),
    excerpt: text('excerpt').notNull().default(''),
    currentRevisionId: text('current_revision_id'),
    publishedRevisionId: text('published_revision_id'),
    pinned: integer('pinned', { mode: 'boolean' }).notNull().default(false),
    locked: integer('locked', { mode: 'boolean' }).notNull().default(false),
    solved: integer('solved', { mode: 'boolean' }).notNull().default(false),
    replyCount: integer('reply_count').notNull().default(0),
    lastActivityAt: text('last_activity_at').notNull().default(now),
    publishedAt: text('published_at'),
    deletedAt: text('deleted_at'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (table) => [
    uniqueIndex('forum_topics_ref_unique').on(table.ref),
    index('idx_forum_topics_public').on(table.status, table.deletedAt, table.pinned, table.lastActivityAt),
    index('idx_forum_topics_author').on(table.authorId, table.updatedAt),
    index('idx_forum_topics_board').on(table.boardSlug, table.status, table.lastActivityAt),
    index('idx_forum_topics_review').on(table.reviewStatus, table.updatedAt),
  ],
);

export const forumTopicRevisions = sqliteTable(
  'forum_topic_revisions',
  {
    id: text('id').primaryKey(),
    topicId: text('topic_id')
      .notNull()
      .references(() => forumTopics.id, { onDelete: 'cascade' }),
    revisionNo: integer('revision_no').notNull(),
    title: text('title').notNull(),
    bodyMd: text('body_md').notNull(),
    status: text('status').notNull().default('draft'),
    rejectionReason: text('rejection_reason'),
    reviewedBy: text('reviewed_by'),
    submittedAt: text('submitted_at'),
    reviewedAt: text('reviewed_at'),
    publishedAt: text('published_at'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (table) => [
    uniqueIndex('forum_topic_revisions_topic_no_unique').on(table.topicId, table.revisionNo),
    uniqueIndex('forum_topic_revisions_one_pending')
      .on(table.topicId)
      .where(sql`status = 'pending'`),
    uniqueIndex('forum_topic_revisions_one_published')
      .on(table.topicId)
      .where(sql`status = 'published'`),
    index('idx_forum_topic_revisions_status').on(table.status, table.submittedAt),
    index('idx_forum_topic_revisions_topic').on(table.topicId, table.revisionNo),
  ],
);

export const forumReplies = sqliteTable(
  'forum_replies',
  {
    id: text('id').primaryKey(),
    topicId: text('topic_id')
      .notNull()
      .references(() => forumTopics.id, { onDelete: 'cascade' }),
    parentReplyId: text('parent_reply_id').references((): AnySQLiteColumn => forumReplies.id, {
      onDelete: 'set null',
    }),
    authorId: text('author_id'),
    authorName: text('author_name').notNull().default(''),
    bodyMd: text('body_md').notNull(),
    status: text('status').notNull().default('published'),
    reactionCount: integer('reaction_count').notNull().default(0),
    deletedAt: text('deleted_at'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (table) => [
    index('idx_forum_replies_topic').on(table.topicId, table.status, table.createdAt),
    index('idx_forum_replies_parent').on(table.parentReplyId),
    index('idx_forum_replies_author').on(table.authorId, table.createdAt),
  ],
);

export const forumReactions = sqliteTable(
  'forum_reactions',
  {
    id: text('id').primaryKey(),
    userId: text('user_id').notNull(),
    targetType: text('target_type').notNull(),
    targetId: text('target_id').notNull(),
    kind: text('kind').notNull().default('like'),
    createdAt: createdAt(),
  },
  (table) => [
    uniqueIndex('forum_reactions_target_unique').on(
      table.userId,
      table.targetType,
      table.targetId,
      table.kind,
    ),
    index('idx_forum_reactions_target').on(table.targetType, table.targetId, table.kind),
  ],
);

export const forumReports = sqliteTable(
  'forum_reports',
  {
    id: text('id').primaryKey(),
    reporterId: text('reporter_id'),
    targetType: text('target_type').notNull(),
    targetId: text('target_id').notNull(),
    reason: text('reason').notNull(),
    status: text('status').notNull().default('open'),
    resolution: text('resolution'),
    handledBy: text('handled_by'),
    handledAt: text('handled_at'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (table) => [
    uniqueIndex('forum_reports_one_open')
      .on(table.reporterId, table.targetType, table.targetId)
      .where(sql`status = 'open'`),
    index('idx_forum_reports_status').on(table.status, table.createdAt),
    index('idx_forum_reports_target').on(table.targetType, table.targetId),
  ],
);

export const forumMediaRefs = sqliteTable(
  'forum_media_refs',
  {
    id: text('id').primaryKey(),
    topicId: text('topic_id').references(() => forumTopics.id, { onDelete: 'set null' }),
    revisionId: text('revision_id').references(() => forumTopicRevisions.id, {
      onDelete: 'set null',
    }),
    uploaderId: text('uploader_id'),
    kind: text('kind').notNull().default('file'),
    storageKey: text('storage_key').notNull(),
    mimeType: text('mime_type').notNull().default(''),
    byteSize: integer('byte_size').notNull().default(0),
    sha256: text('sha256').notNull().default(''),
    width: integer('width'),
    height: integer('height'),
    status: text('status').notNull().default('staged'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    uniqueIndex('forum_media_refs_storage_key_unique').on(table.storageKey),
    index('idx_forum_media_refs_revision').on(table.revisionId, table.status),
    index('idx_forum_media_refs_topic').on(table.topicId, table.status),
  ],
);

export const forumModerationEvents = sqliteTable(
  'forum_moderation_events',
  {
    id: text('id').primaryKey(),
    actorId: text('actor_id'),
    /** 操作者昵称快照；用户被删除后 actor_id 置空，但审计仍可追溯。 */
    actorName: text('actor_name').notNull().default(''),
    action: text('action').notNull(),
    targetType: text('target_type').notNull(),
    targetId: text('target_id').notNull(),
    fromStatus: text('from_status'),
    toStatus: text('to_status'),
    reason: text('reason').notNull().default(''),
    metadataJson: text('metadata_json').notNull().default('{}'),
    createdAt: createdAt(),
  },
  (table) => [
    index('idx_forum_moderation_events_target').on(table.targetType, table.targetId, table.createdAt),
    index('idx_forum_moderation_events_actor').on(table.actorId, table.createdAt),
  ],
);

export const forumRoleAssignments = sqliteTable(
  'forum_role_assignments',
  {
    userId: text('user_id').notNull(),
    role: text('role').notNull(),
    grantedBy: text('granted_by'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.role] }),
    index('idx_forum_role_assignments_role').on(table.role, table.userId),
  ],
);

/**
 * TAN-11213：账号接力 Profile。
 * 原生 CLI + Profile 目录隔离；本表刻意不包含任何 token / apiKey 字段，
 * 登录态永远留在 profile_dir 内由原生 CLI 自行维护。
 */
export const agentAccountProfiles = sqliteTable(
  'agent_account_profiles',
  {
    id: text('id').primaryKey(),
    teamId: text('team_id').notNull(),
    agentId: text('agent_id').notNull(),
    provider: text('provider').notNull(),
    label: text('label').notNull(),
    profileDir: text('profile_dir').notNull(),
    sessionShareMode: text('session_share_mode').notNull().default('isolated'),
    billingType: text('billing_type').notNull().default('subscription'),
    priority: integer('priority').notNull().default(100),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
    state: text('state').notNull().default('healthy'),
    cooldownUntil: text('cooldown_until'),
    lastFaultCode: text('last_fault_code'),
    lastErrorSummary: text('last_error_summary'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    index('idx_agent_account_profiles_team').on(table.teamId, table.priority),
    index('idx_agent_account_profiles_agent').on(table.agentId),
    index('idx_agent_account_profiles_provider').on(table.provider, table.enabled, table.state),
    uniqueIndex('idx_agent_account_profiles_profile_dir').on(table.profileDir),
  ],
);

export type AgentAccountProfileRow = typeof agentAccountProfiles.$inferSelect;

/**
 * TAN-11213：团队 / 项目级接力链策略。
 * candidates 与 allowed_error_codes 以 JSON 文本落库（沿用仓库无 JSONB 的约定）。
 */
export const relayPolicies = sqliteTable(
  'relay_policies',
  {
    id: text('id').primaryKey(),
    teamId: text('team_id'),
    projectId: text('project_id'),
    orderingStrategy: text('ordering_strategy').notNull().default('cross-tool-first'),
    candidatesJson: text('candidates_json').notNull().default('[]'),
    maxConcurrentPerVendor: integer('max_concurrent_per_vendor').notNull().default(1),
    allowedErrorCodesJson: text('allowed_error_codes_json')
      .notNull()
      .default('["quota-exhausted","rate-limited"]'),
    maxRelaysPerTask: integer('max_relays_per_task').notNull().default(3),
    enabled: integer('enabled', { mode: 'boolean' }).notNull().default(true),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    index('idx_relay_policies_team').on(table.teamId),
    index('idx_relay_policies_project').on(table.projectId),
  ],
);

export type RelayPolicyRow = typeof relayPolicies.$inferSelect;

/**
 * TAN-11265：Daxe Studio 项目配置表（关联 Daxe projectId、工作区路径、项目类型与 .daxe 配置摘要）。
 * 严禁存明文密钥；与 drizzle/0103_studio_runtime.sql 一一对应。
 */
export const studioProjects = sqliteTable(
  'studio_projects',
  {
    id: text('id').primaryKey(),
    projectId: text('project_id').references(() => projects.id, { onDelete: 'set null' }),
    teamId: text('team_id'),
    name: text('name').notNull(),
    slug: text('slug'),
    workspacePath: text('workspace_path').notNull(),
    projectType: text('project_type').notNull().default('web'),
    previewKind: text('preview_kind').notNull().default('web'),
    adapterId: text('adapter_id').notNull().default('vite-web'),
    configSummaryJson: text('config_summary_json').notNull().default('{}'),
    configHash: text('config_hash'),
    lastOpenedAt: text('last_opened_at'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (table) => [
    uniqueIndex('studio_projects_workspace_path_unique').on(table.workspacePath),
    index('idx_studio_projects_project').on(table.projectId),
    index('idx_studio_projects_team').on(table.teamId, table.updatedAt),
    index('idx_studio_projects_type').on(table.projectType, table.updatedAt),
  ],
);

export type StudioProjectRow = typeof studioProjects.$inferSelect;

/**
 * TAN-11265：Daxe Studio 运行会话表（记录服务实例、worktree、阶段、端口、代理端口、PID 与活跃时间）。
 */
export const studioSessions = sqliteTable(
  'studio_sessions',
  {
    id: text('id').primaryKey(),
    studioProjectId: text('studio_project_id')
      .notNull()
      .references(() => studioProjects.id, { onDelete: 'cascade' }),
    projectId: text('project_id').references(() => projects.id, { onDelete: 'set null' }),
    teamId: text('team_id'),
    serviceId: text('service_id').notNull().default('web'),
    adapterId: text('adapter_id').notNull().default('vite-web'),
    worktreeId: text('worktree_id'),
    targetDeviceId: text('target_device_id').notNull().default('local'),
    phase: text('phase').notNull().default('idle'),
    upstreamPort: integer('upstream_port'),
    proxyPort: integer('proxy_port'),
    previewUrl: text('preview_url'),
    sessionNonce: text('session_nonce').notNull(),
    pid: integer('pid'),
    lastError: text('last_error'),
    startedAt: text('started_at'),
    stoppedAt: text('stopped_at'),
    lastActiveAt: text('last_active_at').notNull().default(now),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (table) => [
    index('idx_studio_sessions_project').on(table.studioProjectId, table.serviceId, table.updatedAt),
    index('idx_studio_sessions_team').on(table.teamId, table.phase, table.lastActiveAt),
    index('idx_studio_sessions_phase').on(table.phase, table.lastActiveAt),
  ],
);

export type StudioSessionRow = typeof studioSessions.$inferSelect;

/**
 * TAN-11271：Daxe Studio 用户模板市场表（内置覆盖禁用 / ZIP 上传 / 项目导出 / Git 仓库 / 远程市场源）。
 * manifest_json 保存完整 TemplateManifest；其余列用于筛选/排序/权限与版本索引。与 drizzle/0105_studio_templates.sql 一一对应。
 */
export const studioTemplates = sqliteTable(
  'studio_templates',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    version: text('version').notNull().default('1.0.0'),
    projectType: text('project_type').notNull().default('web'),
    platformsJson: text('platforms_json').notNull().default('["web"]'),
    adapter: text('adapter').notNull().default('vite-web'),
    previewKind: text('preview_kind').notNull().default('web'),
    sourceType: text('source_type').notNull().default('upload_zip'),
    visibility: text('visibility').notNull().default('private'),
    status: text('status').notNull().default('published'),
    category: text('category'),
    tagsJson: text('tags_json').notNull().default('[]'),
    authorJson: text('author_json'),
    license: text('license'),
    homepage: text('homepage'),
    previewImage: text('preview_image'),
    supportsDesignPreset: integer('supports_design_preset').notNull().default(1),
    defaultDesignPresetId: text('default_design_preset_id'),
    variablesJson: text('variables_json').notNull().default('[]'),
    filesRoot: text('files_root').notNull().default('files'),
    ignorePatternsJson: text('ignore_patterns_json').notNull().default('[]'),
    postScaffoldCommandsJson: text('post_scaffold_commands_json').notNull().default('[]'),
    declarationsJson: text('declarations_json').notNull().default('{}'),
    minNodeVersion: text('min_node_version'),
    manifestJson: text('manifest_json').notNull(),
    ownerId: text('owner_id'),
    teamId: text('team_id'),
    registryId: text('registry_id'),
    externalId: text('external_id'),
    usageCount: integer('usage_count').notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    revision: integer('revision').notNull().default(1),
  },
  (table) => [
    index('idx_studio_templates_owner').on(table.ownerId, table.updatedAt),
    index('idx_studio_templates_team').on(table.teamId, table.updatedAt),
    index('idx_studio_templates_type').on(table.projectType, table.visibility, table.updatedAt),
    index('idx_studio_templates_source').on(table.sourceType, table.updatedAt),
    index('idx_studio_templates_usage').on(table.usageCount, table.updatedAt),
    index('idx_studio_templates_registry').on(table.registryId, table.externalId),
  ],
);

export type StudioTemplateRow = typeof studioTemplates.$inferSelect;

/** TAN-11271：模板版本历史表（SemVer + 来源描述 + 归档快照指针）。 */
export const studioTemplateVersions = sqliteTable(
  'studio_template_versions',
  {
    id: text('id').primaryKey(),
    templateId: text('template_id')
      .notNull()
      .references(() => studioTemplates.id, { onDelete: 'cascade' }),
    version: text('version').notNull(),
    changelog: text('changelog'),
    sourceType: text('source_type').notNull(),
    sourceJson: text('source_json').notNull(),
    manifestJson: text('manifest_json').notNull(),
    archiveId: text('archive_id'),
    sha256: text('sha256'),
    sizeBytes: integer('size_bytes'),
    fileCount: integer('file_count'),
    createdBy: text('created_by'),
    publishedAt: text('published_at').notNull().default(now),
    createdAt: createdAt(),
  },
  (table) => [
    uniqueIndex('studio_template_versions_template_version_unique').on(
      table.templateId,
      table.version,
    ),
    index('idx_studio_template_versions_template').on(table.templateId, table.publishedAt),
  ],
);

export type StudioTemplateVersionRow = typeof studioTemplateVersions.$inferSelect;

/** TAN-11271：远程模板市场源订阅表（兼容 shadcn-style registry.json）。 */
export const studioTemplateRegistries = sqliteTable(
  'studio_template_registries',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    url: text('url').notNull(),
    description: text('description'),
    homepage: text('homepage'),
    visibility: text('visibility').notNull().default('private'),
    ownerId: text('owner_id'),
    teamId: text('team_id'),
    enabled: integer('enabled').notNull().default(1),
    lastSyncedAt: text('last_synced_at'),
    lastSyncStatus: text('last_sync_status'),
    lastSyncError: text('last_sync_error'),
    templateCount: integer('template_count').notNull().default(0),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    index('idx_studio_template_registries_owner').on(table.ownerId, table.updatedAt),
    index('idx_studio_template_registries_team').on(table.teamId, table.updatedAt),
  ],
);

export type StudioTemplateRegistryRow = typeof studioTemplateRegistries.$inferSelect;

/** TAN-11271：用户/团队自定义 DESIGN.md 视觉风格预设表。 */
export const studioDesignPresets = sqliteTable(
  'studio_design_presets',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    description: text('description').notNull().default(''),
    category: text('category').notNull().default('custom'),
    tagsJson: text('tags_json').notNull().default('[]'),
    themeMode: text('theme_mode').notNull().default('both'),
    sourceType: text('source_type').notNull().default('custom'),
    visibility: text('visibility').notNull().default('private'),
    paletteJson: text('palette_json').notNull(),
    typographyJson: text('typography_json').notNull(),
    previewSwatchesJson: text('preview_swatches_json').notNull().default('[]'),
    designMarkdown: text('design_markdown').notNull(),
    tailwindThemeCss: text('tailwind_theme_css'),
    author: text('author'),
    version: text('version').notNull().default('1.0.0'),
    ownerId: text('owner_id'),
    teamId: text('team_id'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (table) => [
    index('idx_studio_design_presets_owner').on(table.ownerId, table.updatedAt),
    index('idx_studio_design_presets_team').on(table.teamId, table.updatedAt),
    index('idx_studio_design_presets_visibility').on(table.visibility, table.updatedAt),
  ],
);

export type StudioDesignPresetRow = typeof studioDesignPresets.$inferSelect;

/**
 * TAN-11268：Daxe Studio 页面元素多点批注队列表（与 drizzle/0104_studio_annotations.sql 对应）。
 */
export const studioAnnotations = sqliteTable(
  'studio_annotations',
  {
    id: text('id').primaryKey(),
    studioProjectId: text('studio_project_id')
      .notNull()
      .references(() => studioProjects.id, { onDelete: 'cascade' }),
    projectId: text('project_id').references(() => projects.id, { onDelete: 'set null' }),
    teamId: text('team_id'),
    sessionId: text('session_id'),
    route: text('route').notNull().default('/'),
    status: text('status').notNull().default('pending'),
    severity: text('severity').notNull().default('issue'),
    comment: text('comment').notNull(),
    resolutionNote: text('resolution_note'),
    elementJson: text('element_json').notNull(),
    screenshotAssetId: text('screenshot_asset_id'),
    authorType: text('author_type').notNull().default('user'),
    authorId: text('author_id'),
    resolvedBy: text('resolved_by'),
    resolvedAt: text('resolved_at'),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
    version: version(),
  },
  (table) => [
    index('idx_studio_annotations_project').on(table.studioProjectId, table.status, table.updatedAt),
    index('idx_studio_annotations_route').on(table.studioProjectId, table.route, table.createdAt),
    index('idx_studio_annotations_team').on(table.teamId, table.status, table.updatedAt),
  ],
);

export type StudioAnnotationRow = typeof studioAnnotations.$inferSelect;

/**
 * 每日独立活跃用户流水表（与 drizzle/0106_user_daily_activity.sql 对应）。
 */
export const userDailyActivity = sqliteTable(
  'user_daily_activity',
  {
    userId: text('user_id').notNull(),
    dayKey: text('day_key').notNull(),
    firstSeenAt: text('first_seen_at').notNull(),
    lastSeenAt: text('last_seen_at').notNull(),
    sources: text('sources').notNull().default('session'),
  },
  (table) => [
    primaryKey({ columns: [table.userId, table.dayKey] }),
    index('idx_user_daily_activity_day').on(table.dayKey, table.userId),
  ],
);

export type UserDailyActivityRow = typeof userDailyActivity.$inferSelect;
