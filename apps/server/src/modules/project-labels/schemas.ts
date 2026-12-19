import { z } from 'zod';

/** 颜色只接受 #RRGGBB，与事项标签保持一致。 */
export const ProjectLabelColorSchema = z
  .string()
  .regex(/^#[0-9a-fA-F]{6}$/, '颜色需为 #RRGGBB')
  .transform((value) => value.toLowerCase());

export const CreateProjectLabelSchema = z
  .object({
    name: z.string().trim().min(1).max(60),
    color: ProjectLabelColorSchema.optional(),
    description: z.string().max(1000).nullable().optional(),
    /** 留空 = 工作区标签（所有项目可选）；指定 = 仅归属该团队的项目可选。 */
    teamId: z.string().trim().min(1).max(128).nullable().optional(),
  })
  .strict();

export const UpdateProjectLabelSchema = z
  .object({
    version: z.number().int().min(1),
    name: z.string().trim().min(1).max(60).optional(),
    color: ProjectLabelColorSchema.optional(),
    description: z.string().max(1000).nullable().optional(),
    /** 停用后不再出现在可选列表，但已关联项目仍保留。 */
    isActive: z.boolean().optional(),
  })
  .strict();

export const ListProjectLabelsQuerySchema = z
  .object({
    teamId: z.string().trim().min(1).max(128).optional(),
    projectId: z.string().trim().min(1).max(128).optional(),
    /** 默认只返回启用标签；管理界面可传 true 查看全部。 */
    includeInactive: z.enum(['true', 'false']).optional(),
    query: z.string().trim().max(120).optional(),
  })
  .strict();

export const DeleteProjectLabelQuerySchema = z
  .object({
    /** 标签已有关联项目时必须显式确认，避免误删。 */
    confirm: z.enum(['true', 'false']).optional(),
  })
  .strict();

export const SetProjectLabelsSchema = z
  .object({
    labelIds: z.array(z.string().trim().min(1).max(128)).max(50),
  })
  .strict();

export const DEFAULT_PROJECT_LABEL_COLOR = '#6B6B72';

export interface ProjectLabelView {
  id: string;
  name: string;
  color: string;
  description: string | null;
  teamId: string | null;
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
  version: number;
  /** 关联项目数量，删除前可判断影响面。 */
  projectCount: number;
}

export interface AffectedProjectView {
  id: string;
  name: string;
  slug: string;
}

/** 删除预览：items 只含可见项目；requiresConfirm 按全量关联判断，不泄露隐藏项目。 */
export interface ProjectLabelDeletePreview {
  items: AffectedProjectView[];
  requiresConfirm: boolean;
}

export interface DeleteProjectLabelResult {
  id: string;
  removedLinks: number;
}

export type ProjectLabelErrorCode =
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'VALIDATION'
  | 'FORBIDDEN';

export class ProjectLabelServiceError extends Error {
  readonly code: ProjectLabelErrorCode;
  readonly details?: unknown;

  constructor(code: ProjectLabelErrorCode, message: string, details?: unknown) {
    super(message);
    this.name = 'ProjectLabelServiceError';
    this.code = code;
    this.details = details;
  }
}

export type CreateProjectLabelInput = z.infer<typeof CreateProjectLabelSchema>;
export type UpdateProjectLabelInput = z.infer<typeof UpdateProjectLabelSchema>;
export type ListProjectLabelsQuery = z.infer<typeof ListProjectLabelsQuerySchema>;
