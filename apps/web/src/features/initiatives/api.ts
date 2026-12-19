import { createApiClient, type ApiClient } from '../../lib/api.ts';
import { ACCESS_TOKEN_KEY, createSharedTokenStorage } from '../auth/session.ts';

export interface InitiativeProjectDto {
  id: string;
  name: string;
  state: string;
  health: string;
  leadId: string | null;
  teamIds: string[];
  issueCounts: { total: number; done: number; canceled: number };
  progressPercent: number;
  archived: boolean;
}

export interface InitiativeDto {
  id: string;
  name: string;
  description: string | null;
  ownerId: string | null;
  state: string;
  visibility: string;
  parentId: string | null;
  teamIds: string[];
  startAt: string | null;
  targetAt: string | null;
  archivedAt: string | null;
  createdAt: string;
  updatedAt: string;
  version: number;
  childIds: string[];
  projects: InitiativeProjectDto[];
  progress: {
    issueCounts: { total: number; done: number; canceled: number };
    progressPercent: number;
    projectCount: number;
    completedProjectCount: number;
    totalProjectCount: number;
    formula: string;
  };
}

export interface CreateInitiativeBody {
  name: string;
  description?: string;
  ownerId?: string | null;
  state?: string;
  visibility?: string;
  parentId?: string | null;
  projectIds?: string[];
  teamIds?: string[];
  startAt?: string | null;
  targetAt?: string | null;
}

export type UpdateInitiativeBody = Partial<Omit<CreateInitiativeBody, 'name'>> & {
  version: number;
  archived?: boolean;
};

/** TAN-11023：计划组合 API，只走同源 /api/initiatives*。 */
export class InitiativesApi {
  private readonly client: ApiClient;

  constructor(
    client: ApiClient = createApiClient({
      onError: () => {},
      bearerToken: () => createSharedTokenStorage().getItem(ACCESS_TOKEN_KEY),
    }),
  ) {
    this.client = client;
  }

  list(options: { includeArchived?: boolean; parentId?: string | null; teamId?: string } = {}): Promise<InitiativeDto[]> {
    return this.client.get<InitiativeDto[]>('/api/initiatives', {
      query: {
        ...(options.includeArchived ? { includeArchived: '1' } : {}),
        ...(options.parentId ? { parentId: options.parentId } : {}),
        ...(options.teamId ? { teamId: options.teamId } : {}),
      },
    });
  }

  detail(id: string): Promise<InitiativeDto> {
    return this.client.get<InitiativeDto>(`/api/initiatives/${encodeURIComponent(id)}`);
  }

  create(input: CreateInitiativeBody): Promise<InitiativeDto> {
    return this.client.post<InitiativeDto>('/api/initiatives', input);
  }

  update(id: string, input: UpdateInitiativeBody): Promise<InitiativeDto> {
    return this.client.patch<InitiativeDto>(`/api/initiatives/${encodeURIComponent(id)}`, input);
  }

  archive(id: string, version: number, archived: boolean): Promise<InitiativeDto> {
    return this.client.post<InitiativeDto>(`/api/initiatives/${encodeURIComponent(id)}/archive`, {
      version,
      archived,
    });
  }
}
