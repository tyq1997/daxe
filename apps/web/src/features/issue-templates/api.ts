import type {
  IssueTemplate,
  IssueTemplateApplication,
  IssueTemplateValues,
  TeamTemplatePolicy,
  TemplateCustomField,
  TemplateWarning,
} from '@daex/core/issue-templates-pure';
import { createApiClient, type ApiClient } from '../../lib/api.ts';
import { ACCESS_TOKEN_KEY, createSharedTokenStorage } from '../auth/session.ts';
import { labelTeamHeaders } from '../labels/team-auth.ts';

export interface IssueTemplateView extends IssueTemplate {
  source: 'team' | 'workspace' | 'inherited';
}

export interface IssueTemplateMutationResult {
  template: IssueTemplateView;
  warnings: TemplateWarning[];
}

export interface CreateIssueTemplatePayload {
  name: string;
  description?: string | null;
  teamId?: string | null;
  values?: IssueTemplateValues;
  customFields?: TemplateCustomField[];
  isActive?: boolean;
  isDefault?: boolean;
}

export interface UpdateIssueTemplatePayload {
  version: number;
  name?: string;
  description?: string | null;
  values?: IssueTemplateValues;
  customFields?: TemplateCustomField[];
  isActive?: boolean;
  isDefault?: boolean;
}

export interface CopyIssueTemplatePayload {
  name: string;
  teamId?: string | null;
  description?: string | null;
}

export interface ApplyIssueTemplatePayload {
  teamId: string;
  projectContext?: Partial<IssueTemplateValues> & { teamId?: string };
  current?: Partial<IssueTemplateValues> & { teamId?: string };
  editedFields?: string[];
}

export interface IssueTemplatesApi {
  list(teamId: string | null, includeInactive?: boolean): Promise<IssueTemplateView[]>;
  getDefault(teamId: string): Promise<IssueTemplateView | null>;
  create(payload: CreateIssueTemplatePayload, contextTeamId?: string): Promise<IssueTemplateMutationResult>;
  update(id: string, payload: UpdateIssueTemplatePayload, teamId?: string | null): Promise<IssueTemplateMutationResult>;
  copy(id: string, payload: CopyIssueTemplatePayload, teamId?: string | null): Promise<IssueTemplateMutationResult>;
  deactivate(id: string, version: number, teamId?: string | null): Promise<IssueTemplateMutationResult>;
  setDefault(id: string, version: number, teamId?: string | null): Promise<IssueTemplateMutationResult>;
  apply(id: string, payload: ApplyIssueTemplatePayload): Promise<IssueTemplateApplication>;
  policy(teamId: string): Promise<TeamTemplatePolicy>;
  updatePolicy(teamId: string, policy: TeamTemplatePolicy): Promise<TeamTemplatePolicy>;
  archiveField(teamId: string, key: string, payload: { replacedBy?: string; reason?: string }): Promise<TeamTemplatePolicy>;
  restoreField(teamId: string, key: string): Promise<TeamTemplatePolicy>;
}

export interface IssueTemplatesApiOptions {
  client?: ApiClient;
  teamHeaders?: (teamId?: string | null) => Record<string, string>;
}

function defaultClient(): ApiClient {
  return createApiClient({
    bearerToken: () => createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY),
  });
}

/** TAN-11012：事项模板 API；云端 JWT 需带 x-daex-team，桌面静态令牌由客户端自动注入。 */
export function createIssueTemplatesApi(options: IssueTemplatesApiOptions = {}): IssueTemplatesApi {
  const client = options.client ?? defaultClient();
  const headers = options.teamHeaders ?? labelTeamHeaders;
  return {
    async list(teamId, includeInactive = false) {
      const response = await client.get<{ items?: IssueTemplateView[] }>('/api/issue-templates', {
        query: {
          ...(teamId ? { teamId } : {}),
          ...(includeInactive ? { includeInactive: true } : {}),
        },
        headers: headers(teamId),
      });
      return response.items ?? [];
    },
    async getDefault(teamId) {
      const response = await client.get<{ item?: IssueTemplateView | null }>(
        '/api/issue-templates/default',
        { query: { teamId }, headers: headers(teamId) },
      );
      return response.item ?? null;
    },
    async create(payload, contextTeamId) {
      return client.post<IssueTemplateMutationResult>('/api/issue-templates', payload, {
        headers: headers(contextTeamId ?? payload.teamId ?? undefined),
      });
    },
    async update(id, payload, teamId) {
      return client.patch<IssueTemplateMutationResult>(
        `/api/issue-templates/${encodeURIComponent(id)}`,
        payload,
        { headers: headers(teamId ?? undefined) },
      );
    },
    async copy(id, payload, teamId) {
      return client.post<IssueTemplateMutationResult>(
        `/api/issue-templates/${encodeURIComponent(id)}/copy`,
        payload,
        { headers: headers(teamId ?? payload.teamId ?? undefined) },
      );
    },
    async deactivate(id, version, teamId) {
      return client.post<IssueTemplateMutationResult>(
        `/api/issue-templates/${encodeURIComponent(id)}/deactivate`,
        { version },
        { headers: headers(teamId ?? undefined) },
      );
    },
    async setDefault(id, version, teamId) {
      return client.post<IssueTemplateMutationResult>(
        `/api/issue-templates/${encodeURIComponent(id)}/default`,
        { version },
        { headers: headers(teamId ?? undefined) },
      );
    },
    async apply(id, payload) {
      return client.post<IssueTemplateApplication>(
        `/api/issue-templates/${encodeURIComponent(id)}/apply`,
        payload,
        { headers: headers(payload.teamId) },
      );
    },
    async policy(teamId) {
      const response = await client.get<{ policy: TeamTemplatePolicy }>(
        `/api/teams/${encodeURIComponent(teamId)}/template-policy`,
        { headers: headers(teamId) },
      );
      return response.policy;
    },
    async updatePolicy(teamId, policy) {
      const response = await client.put<{ policy: TeamTemplatePolicy }>(
        `/api/teams/${encodeURIComponent(teamId)}/template-policy`,
        policy,
        { headers: headers(teamId) },
      );
      return response.policy;
    },
    async archiveField(teamId, key, payload) {
      const response = await client.post<{ policy: TeamTemplatePolicy }>(
        `/api/teams/${encodeURIComponent(teamId)}/template-fields/${encodeURIComponent(key)}/archive`,
        payload,
        { headers: headers(teamId) },
      );
      return response.policy;
    },
    async restoreField(teamId, key) {
      const response = await client.post<{ policy: TeamTemplatePolicy }>(
        `/api/teams/${encodeURIComponent(teamId)}/template-fields/${encodeURIComponent(key)}/restore`,
        {},
        { headers: headers(teamId) },
      );
      return response.policy;
    },
  };
}
