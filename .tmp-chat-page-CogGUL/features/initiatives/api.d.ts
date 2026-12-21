import { type ApiClient } from '../../lib/api.ts';
export interface InitiativeProjectDto {
    id: string;
    name: string;
    state: string;
    health: string;
    leadId: string | null;
    teamIds: string[];
    issueCounts: {
        total: number;
        done: number;
        canceled: number;
    };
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
        issueCounts: {
            total: number;
            done: number;
            canceled: number;
        };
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
export declare class InitiativesApi {
    private readonly client;
    constructor(client?: ApiClient);
    list(options?: {
        includeArchived?: boolean;
        parentId?: string | null;
        teamId?: string;
    }): Promise<InitiativeDto[]>;
    detail(id: string): Promise<InitiativeDto>;
    create(input: CreateInitiativeBody): Promise<InitiativeDto>;
    update(id: string, input: UpdateInitiativeBody): Promise<InitiativeDto>;
    archive(id: string, version: number, archived: boolean): Promise<InitiativeDto>;
}
