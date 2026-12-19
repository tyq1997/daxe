import { z } from 'zod';

/** 标签颜色：只接受 #RRGGBB，避免 UI 拿到非法值。 */
export const LabelColorSchema = z
  .string()
  .trim()
  .regex(/^#[0-9a-fA-F]{6}$/, '颜色必须是 #RRGGBB');

export const CreateLabelSchema = z
  .object({
    name: z.string().trim().min(1).max(64),
    color: LabelColorSchema.optional(),
    description: z.string().max(500).optional(),
    teamId: z.string().trim().min(1).max(128).optional(),
    /** TAN-11011：新建即归属标签组；不传则留给迁移/界面自行分组。 */
    groupId: z.string().trim().min(1).max(128).optional(),
  })
  .strict();
export type CreateLabelInput = z.infer<typeof CreateLabelSchema>;

export const UpdateLabelSchema = z
  .object({
    version: z.number().int().min(1),
    name: z.string().trim().min(1).max(64).optional(),
    color: LabelColorSchema.optional(),
    description: z.string().max(500).nullable().optional(),
    /** TAN-11011：把标签移动到另一个组；null 表示取消分组。 */
    groupId: z.string().trim().min(1).max(128).nullable().optional(),
  })
  .strict();
export type UpdateLabelInput = z.infer<typeof UpdateLabelSchema>;

export const ListLabelsQuerySchema = z.object({
  teamId: z.string().trim().min(1).max(128).optional(),
  query: z.string().trim().max(64).optional(),
  groupId: z.string().trim().min(1).max(128).optional(),
  /**
   * TAN-11011：作用域筛选。
   * - all（默认）：不过滤；
   * - team：只返回该团队标签（保持旧行为）；
   * - effective：该团队标签 + 全局继承标签（事项选择器使用）。
   */
  scope: z.enum(['all', 'team', 'effective']).optional(),
});
export type ListLabelsQuery = z.infer<typeof ListLabelsQuerySchema>;

export const MergeLabelSchema = z.object({ targetId: z.string().trim().min(1).max(128) }).strict();

/** issue 关联：整组覆盖（多选 popover 直接提交勾选结果）。 */
export const SetIssueLabelsSchema = z
  .object({
    labelIds: z.array(z.string().trim().min(1).max(128)).max(50),
  })
  .strict();

export const DEFAULT_LABEL_COLOR = '#6B6B72';

export interface LabelView {
  id: string;
  name: string;
  color: string;
  description: string | null;
  teamId: string | null;
  /** TAN-11011：所属标签组与互斥规则。 */
  groupId: string | null;
  groupName: string | null;
  isExclusive: boolean;
  /** 继承来源：global=全局、team=本团队、inherited=从全局继承、unknown=未分组。 */
  source: 'global' | 'team' | 'inherited' | 'unknown';
  /** 关联的 issue 数（列表页显示，删除前可判断影响面）。 */
  issueCount: number;
  createdAt: string;
  updatedAt: string;
  version: number;
}

export const CreateLabelGroupSchema = z
  .object({
    name: z.string().trim().min(1).max(64),
    teamId: z.string().trim().min(1).max(128).optional(),
    position: z.number().int().min(0).optional(),
    isExclusive: z.boolean().optional(),
  })
  .strict();
export type CreateLabelGroupInput = z.infer<typeof CreateLabelGroupSchema>;

export const UpdateLabelGroupSchema = z
  .object({
    version: z.number().int().min(1),
    name: z.string().trim().min(1).max(64).optional(),
    position: z.number().int().min(0).optional(),
    isExclusive: z.boolean().optional(),
    isActive: z.boolean().optional(),
    replacesGroupId: z.string().trim().min(1).max(128).nullable().optional(),
  })
  .strict();
export type UpdateLabelGroupInput = z.infer<typeof UpdateLabelGroupSchema>;

export const ListLabelGroupsQuerySchema = z.object({
  teamId: z.string().trim().min(1).max(128).optional(),
  scope: z.enum(['all', 'team', 'effective']).optional(),
  query: z.string().trim().max(64).optional(),
});
export type ListLabelGroupsQuery = z.infer<typeof ListLabelGroupsQuerySchema>;

export const MergeLabelGroupSchema = z
  .object({ targetId: z.string().trim().min(1).max(128) })
  .strict();

export const MoveLabelSchema = z
  .object({ groupId: z.string().trim().min(1).max(128).nullable() })
  .strict();

export interface LabelGroupView {
  id: string;
  name: string;
  teamId: string | null;
  position: number;
  isExclusive: boolean;
  isActive: boolean;
  replacesGroupId: string | null;
  labelCount: number;
  /** 团队视图下，全局组标记为 inherited。 */
  source: 'global' | 'team' | 'inherited';
  createdAt: string;
  updatedAt: string;
  version: number;
  /** 停用迁移摘要（仅在本次停用操作返回）。 */
  deactivation?: GroupDeactivationResult;
}

export interface GroupMergeResult {
  sourceId: string;
  targetId: string;
  moved: number;
}

export interface GroupDeactivationResult {
  groupId: string;
  targetGroupId: string;
  moved: number;
}

export interface MergeLabelResult {
  sourceId: string;
  targetId: string;
  moved: number;
}

export class LabelServiceError extends Error {
  readonly code: 'NOT_FOUND' | 'CONFLICT' | 'VALIDATION_ERROR';
  readonly details?: unknown;

  constructor(
    code: 'NOT_FOUND' | 'CONFLICT' | 'VALIDATION_ERROR',
    message: string,
    details?: unknown,
  ) {
    super(message);
    this.name = 'LabelServiceError';
    this.code = code;
    this.details = details;
  }
}
