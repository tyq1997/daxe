/**
 * AND-8：可预览的首次导入控制器。
 *
 * 流程：exportLocal（桌面服务变更出口，分页）→ preview（只读，逐条 create/link/
 * update/skip/conflict）→ 用户确认或取消 → apply（服务端幂等）→ 记录 ID 映射。
 * 预览结果保存在内存，取消不发任何写请求；页面刷新后需重新预览。
 */
import type { SyncIdMap } from './id-map.ts';

export type ImportAction = 'create' | 'link' | 'update' | 'skip' | 'conflict' | 'error';

export interface LocalImportItem {
  entityType: 'issue';
  localId: string;
  localVersion: number;
  fields: Record<string, unknown>;
}

export interface ImportExportPage {
  items: LocalImportItem[];
  hasMore: boolean;
  total?: number;
  cursor?: number;
}

export interface ImportPreviewItem {
  entityType: 'issue';
  localId: string;
  localVersion: number;
  action: ImportAction;
  title?: string | null;
  identifier?: string | null;
  cloudId?: string;
  cloudVersion?: number;
  reason?: string;
}

export interface ImportCounts {
  create: number;
  link: number;
  update: number;
  skip: number;
  conflict: number;
  error: number;
}

export interface ImportPreview {
  previewToken: string;
  teamId: string;
  counts: ImportCounts;
  items: ImportPreviewItem[];
}

export interface ImportApplyItem {
  entityType: 'issue';
  localId: string;
  action: ImportAction;
  cloudId?: string;
  identifier?: string;
  version?: number;
  error?: string;
}

export interface ImportApplyResult {
  applied: number;
  created: number;
  linked: number;
  updated: number;
  skipped: number;
  conflict: number;
  results: ImportApplyItem[];
}

export interface FirstImportApi {
  exportLocal(
    teamId: string,
    options?: { offset?: number; limit?: number },
  ): Promise<ImportExportPage>;
  preview(input: {
    clientId: string;
    teamId: string;
    items: LocalImportItem[];
  }): Promise<ImportPreview>;
  apply(input: {
    clientId: string;
    teamId: string;
    items: LocalImportItem[];
    previewToken?: string;
    resolutions?: Record<string, 'local' | 'cloud'>;
  }): Promise<ImportApplyResult>;
}

export interface FirstImportOptions {
  api: FirstImportApi;
  idMap: SyncIdMap;
  clientId: string;
  pageSize?: number;
  maxPages?: number;
}

export class FirstImportController {
  private readonly api: FirstImportApi;
  private readonly idMap: SyncIdMap;
  private readonly clientId: string;
  private readonly pageSize: number;
  private readonly maxPages: number;
  private items: LocalImportItem[] | null = null;
  private pendingPreview: ImportPreview | null = null;
  private teamId: string | null = null;

  constructor(options: FirstImportOptions) {
    this.api = options.api;
    this.idMap = options.idMap;
    this.clientId = options.clientId;
    this.pageSize = options.pageSize ?? 200;
    this.maxPages = options.maxPages ?? 200;
  }

  /** 读取本地导出并请求云端预览；不写云端。 */
  async preview(teamId: string): Promise<ImportPreview> {
    const items: LocalImportItem[] = [];
    let offset = 0;
    for (let page = 0; page < this.maxPages; page += 1) {
      const exported = await this.api.exportLocal(teamId, { offset, limit: this.pageSize });
      items.push(...exported.items);
      if (!exported.hasMore || exported.items.length === 0) break;
      offset += exported.items.length;
    }
    const preview = await this.api.preview({
      clientId: this.clientId,
      teamId,
      items,
    });
    this.items = items;
    this.pendingPreview = preview;
    this.teamId = teamId;
    return preview;
  }

  /** 确认导入；成功后把每条云端 ID 写入本地映射。 */
  async confirm(resolutions?: Record<string, 'local' | 'cloud'>): Promise<ImportApplyResult> {
    if (!this.items || !this.pendingPreview || !this.teamId) {
      throw new Error('请先预览首次导入');
    }
    const result = await this.api.apply({
      clientId: this.clientId,
      teamId: this.teamId,
      items: this.items,
      previewToken: this.pendingPreview.previewToken,
      ...(resolutions ? { resolutions } : {}),
    });
    for (const item of result.results) {
      if (item.cloudId) this.idMap.link('issue', item.localId, item.cloudId);
    }
    this.items = null;
    this.pendingPreview = null;
    this.teamId = null;
    return result;
  }

  /** 取消预览：清空内存，不产生写请求。 */
  cancel(): void {
    this.items = null;
    this.pendingPreview = null;
    this.teamId = null;
  }

  currentPreview(): ImportPreview | null {
    return this.pendingPreview;
  }

  currentItems(): readonly LocalImportItem[] {
    return this.items ?? [];
  }
}
