import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';

/**
 * Daxe Studio 可视化「数据库 + 角色 + 权限」配置（持久化于 `<workspacePath>/.daxe/studio-data-access.json`）。
 * 面向零基础/小白用户设计：使用直白中文语义建模，保存后既可随项目版本控制，也可一键交给 AI 生成对应前后端代码。
 */

export const StudioFieldTypeSchema = z.enum([
  'text',
  'longtext',
  'number',
  'boolean',
  'datetime',
  'enum',
  'file',
  'relation',
]);
export type StudioFieldType = z.infer<typeof StudioFieldTypeSchema>;

export const StudioDataFieldSchema = z.object({
  id: z.string().trim().min(1).max(80),
  name: z.string().trim().min(1).max(64),
  label: z.string().trim().min(1).max(80),
  type: StudioFieldTypeSchema.default('text'),
  required: z.boolean().default(false),
  unique: z.boolean().default(false),
  defaultValue: z.string().max(240).optional(),
  options: z.array(z.string().trim().min(1).max(60)).max(50).optional(),
  relationTableId: z.string().trim().max(80).optional(),
  description: z.string().max(240).optional(),
});
export type StudioDataField = z.infer<typeof StudioDataFieldSchema>;

export const StudioDataTableSchema = z.object({
  id: z.string().trim().min(1).max(80),
  name: z.string().trim().min(1).max(64),
  label: z.string().trim().min(1).max(80),
  description: z.string().max(300).optional(),
  fields: z.array(StudioDataFieldSchema).max(120).default([]),
});
export type StudioDataTable = z.infer<typeof StudioDataTableSchema>;

export const StudioRoleColorSchema = z.enum(['blue', 'purple', 'green', 'amber', 'slate', 'rose']);
export type StudioRoleColor = z.infer<typeof StudioRoleColorSchema>;

export const StudioRoleSchema = z.object({
  id: z.string().trim().min(1).max(80),
  code: z.string().trim().min(1).max(64),
  name: z.string().trim().min(1).max(80),
  description: z.string().max(300).optional(),
  color: StudioRoleColorSchema.default('blue'),
  isDefault: z.boolean().default(false),
  isSystem: z.boolean().default(false),
});
export type StudioRole = z.infer<typeof StudioRoleSchema>;

export const StudioTablePermissionSchema = z.object({
  read: z.boolean().default(false),
  create: z.boolean().default(false),
  update: z.boolean().default(false),
  delete: z.boolean().default(false),
  ownOnly: z.boolean().default(false),
});
export type StudioTablePermission = z.infer<typeof StudioTablePermissionSchema>;

export const StudioFeaturePermissionSchema = z.object({
  id: z.string().trim().min(1).max(80),
  code: z.string().trim().min(1).max(80),
  label: z.string().trim().min(1).max(100),
  description: z.string().max(240).optional(),
  route: z.string().max(200).optional(),
});
export type StudioFeaturePermission = z.infer<typeof StudioFeaturePermissionSchema>;

export const StudioRolePermissionGrantSchema = z.object({
  tables: z.record(z.string(), StudioTablePermissionSchema).default({}),
  features: z.record(z.string(), z.boolean()).default({}),
});
export type StudioRolePermissionGrant = z.infer<typeof StudioRolePermissionGrantSchema>;

export const StudioDataAccessConfigSchema = z.object({
  version: z.number().int().min(1).default(1),
  databaseEngine: z.enum(['sqlite', 'postgres', 'mysql', 'local']).default('sqlite'),
  tables: z.array(StudioDataTableSchema).max(100).default([]),
  roles: z.array(StudioRoleSchema).max(50).default([]),
  features: z.array(StudioFeaturePermissionSchema).max(100).default([]),
  permissions: z.record(z.string(), StudioRolePermissionGrantSchema).default({}),
  updatedAt: z.string().optional(),
});
export type StudioDataAccessConfig = z.infer<typeof StudioDataAccessConfigSchema>;

export interface StudioDataAccessState {
  config: StudioDataAccessConfig;
  filePath: string;
  exists: boolean;
}

const DATA_ACCESS_REL_PATH = join('.daxe', 'studio-data-access.json');

export function createDefaultStudioDataAccessConfig(): StudioDataAccessConfig {
  return {
    version: 1,
    databaseEngine: 'sqlite',
    tables: [
      {
        id: 'tbl_users',
        name: 'users',
        label: '用户账号',
        description: '存储系统注册/登录用户的基本信息与所属角色',
        fields: [
          { id: 'fld_u_name', name: 'name', label: '姓名 / 昵称', type: 'text', required: true, unique: false },
          { id: 'fld_u_email', name: 'email', label: '登录邮箱', type: 'text', required: true, unique: true },
          {
            id: 'fld_u_role',
            name: 'role',
            label: '所属角色',
            type: 'enum',
            required: true,
            unique: false,
            defaultValue: 'member',
            options: ['admin', 'member', 'viewer'],
          },
          { id: 'fld_u_active', name: 'is_active', label: '是否启用', type: 'boolean', required: true, unique: false, defaultValue: 'true' },
          { id: 'fld_u_created', name: 'created_at', label: '注册时间', type: 'datetime', required: false, unique: false },
        ],
      },
      {
        id: 'tbl_items',
        name: 'records',
        label: '业务数据',
        description: '项目核心业务内容（可按实际需求改名或增加字段）',
        fields: [
          { id: 'fld_i_title', name: 'title', label: '标题', type: 'text', required: true, unique: false },
          { id: 'fld_i_content', name: 'content', label: '详细内容', type: 'longtext', required: false, unique: false },
          {
            id: 'fld_i_status',
            name: 'status',
            label: '当前状态',
            type: 'enum',
            required: true,
            unique: false,
            defaultValue: '草稿',
            options: ['草稿', '已发布', '已归档'],
          },
          { id: 'fld_i_owner', name: 'owner_id', label: '创建人', type: 'relation', required: false, unique: false, relationTableId: 'tbl_users' },
        ],
      },
    ],
    roles: [
      {
        id: 'role_admin',
        code: 'admin',
        name: '超级管理员',
        description: '拥有全部数据与功能权限，负责管理成员、角色和系统配置',
        color: 'purple',
        isDefault: false,
        isSystem: true,
      },
      {
        id: 'role_member',
        code: 'member',
        name: '普通成员',
        description: '可以查看并新增、修改自己的业务数据，不可删除他人数据或改系统设置',
        color: 'blue',
        isDefault: true,
        isSystem: false,
      },
      {
        id: 'role_viewer',
        code: 'viewer',
        name: '访客 / 只读',
        description: '仅可浏览公开或已授权的内容，不能新增、修改或删除数据',
        color: 'slate',
        isDefault: false,
        isSystem: false,
      },
    ],
    features: [
      {
        id: 'feat_admin_panel',
        code: 'admin.access',
        label: '进入管理后台',
        description: '允许访问后台管理页面与统计概览',
      },
      {
        id: 'feat_manage_users',
        code: 'users.manage',
        label: '管理用户与角色',
        description: '允许添加/禁用账号、分配角色与调整权限',
      },
      {
        id: 'feat_export_data',
        code: 'data.export',
        label: '导出数据报表',
        description: '允许将列表数据导出为表格或文件',
      },
      {
        id: 'feat_system_settings',
        code: 'settings.manage',
        label: '修改系统设置',
        description: '允许更改站点配置、安全策略等高级选项',
      },
    ],
    permissions: {
      role_admin: {
        tables: {
          tbl_users: { read: true, create: true, update: true, delete: true, ownOnly: false },
          tbl_items: { read: true, create: true, update: true, delete: true, ownOnly: false },
        },
        features: {
          feat_admin_panel: true,
          feat_manage_users: true,
          feat_export_data: true,
          feat_system_settings: true,
        },
      },
      role_member: {
        tables: {
          tbl_users: { read: true, create: false, update: false, delete: false, ownOnly: true },
          tbl_items: { read: true, create: true, update: true, delete: false, ownOnly: true },
        },
        features: {
          feat_admin_panel: false,
          feat_manage_users: false,
          feat_export_data: true,
          feat_system_settings: false,
        },
      },
      role_viewer: {
        tables: {
          tbl_users: { read: false, create: false, update: false, delete: false, ownOnly: false },
          tbl_items: { read: true, create: false, update: false, delete: false, ownOnly: false },
        },
        features: {
          feat_admin_panel: false,
          feat_manage_users: false,
          feat_export_data: false,
          feat_system_settings: false,
        },
      },
    },
  };
}

export function getStudioDataAccessState(workspacePath: string): StudioDataAccessState {
  const filePath = join(workspacePath, DATA_ACCESS_REL_PATH);
  if (!existsSync(filePath)) {
    return {
      config: createDefaultStudioDataAccessConfig(),
      filePath,
      exists: false,
    };
  }
  try {
    const raw = readFileSync(filePath, 'utf8');
    const parsed = StudioDataAccessConfigSchema.parse(JSON.parse(raw));
    return {
      config: parsed,
      filePath,
      exists: true,
    };
  } catch {
    return {
      config: createDefaultStudioDataAccessConfig(),
      filePath,
      exists: false,
    };
  }
}

export function saveStudioDataAccessState(
  workspacePath: string,
  input: StudioDataAccessConfig,
): StudioDataAccessState {
  const parsed = StudioDataAccessConfigSchema.parse(input);
  const nextConfig: StudioDataAccessConfig = {
    ...parsed,
    updatedAt: new Date().toISOString(),
  };
  const filePath = join(workspacePath, DATA_ACCESS_REL_PATH);
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, `${JSON.stringify(nextConfig, null, 2)}\n`, 'utf8');
  return {
    config: nextConfig,
    filePath,
    exists: true,
  };
}
