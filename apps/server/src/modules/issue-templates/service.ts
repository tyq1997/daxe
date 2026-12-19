import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  applyIssueTemplate,
  defaultTeamTemplatePolicy,
  normalizeTeamTemplatePolicy,
  sanitizeTemplateForPolicy,
  templateFieldViolations,
  IssueTemplateSchema,
  IssueTemplateValuesSchema,
  TemplateCustomFieldSchema,
  type IssueTemplateApplication,
  type IssueTemplateValues,
  type TeamTemplatePolicy,
  type TemplateCustomField,
} from '@daex/core/issue-templates';
import type { DbHandle } from '../../db/client.ts';
import {
  IssueTemplateServiceError,
  type ApplyIssueTemplateInput,
  type CopyIssueTemplateInput,
  type CreateIssueTemplateInput,
  type IssueTemplateMutationResult,
  type IssueTemplateView,
  type ListIssueTemplatesQuery,
  type TeamPolicyResult,
  type TeamTemplatePolicyUpdate,
  type UpdateIssueTemplateInput,
} from './schemas.ts';

interface TemplateRow {
  id: string;
  name: string;
  description: string | null;
  team_id: string | null;
  values_json: string;
  custom_fields_json: string;
  is_active: number;
  is_default: number;
  created_by: string;
  created_at: string;
  updated_at: string;
  version: number;
}

function parseJson(raw: string, fallback: unknown): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return fallback;
  }
}

function now(): string {
  return new Date().toISOString();
}

function parseValues(raw: string): IssueTemplateValues {
  const parsed = IssueTemplateValuesSchema.safeParse(parseJson(raw, {}));
  return parsed.success ? parsed.data : {};
}

function parseCustomFields(raw: string): TemplateCustomField[] {
  const parsed = z.array(TemplateCustomFieldSchema).safeParse(parseJson(raw, []));
  return parsed.success ? parsed.data : [];
}

/** TAN-11012：事项模板持久化、团队字段策略、应用/复制与默认值。 */
export class IssueTemplateService {
  private readonly sqlite: DbHandle['sqlite'];

  constructor(handle: DbHandle) {
    this.sqlite = handle.sqlite;
  }

  private requireTeam(teamId: string): void {
    const row = this.sqlite.prepare('SELECT id FROM teams WHERE id = ?').get(teamId) as
      | { id: string }
      | undefined;
    if (!row) throw new IssueTemplateServiceError('NOT_FOUND', `团队不存在：${teamId}`);
  }

  private requireRow(id: string): TemplateRow {
    const row = this.sqlite
      .prepare('SELECT * FROM issue_templates WHERE id = ?')
      .get(id) as TemplateRow | undefined;
    if (!row) throw new IssueTemplateServiceError('NOT_FOUND', `事项模板不存在：${id}`);
    return row;
  }

  private toView(row: TemplateRow, viewTeamId?: string): IssueTemplateView {
    const parsed = IssueTemplateSchema.parse({
      id: row.id,
      name: row.name,
      description: row.description,
      teamId: row.team_id,
      isActive: row.is_active === 1,
      isDefault: row.is_default === 1,
      values: parseValues(row.values_json),
      customFields: parseCustomFields(row.custom_fields_json),
      createdBy: row.created_by,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      version: row.version,
    });
    const source: IssueTemplateView['source'] =
      row.team_id === null ? (viewTeamId ? 'inherited' : 'workspace') : 'team';
    return { ...parsed, source };
  }

  private allRows(): TemplateRow[] {
    return this.sqlite
      .prepare('SELECT * FROM issue_templates')
      .all() as unknown as TemplateRow[];
  }

  private duplicateName(name: string, teamId: string | null, excludeId?: string): void {
    const row = this.sqlite
      .prepare(
        'SELECT id FROM issue_templates WHERE name = ? AND team_id IS ? AND id IS NOT ? LIMIT 1',
      )
      .get(name, teamId, excludeId ?? '') as { id: string } | undefined;
    if (row) {
      throw new IssueTemplateServiceError(
        'CONFLICT',
        teamId ? `团队内已存在同名模板：${name}` : `工作区已存在同名模板：${name}`,
      );
    }
  }

  policyFor(teamId: string): TeamTemplatePolicy {
    this.requireTeam(teamId);
    const row = this.sqlite
      .prepare('SELECT template_field_policy FROM teams WHERE id = ?')
      .get(teamId) as { template_field_policy: string } | undefined;
    if (!row) throw new IssueTemplateServiceError('NOT_FOUND', `团队不存在：${teamId}`);
    return normalizeTeamTemplatePolicy(parseJson(row.template_field_policy, defaultTeamTemplatePolicy()));
  }

  private assertPolicy(input: TeamTemplatePolicyUpdate): TeamTemplatePolicy {
    const policy = normalizeTeamTemplatePolicy(input);
    if (!policy.allowedFields.includes('title')) {
      throw new IssueTemplateServiceError('VALIDATION_ERROR', 'title 是建单必填字段，不能从允许字段中移除');
    }
    if (policy.archivedFields.some((field) => field.key === 'title')) {
      throw new IssueTemplateServiceError('VALIDATION_ERROR', 'title 是建单必填字段，不能归档');
    }
    for (const field of policy.archivedFields) {
      if (field.replacedBy && !policy.allowedFields.includes(field.replacedBy)) {
        throw new IssueTemplateServiceError(
          'VALIDATION_ERROR',
          `替换字段「${field.replacedBy}」必须加入允许字段`,
        );
      }
    }
    return policy;
  }

  private writePolicy(teamId: string, policy: TeamTemplatePolicy): TeamPolicyResult {
    this.requireTeam(teamId);
    this.sqlite
      .prepare('UPDATE teams SET template_field_policy = ?, updated_at = ? WHERE id = ?')
      .run(JSON.stringify(policy), now(), teamId);
    return { teamId, policy };
  }

  updatePolicy(teamId: string, input: TeamTemplatePolicyUpdate): TeamPolicyResult {
    return this.writePolicy(teamId, this.assertPolicy(input));
  }

  archiveField(
    teamId: string,
    key: string,
    input: { replacedBy?: string; reason?: string },
  ): TeamPolicyResult {
    if (key === 'title') {
      throw new IssueTemplateServiceError('VALIDATION_ERROR', 'title 是建单必填字段，不能归档');
    }
    const policy = this.policyFor(teamId);
    if (policy.archivedFields.some((field) => field.key === key)) {
      throw new IssueTemplateServiceError('CONFLICT', `字段「${key}」已归档`);
    }
    const next: TeamTemplatePolicy = {
      allowedFields: policy.allowedFields.filter((field) => field !== key),
      archivedFields: [
        ...policy.archivedFields,
        {
          key,
          ...(input.replacedBy ? { replacedBy: input.replacedBy } : {}),
          ...(input.reason ? { reason: input.reason } : {}),
        },
      ],
    };
    return this.writePolicy(teamId, this.assertPolicy(next));
  }

  restoreField(teamId: string, key: string): TeamPolicyResult {
    const policy = this.policyFor(teamId);
    const archived = policy.archivedFields.find((field) => field.key === key);
    if (!archived) throw new IssueTemplateServiceError('NOT_FOUND', `字段「${key}」未归档`);
    const next: TeamTemplatePolicy = {
      allowedFields: [...new Set([...policy.allowedFields, key])],
      archivedFields: policy.archivedFields.filter((field) => field.key !== key),
    };
    return this.writePolicy(teamId, this.assertPolicy(next));
  }

  private assertTemplateFields(
    teamId: string | null,
    values: IssueTemplateValues,
    customFields: TemplateCustomField[],
  ): void {
    if (!teamId) return; // 工作区模板在应用到具体团队时再按团队策略过滤。
    const policy = this.policyFor(teamId);
    const violations = templateFieldViolations({ values, customFields }, policy);
    if (violations.length > 0) {
      throw new IssueTemplateServiceError(
        'VALIDATION_ERROR',
        `模板包含当前团队不允许或已归档的字段：${violations.map((item) => item.field).join('、')}`,
        { violations },
      );
    }
  }

  private clearDefault(teamId: string | null, excludeId: string): void {
    this.sqlite
      .prepare(
        `UPDATE issue_templates SET is_default = 0, updated_at = ?
         WHERE is_default = 1 AND team_id IS ? AND id <> ?`,
      )
      .run(now(), teamId, excludeId);
  }

  list(query: ListIssueTemplatesQuery = {} as ListIssueTemplatesQuery): IssueTemplateView[] {
    const viewTeamId = query.teamId;
    if (viewTeamId) this.requireTeam(viewTeamId);
    const includeInactive = query.includeInactive ?? false;
    const needle = query.query?.trim().toLowerCase();
    const scope = query.scope ?? 'effective';
    return this.allRows()
      .filter((row) => includeInactive || row.is_active === 1)
      .filter((row) => {
        if (!viewTeamId) return true;
        if (scope === 'team') return row.team_id === viewTeamId;
        if (scope === 'workspace') return row.team_id === null;
        return row.team_id === viewTeamId || row.team_id === null;
      })
      .filter((row) => !needle || row.name.toLowerCase().includes(needle))
      .sort((a, b) => {
        if (a.is_default !== b.is_default) return b.is_default - a.is_default;
        if (a.is_active !== b.is_active) return b.is_active - a.is_active;
        return a.name.localeCompare(b.name);
      })
      .map((row) => this.toView(row, viewTeamId));
  }

  get(id: string, viewTeamId?: string): IssueTemplateView {
    return this.toView(this.requireRow(id), viewTeamId);
  }

  defaultFor(teamId: string): IssueTemplateView | null {
    this.requireTeam(teamId);
    const row = this.sqlite
      .prepare(
        `SELECT * FROM issue_templates
         WHERE is_active = 1 AND is_default = 1 AND (team_id = ? OR team_id IS NULL)
         ORDER BY CASE WHEN team_id = ? THEN 0 ELSE 1 END, updated_at DESC
         LIMIT 1`,
      )
      .get(teamId, teamId) as TemplateRow | undefined;
    return row ? this.toView(row, teamId) : null;
  }

  create(input: CreateIssueTemplateInput, actorId: string): IssueTemplateMutationResult {
    const teamId = input.teamId ?? null;
    if (teamId) this.requireTeam(teamId);
    this.duplicateName(input.name, teamId);
    this.assertTemplateFields(teamId, input.values, input.customFields);
    const id = `itpl-${randomUUID()}`;
    const timestamp = now();
    const insert = this.sqlite.prepare(
      `INSERT INTO issue_templates
       (id, name, description, team_id, values_json, custom_fields_json, is_active, is_default, created_by, created_at, updated_at, version)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
    );
    this.sqlite.transaction(() => {
      if (input.isDefault) this.clearDefault(teamId, id);
      insert.run(
        id,
        input.name,
        input.description ?? null,
        teamId,
        JSON.stringify(input.values),
        JSON.stringify(input.customFields),
        input.isActive ? 1 : 0,
        input.isDefault ? 1 : 0,
        actorId,
        timestamp,
        timestamp,
      );
    })();
    return { template: this.get(id, teamId ?? undefined), warnings: [] };
  }

  update(id: string, input: UpdateIssueTemplateInput, actorId: string): IssueTemplateMutationResult {
    const row = this.requireRow(id);
    if (row.version !== input.version) {
      throw new IssueTemplateServiceError('CONFLICT', '版本冲突，请刷新后重试', {
        expectedVersion: row.version,
      });
    }
    const teamId = row.team_id;
    const name = input.name ?? row.name;
    if (name !== row.name) this.duplicateName(name, teamId, id);
    const values = input.values ?? parseValues(row.values_json);
    const customFields = input.customFields ?? parseCustomFields(row.custom_fields_json);
    this.assertTemplateFields(teamId, values, customFields);
    const isActive = input.isActive ?? row.is_active === 1;
    const isDefault = input.isDefault ?? row.is_default === 1;
    if (isDefault && !isActive) {
      throw new IssueTemplateServiceError('VALIDATION_ERROR', '停用模板不能设为团队默认值');
    }
    this.sqlite.transaction(() => {
      if (isDefault) this.clearDefault(teamId, id);
      const result = this.sqlite
        .prepare(
          `UPDATE issue_templates SET name = ?, description = ?, values_json = ?, custom_fields_json = ?,
           is_active = ?, is_default = ?, updated_at = ?, version = version + 1
           WHERE id = ? AND version = ?`,
        )
        .run(
          name,
          input.description === undefined ? row.description : input.description,
          JSON.stringify(values),
          JSON.stringify(customFields),
          isActive ? 1 : 0,
          isActive ? (isDefault ? 1 : 0) : 0,
          now(),
          id,
          input.version,
        );
      if (result.changes === 0) {
        throw new IssueTemplateServiceError('CONFLICT', '版本冲突，请刷新后重试', {
          expectedVersion: row.version,
        });
      }
    })();
    void actorId; // 操作者写入审计由路由层复用现有团队审计；服务保持无状态。
    return { template: this.get(id, teamId ?? undefined), warnings: [] };
  }

  copy(id: string, input: CopyIssueTemplateInput, actorId: string): IssueTemplateMutationResult {
    const source = this.get(id);
    const targetTeamId = input.teamId === undefined ? source.teamId : input.teamId;
    if (targetTeamId) this.requireTeam(targetTeamId);
    this.duplicateName(input.name, targetTeamId);
    const workspacePolicy: TeamTemplatePolicy = {
      allowedFields: [
        ...defaultTeamTemplatePolicy().allowedFields,
        ...source.customFields.map((field) => field.key),
        ...Object.keys(source.values.customFieldValues ?? {}),
      ],
      archivedFields: [],
    };
    const policy = targetTeamId ? this.policyFor(targetTeamId) : workspacePolicy;
    const sanitized = sanitizeTemplateForPolicy(source, policy);
    const newId = `itpl-${randomUUID()}`;
    const timestamp = now();
    this.sqlite
      .prepare(
        `INSERT INTO issue_templates
         (id, name, description, team_id, values_json, custom_fields_json, is_active, is_default, created_by, created_at, updated_at, version)
         VALUES (?, ?, ?, ?, ?, ?, 1, 0, ?, ?, ?, 1)`,
      )
      .run(
        newId,
        input.name,
        input.description === undefined ? source.description : input.description,
        targetTeamId,
        JSON.stringify(sanitized.values),
        JSON.stringify(sanitized.customFields),
        actorId,
        timestamp,
        timestamp,
      );
    return {
      template: this.get(newId, targetTeamId ?? undefined),
      warnings: sanitized.warnings,
    };
  }

  deactivate(id: string, version: number, actorId: string): IssueTemplateMutationResult {
    return this.update(id, { version, isActive: false, isDefault: false }, actorId);
  }

  setDefault(id: string, version: number, actorId: string): IssueTemplateMutationResult {
    return this.update(id, { version, isActive: true, isDefault: true }, actorId);
  }

  apply(id: string, input: ApplyIssueTemplateInput): IssueTemplateApplication {
    const template = this.get(id);
    if (!template.isActive) {
      throw new IssueTemplateServiceError('VALIDATION_ERROR', '模板已停用，请先启用或复制为新模板', {
        recoverable: true,
        hint: '启用模板或复制到当前团队后可恢复使用。',
      });
    }
    this.requireTeam(input.teamId);
    const policy = this.policyFor(input.teamId);
    return applyIssueTemplate({
      template,
      policy,
      teamId: input.teamId,
      ...(input.projectContext ? { projectContext: input.projectContext } : {}),
      ...(input.current ? { current: input.current } : {}),
      ...(input.editedFields ? { editedFields: input.editedFields } : {}),
    });
  }
}
