import { z } from 'zod';

export const InitiativeStateSchema = z.enum(['planned', 'in_progress', 'completed', 'canceled']);
export const InitiativeVisibilitySchema = z.enum(['workspace', 'teams']);

const Id = z.string().trim().min(1).max(128);
const IsoDate = z.string().datetime({ offset: true }).nullable();

export const CreateInitiativeSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    description: z.string().max(10_000).optional(),
    ownerId: Id.nullable().optional(),
    state: InitiativeStateSchema.optional(),
    /** workspace=工作区可见；teams=仅指定团队可见。 */
    visibility: InitiativeVisibilitySchema.optional(),
    parentId: Id.nullable().optional(),
    projectIds: z.array(Id).max(200).optional(),
    teamIds: z.array(Id).max(50).optional(),
    startAt: IsoDate.optional(),
    targetAt: IsoDate.optional(),
  })
  .strict();

export const UpdateInitiativeSchema = z
  .object({
    version: z.number().int().min(1),
    name: z.string().trim().min(1).max(120).optional(),
    description: z.string().max(10_000).nullable().optional(),
    ownerId: Id.nullable().optional(),
    state: InitiativeStateSchema.optional(),
    visibility: InitiativeVisibilitySchema.optional(),
    parentId: Id.nullable().optional(),
    projectIds: z.array(Id).max(200).optional(),
    teamIds: z.array(Id).max(50).optional(),
    startAt: IsoDate.optional(),
    targetAt: IsoDate.optional(),
    /** true=归档（保留历史）；false=恢复。 */
    archived: z.boolean().optional(),
  })
  .strict();

export type CreateInitiativeInput = z.infer<typeof CreateInitiativeSchema>;
export type UpdateInitiativeInput = z.infer<typeof UpdateInitiativeSchema>;

export interface InitiativeProjectView {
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

/** 聚合口径：可见项目内、非 canceled 事项按 done / total 加权，实时计算。 */
export interface InitiativeProgress {
  issueCounts: { total: number; done: number; canceled: number };
  progressPercent: number;
  projectCount: number;
  completedProjectCount: number;
  /** 含子计划的项目数；用于层级组合展示。 */
  totalProjectCount: number;
  formula: 'done / (done + open)';
}

export interface InitiativeView {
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
  projects: InitiativeProjectView[];
  progress: InitiativeProgress;
}
