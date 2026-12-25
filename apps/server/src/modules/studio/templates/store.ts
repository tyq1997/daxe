import type { DbHandle } from '../../../db/client.ts';

type Sqlite = DbHandle['sqlite'];

export interface TemplateRow {
  id: string;
  name: string;
  description: string;
  version: string;
  project_type: string;
  platforms_json: string;
  adapter: string;
  preview_kind: string;
  source_type: string;
  visibility: string;
  status: string;
  category: string | null;
  tags_json: string;
  author_json: string | null;
  license: string | null;
  homepage: string | null;
  preview_image: string | null;
  supports_design_preset: number;
  default_design_preset_id: string | null;
  variables_json: string;
  files_root: string;
  ignore_patterns_json: string;
  post_scaffold_commands_json: string;
  declarations_json: string;
  min_node_version: string | null;
  manifest_json: string;
  owner_id: string | null;
  team_id: string | null;
  registry_id: string | null;
  external_id: string | null;
  usage_count: number;
  created_at: string;
  updated_at: string;
  revision: number;
}

export interface TemplateVersionRow {
  id: string;
  template_id: string;
  version: string;
  changelog: string | null;
  source_type: string;
  source_json: string;
  manifest_json: string;
  archive_id: string | null;
  sha256: string | null;
  size_bytes: number | null;
  file_count: number | null;
  created_by: string | null;
  published_at: string;
  created_at: string;
}

export interface RegistryRow {
  id: string;
  name: string;
  url: string;
  description: string | null;
  homepage: string | null;
  visibility: string;
  owner_id: string | null;
  team_id: string | null;
  enabled: number;
  last_synced_at: string | null;
  last_sync_status: string | null;
  last_sync_error: string | null;
  template_count: number;
  created_at: string;
  updated_at: string;
}

export interface DesignPresetRow {
  id: string;
  name: string;
  description: string;
  category: string;
  tags_json: string;
  theme_mode: string;
  source_type: string;
  visibility: string;
  palette_json: string;
  typography_json: string;
  preview_swatches_json: string;
  design_markdown: string;
  tailwind_theme_css: string | null;
  author: string | null;
  version: string;
  owner_id: string | null;
  team_id: string | null;
  created_at: string;
  updated_at: string;
}

export function studioTemplateNow(): string {
  return new Date().toISOString();
}

const TEMPLATE_COLUMNS: ReadonlySet<string> = new Set([
  'name',
  'description',
  'version',
  'project_type',
  'platforms_json',
  'adapter',
  'preview_kind',
  'source_type',
  'visibility',
  'status',
  'category',
  'tags_json',
  'author_json',
  'license',
  'homepage',
  'preview_image',
  'supports_design_preset',
  'default_design_preset_id',
  'variables_json',
  'files_root',
  'ignore_patterns_json',
  'post_scaffold_commands_json',
  'declarations_json',
  'min_node_version',
  'manifest_json',
  'owner_id',
  'team_id',
  'registry_id',
  'external_id',
  'usage_count',
]);

const REGISTRY_COLUMNS: ReadonlySet<string> = new Set([
  'name',
  'url',
  'description',
  'homepage',
  'visibility',
  'owner_id',
  'team_id',
  'enabled',
  'last_synced_at',
  'last_sync_status',
  'last_sync_error',
  'template_count',
]);

function buildUpdate(
  table: string,
  id: string,
  patch: Record<string, string | number | null>,
  allowed: ReadonlySet<string>,
  options: { bumpRevision?: boolean } = {},
): { sql: string; values: Array<string | number | null> } | null {
  const sets: string[] = [];
  const values: Array<string | number | null> = [];
  for (const [key, value] of Object.entries(patch)) {
    if (!allowed.has(key)) continue;
    sets.push(`${key} = ?`);
    values.push(value);
  }
  if (sets.length === 0) return null;
  sets.push('updated_at = ?');
  values.push(studioTemplateNow());
  if (options.bumpRevision) sets.push('revision = revision + 1');
  return { sql: `UPDATE ${table} SET ${sets.join(', ')} WHERE id = ?`, values: [...values, id] };
}

/** Studio 模板市场 / 版本 / 市场源 / 自定义 DESIGN.md 的 SQLite 数据访问层。 */
export class StudioTemplateStore {
  constructor(private readonly sqlite: Sqlite) {}

  listTemplates(): TemplateRow[] {
    return this.sqlite
      .prepare('SELECT * FROM studio_templates ORDER BY updated_at DESC, id ASC')
      .all() as TemplateRow[];
  }

  getTemplate(id: string): TemplateRow | null {
    const row = this.sqlite.prepare('SELECT * FROM studio_templates WHERE id = ?').get(id) as
      | TemplateRow
      | undefined;
    return row ?? null;
  }

  findTemplateByExternal(registryId: string, externalId: string): TemplateRow | null {
    const row = this.sqlite
      .prepare('SELECT * FROM studio_templates WHERE registry_id = ? AND external_id = ?')
      .get(registryId, externalId) as TemplateRow | undefined;
    return row ?? null;
  }

  insertTemplate(row: TemplateRow): void {
    this.sqlite
      .prepare(
        `INSERT INTO studio_templates (
          id, name, description, version, project_type, platforms_json, adapter, preview_kind,
          source_type, visibility, status, category, tags_json, author_json, license, homepage,
          preview_image, supports_design_preset, default_design_preset_id, variables_json,
          files_root, ignore_patterns_json, post_scaffold_commands_json, declarations_json,
          min_node_version, manifest_json, owner_id, team_id, registry_id, external_id,
          usage_count, created_at, updated_at, revision
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      )
      .run(
        row.id,
        row.name,
        row.description,
        row.version,
        row.project_type,
        row.platforms_json,
        row.adapter,
        row.preview_kind,
        row.source_type,
        row.visibility,
        row.status,
        row.category,
        row.tags_json,
        row.author_json,
        row.license,
        row.homepage,
        row.preview_image,
        row.supports_design_preset,
        row.default_design_preset_id,
        row.variables_json,
        row.files_root,
        row.ignore_patterns_json,
        row.post_scaffold_commands_json,
        row.declarations_json,
        row.min_node_version,
        row.manifest_json,
        row.owner_id,
        row.team_id,
        row.registry_id,
        row.external_id,
        row.usage_count,
        row.created_at,
        row.updated_at,
      );
  }

  updateTemplate(id: string, patch: Record<string, string | number | null>): void {
    const built = buildUpdate('studio_templates', id, patch, TEMPLATE_COLUMNS, { bumpRevision: true });
    if (!built) return;
    this.sqlite.prepare(built.sql).run(...built.values);
  }

  deleteTemplate(id: string): void {
    this.sqlite.prepare('DELETE FROM studio_template_versions WHERE template_id = ?').run(id);
    this.sqlite.prepare('DELETE FROM studio_templates WHERE id = ?').run(id);
  }

  incrementUsage(id: string): void {
    this.sqlite
      .prepare('UPDATE studio_templates SET usage_count = usage_count + 1, updated_at = ? WHERE id = ?')
      .run(studioTemplateNow(), id);
  }

  listVersions(templateId: string): TemplateVersionRow[] {
    return this.sqlite
      .prepare('SELECT * FROM studio_template_versions WHERE template_id = ? ORDER BY published_at DESC, created_at DESC, id DESC')
      .all(templateId) as TemplateVersionRow[];
  }

  getVersion(templateId: string, version: string): TemplateVersionRow | null {
    const row = this.sqlite
      .prepare('SELECT * FROM studio_template_versions WHERE template_id = ? AND version = ?')
      .get(templateId, version) as TemplateVersionRow | undefined;
    return row ?? null;
  }

  getLatestVersion(templateId: string): TemplateVersionRow | null {
    const row = this.sqlite
      .prepare(
        'SELECT * FROM studio_template_versions WHERE template_id = ? ORDER BY published_at DESC, created_at DESC, id DESC LIMIT 1',
      )
      .get(templateId) as TemplateVersionRow | undefined;
    return row ?? null;
  }

  insertVersion(row: TemplateVersionRow): void {
    this.sqlite
      .prepare(
        `INSERT INTO studio_template_versions (
          id, template_id, version, changelog, source_type, source_json, manifest_json,
          archive_id, sha256, size_bytes, file_count, created_by, published_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        row.template_id,
        row.version,
        row.changelog,
        row.source_type,
        row.source_json,
        row.manifest_json,
        row.archive_id,
        row.sha256,
        row.size_bytes,
        row.file_count,
        row.created_by,
        row.published_at,
        row.created_at,
      );
  }

  listRegistries(): RegistryRow[] {
    return this.sqlite
      .prepare('SELECT * FROM studio_template_registries ORDER BY updated_at DESC, id ASC')
      .all() as RegistryRow[];
  }

  getRegistry(id: string): RegistryRow | null {
    const row = this.sqlite
      .prepare('SELECT * FROM studio_template_registries WHERE id = ?')
      .get(id) as RegistryRow | undefined;
    return row ?? null;
  }

  insertRegistry(row: RegistryRow): void {
    this.sqlite
      .prepare(
        `INSERT INTO studio_template_registries (
          id, name, url, description, homepage, visibility, owner_id, team_id, enabled,
          last_synced_at, last_sync_status, last_sync_error, template_count, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        row.name,
        row.url,
        row.description,
        row.homepage,
        row.visibility,
        row.owner_id,
        row.team_id,
        row.enabled,
        row.last_synced_at,
        row.last_sync_status,
        row.last_sync_error,
        row.template_count,
        row.created_at,
        row.updated_at,
      );
  }

  updateRegistry(id: string, patch: Record<string, string | number | null>): void {
    const built = buildUpdate('studio_template_registries', id, patch, REGISTRY_COLUMNS);
    if (!built) return;
    this.sqlite.prepare(built.sql).run(...built.values);
  }

  deleteRegistry(id: string): void {
    this.sqlite.prepare('DELETE FROM studio_template_registries WHERE id = ?').run(id);
  }

  listDesignPresets(): DesignPresetRow[] {
    return this.sqlite
      .prepare('SELECT * FROM studio_design_presets ORDER BY updated_at DESC, id ASC')
      .all() as DesignPresetRow[];
  }

  getDesignPreset(id: string): DesignPresetRow | null {
    const row = this.sqlite
      .prepare('SELECT * FROM studio_design_presets WHERE id = ?')
      .get(id) as DesignPresetRow | undefined;
    return row ?? null;
  }

  insertDesignPreset(row: DesignPresetRow): void {
    this.sqlite
      .prepare(
        `INSERT INTO studio_design_presets (
          id, name, description, category, tags_json, theme_mode, source_type, visibility,
          palette_json, typography_json, preview_swatches_json, design_markdown, tailwind_theme_css,
          author, version, owner_id, team_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        row.id,
        row.name,
        row.description,
        row.category,
        row.tags_json,
        row.theme_mode,
        row.source_type,
        row.visibility,
        row.palette_json,
        row.typography_json,
        row.preview_swatches_json,
        row.design_markdown,
        row.tailwind_theme_css,
        row.author,
        row.version,
        row.owner_id,
        row.team_id,
        row.created_at,
        row.updated_at,
      );
  }

  deleteDesignPreset(id: string): void {
    this.sqlite.prepare('DELETE FROM studio_design_presets WHERE id = ?').run(id);
  }
}

export type TemplateColumnPatch = Record<string, string | number | null>;
