import { useCallback, useEffect, useMemo, useState, type ReactElement } from 'react';
import {
  createDefaultStudioDataAccessConfig,
  type StudioDataAccessConfig,
  type StudioDataField,
  type StudioDataTable,
  type StudioDatabaseEngine,
  type StudioDatabaseState,
  type StudioFeaturePermission,
  type StudioFieldType,
  type StudioProjectRecord,
  type StudioRole,
  type StudioRoleColor,
  type StudioTablePermission,
} from './contracts.ts';
import type { StudioApi } from './studio-api.ts';
import { StudioDatabasePanel } from './StudioDatabasePanel.tsx';

export interface StudioDataAccessRouteHint {
  path: string;
  label: string;
}

export interface StudioDataAccessPanelProps {
  api: StudioApi;
  project: StudioProjectRecord;
  routes?: readonly StudioDataAccessRouteHint[];
  onSendToAi: (prompt: string) => void;
  onDatabaseStateChanged?: (state: StudioDatabaseState) => void;
}

type DataAccessSection = 'tables' | 'roles' | 'permissions' | 'database';
type PermissionViewMode = 'by-role' | 'matrix';

const DATABASE_ENGINE_OPTIONS: ReadonlyArray<{
  value: StudioDatabaseEngine;
  label: string;
  hint: string;
}> = [
  { value: 'sqlite', label: 'SQLite（轻量本地文件）', hint: '无需装数据库服务，单文件即开即用' },
  { value: 'postgres', label: 'PostgreSQL（生产级数据库）', hint: '适合多人并发与复杂业务查询' },
  { value: 'mysql', label: 'MySQL（通用关系数据库）', hint: '传统服务器和云数据库常见选择' },
  { value: 'local', label: '仅浏览器本地存储（原型演示）', hint: '无需后端服务器，刷新不丢数据' },
];

const FIELD_TYPE_OPTIONS: ReadonlyArray<{
  value: StudioFieldType;
  label: string;
  sqlType: string;
}> = [
  { value: 'text', label: '文字（短文本）', sqlType: 'TEXT' },
  { value: 'longtext', label: '长文本（详情）', sqlType: 'TEXT' },
  { value: 'number', label: '数字（金额/数量）', sqlType: 'REAL' },
  { value: 'boolean', label: '开关（是 / 否）', sqlType: 'BOOLEAN' },
  { value: 'datetime', label: '日期时间', sqlType: 'TIMESTAMP' },
  { value: 'enum', label: '选项列表', sqlType: 'TEXT' },
  { value: 'file', label: '图片 / 文件', sqlType: 'TEXT' },
  { value: 'relation', label: '关联其他表', sqlType: 'TEXT' },
];

const ROLE_COLORS: ReadonlyArray<{ value: StudioRoleColor; label: string; hex: string }> = [
  { value: 'purple', label: '紫色', hex: '#7c3aed' },
  { value: 'blue', label: '蓝色', hex: '#2563eb' },
  { value: 'green', label: '绿色', hex: '#16a34a' },
  { value: 'amber', label: '琥珀', hex: '#d97706' },
  { value: 'rose', label: '玫红', hex: '#e11d48' },
  { value: 'slate', label: '灰蓝', hex: '#64748b' },
];

const EMPTY_TABLE_PERM: StudioTablePermission = {
  read: false,
  create: false,
  update: false,
  delete: false,
  ownOnly: false,
};

const QUICK_TABLE_TEMPLATES: ReadonlyArray<{
  key: string;
  label: string;
  build: () => StudioDataTable;
}> = [
  {
    key: 'products',
    label: '+ 商品/服务表',
    build: () => ({
      id: `tbl_products_${Date.now().toString(36)}`,
      name: 'products',
      label: '商品信息',
      description: '管理售卖商品的名称、价格、库存与上下架状态',
      fields: [
        { id: `f_${Date.now()}_1`, name: 'title', label: '商品名称', type: 'text', required: true, unique: false },
        { id: `f_${Date.now()}_2`, name: 'price', label: '价格（元）', type: 'number', required: true, unique: false, defaultValue: '0' },
        { id: `f_${Date.now()}_3`, name: 'stock', label: '库存数量', type: 'number', required: true, unique: false, defaultValue: '0' },
        { id: `f_${Date.now()}_4`, name: 'cover_url', label: '封面图', type: 'file', required: false, unique: false },
        { id: `f_${Date.now()}_5`, name: 'on_sale', label: '是否上架', type: 'boolean', required: true, unique: false, defaultValue: 'true' },
      ],
    }),
  },
  {
    key: 'orders',
    label: '+ 订单记录表',
    build: () => ({
      id: `tbl_orders_${Date.now().toString(36)}`,
      name: 'orders',
      label: '订单记录',
      description: '记录客户下单金额、支付状态与创建时间',
      fields: [
        { id: `f_${Date.now()}_1`, name: 'order_no', label: '订单编号', type: 'text', required: true, unique: true },
        { id: `f_${Date.now()}_2`, name: 'amount', label: '订单金额', type: 'number', required: true, unique: false },
        {
          id: `f_${Date.now()}_3`,
          name: 'status',
          label: '订单状态',
          type: 'enum',
          required: true,
          unique: false,
          defaultValue: '待支付',
          options: ['待支付', '已支付', '已完成', '已取消'],
        },
        { id: `f_${Date.now()}_4`, name: 'paid_at', label: '支付时间', type: 'datetime', required: false, unique: false },
      ],
    }),
  },
  {
    key: 'articles',
    label: '+ 文章/公告表',
    build: () => ({
      id: `tbl_articles_${Date.now().toString(36)}`,
      name: 'articles',
      label: '文章与公告',
      description: '用于新闻资讯、帮助文档或通知公告管理',
      fields: [
        { id: `f_${Date.now()}_1`, name: 'title', label: '文章标题', type: 'text', required: true, unique: false },
        { id: `f_${Date.now()}_2`, name: 'body', label: '正文内容', type: 'longtext', required: true, unique: false },
        { id: `f_${Date.now()}_3`, name: 'pinned', label: '是否置顶', type: 'boolean', required: false, unique: false, defaultValue: 'false' },
        { id: `f_${Date.now()}_4`, name: 'published_at', label: '发布时间', type: 'datetime', required: false, unique: false },
      ],
    }),
  },
  {
    key: 'audit_logs',
    label: '+ 操作日志表',
    build: () => ({
      id: `tbl_logs_${Date.now().toString(36)}`,
      name: 'audit_logs',
      label: '操作日志',
      description: '记录谁在什么时候执行了哪些关键操作',
      fields: [
        { id: `f_${Date.now()}_1`, name: 'actor', label: '操作人', type: 'text', required: true, unique: false },
        { id: `f_${Date.now()}_2`, name: 'action', label: '操作内容', type: 'text', required: true, unique: false },
        { id: `f_${Date.now()}_3`, name: 'created_at', label: '操作时间', type: 'datetime', required: true, unique: false },
      ],
    }),
  },
];

const QUICK_ROLE_TEMPLATES: ReadonlyArray<{
  code: string;
  name: string;
  description: string;
  color: StudioRoleColor;
  preset: 'editor' | 'reviewer' | 'viewer';
}> = [
  {
    code: 'operator',
    name: '运营人员',
    description: '可查看、新增和编辑日常业务数据，不可删除用户或修改系统设置',
    color: 'green',
    preset: 'editor',
  },
  {
    code: 'reviewer',
    name: '内容审核员',
    description: '可查看全部内容并修改审核状态，适合内容把关角色',
    color: 'amber',
    preset: 'reviewer',
  },
  {
    code: 'vip',
    name: 'VIP 会员',
    description: '可管理自己的数据并支持导出，不可进入管理后台',
    color: 'rose',
    preset: 'editor',
  },
];

function slugifyIdent(raw: string, fallback: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return cleaned || fallback;
}

function roleColorHex(color: StudioRoleColor): string {
  return ROLE_COLORS.find((c) => c.value === color)?.hex ?? '#2563eb';
}

function buildSqlPreview(config: StudioDataAccessConfig): string {
  return config.tables
    .map((table) => {
      const cols = [
        '  id TEXT PRIMARY KEY',
        ...table.fields.map((field) => {
          const sqlType = FIELD_TYPE_OPTIONS.find((t) => t.value === field.type)?.sqlType ?? 'TEXT';
          const parts = [`  ${field.name} ${sqlType}`];
          if (field.required) parts.push('NOT NULL');
          if (field.unique) parts.push('UNIQUE');
          if (field.defaultValue) parts.push(`DEFAULT '${field.defaultValue.replace(/'/g, "''")}'`);
          return `${parts.join(' ')} -- ${field.label}`;
        }),
      ];
      return `-- ${table.label}${table.description ? `：${table.description}` : ''}\nCREATE TABLE IF NOT EXISTS ${table.name} (\n${cols.join(',\n')}\n);`;
    })
    .join('\n\n');
}

function buildAiSyncPrompt(
  project: StudioProjectRecord,
  config: StudioDataAccessConfig,
  savedFilePath: string,
): string {
  const engineLabel =
    DATABASE_ENGINE_OPTIONS.find((e) => e.value === config.databaseEngine)?.label ??
    config.databaseEngine;

  const tablesBlock = config.tables
    .map((tbl, idx) => {
      const fieldsDesc = tbl.fields
        .map((f) => {
          const typeLabel = FIELD_TYPE_OPTIONS.find((t) => t.value === f.type)?.label ?? f.type;
          const extras: string[] = [];
          if (f.required) extras.push('必填');
          if (f.unique) extras.push('唯一');
          if (f.defaultValue) extras.push(`默认=${f.defaultValue}`);
          if (f.type === 'enum' && f.options?.length) extras.push(`选项=[${f.options.join('/')}]`);
          if (f.type === 'relation' && f.relationTableId) {
            const rel = config.tables.find((t) => t.id === f.relationTableId);
            if (rel) extras.push(`关联表=${rel.name}(${rel.label})`);
          }
          return `    - ${f.label}（\`${f.name}\`，${typeLabel}${extras.length ? `，${extras.join('，')}` : ''}）`;
        })
        .join('\n');
      return `${idx + 1}. **${tbl.label}**（表名 \`${tbl.name}\`）${tbl.description ? `：${tbl.description}` : ''}\n${fieldsDesc || '    - （暂未添加字段）'}`;
    })
    .join('\n');

  const rolesBlock = config.roles
    .map((role) => {
      const grant = config.permissions[role.id];
      const tablePerms = config.tables
        .map((tbl) => {
          const p = grant?.tables?.[tbl.id] ?? EMPTY_TABLE_PERM;
          const actions = [
            p.read ? '查' : '',
            p.create ? '增' : '',
            p.update ? '改' : '',
            p.delete ? '删' : '',
          ].filter(Boolean);
          if (actions.length === 0) return `${tbl.label}(无权限)`;
          return `${tbl.label}(${actions.join('/')}${p.ownOnly ? '·仅本人' : ''})`;
        })
        .join('；');
      const featPerms = config.features
        .filter((f) => grant?.features?.[f.id])
        .map((f) => `${f.label}(${f.code})`);
      return `- **${role.name}**（\`${role.code}\`${role.isDefault ? '，新用户默认角色' : ''}）：${role.description || '无说明'}\n  - 数据权限：${tablePerms || '无'}\n  - 功能权限：${featPerms.length > 0 ? featPerms.join('、') : '无'}`;
    })
    .join('\n');

  return [
    `请根据我在工作台「数据与权限」中可视化配置好的数据库结构、角色与权限规则（配置文件已保存至 \`${savedFilePath || '.daxe/studio-data-access.json'}\`），直接为当前项目「${project.name}」（工作目录 \`${project.rootPath}\`）落地/更新代码：`,
    '',
    `### 1. 存储方式`,
    `- ${engineLabel}`,
    '',
    `### 2. 数据表结构（共 ${config.tables.length} 张表）`,
    tablesBlock || '（暂无数据表）',
    '',
    `### 3. 角色与权限矩阵（共 ${config.roles.length} 个角色）`,
    rolesBlock || '（暂无角色）',
    '',
    '### 执行要求',
    '1. 结合项目现有技术栈，生成或更新清晰的数据模型 / 建表与增删改查接口（若为纯前端原型则提供干净的本地持久化 Store 与种子数据）。',
    '2. 实现角色与权限判断逻辑（路由守卫、按钮级显隐、数据「仅限本人」过滤），并在管理界面提供直观的角色分配与数据管理入口。',
    '3. 修改完成后验证无编译/运行报错，确保右侧预览可直接交互体验。',
  ].join('\n');
}

export function StudioDataAccessPanel({
  api,
  project,
  routes = [],
  onSendToAi,
  onDatabaseStateChanged,
}: StudioDataAccessPanelProps): ReactElement {
  const [section, setSection] = useState<DataAccessSection>('tables');
  const [permViewMode, setPermViewMode] = useState<PermissionViewMode>('by-role');
  const [config, setConfig] = useState<StudioDataAccessConfig>(() =>
    createDefaultStudioDataAccessConfig(),
  );
  const [filePath, setFilePath] = useState<string>('.daxe/studio-data-access.json');
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [statusMessage, setStatusMessage] = useState('');
  const [errorMessage, setErrorMessage] = useState('');
  const [selectedTableId, setSelectedTableId] = useState<string>('tbl_users');
  const [tableSearch, setTableSearch] = useState<string>('');
  const [selectedRoleId, setSelectedRoleId] = useState<string>('role_admin');
  const [showSqlPreview, setShowSqlPreview] = useState(false);
  const [newFeatureLabel, setNewFeatureLabel] = useState('');
  const [newFeatureDesc, setNewFeatureDesc] = useState('');

  // 加载项目保存的数据与权限配置
  useEffect(() => {
    let cancelled = false;
    if (typeof api.getDataAccessConfig !== 'function') return;
    setLoading(true);
    setErrorMessage('');
    const controller = new AbortController();
    void api
      .getDataAccessConfig(project.id, controller.signal)
      .then((state) => {
        if (cancelled) return;
        setConfig(state.config);
        setFilePath(state.filePath || '.daxe/studio-data-access.json');
        setSelectedTableId(state.config.tables[0]?.id ?? '');
        setSelectedRoleId(state.config.roles[0]?.id ?? '');
        setDirty(false);
      })
      .catch((cause) => {
        if (cancelled) return;
        setErrorMessage(cause instanceof Error ? cause.message : '读取数据与权限配置失败');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [api, project.id]);

  const patchConfig = useCallback(
    (updater: (prev: StudioDataAccessConfig) => StudioDataAccessConfig) => {
      setConfig((prev) => updater(prev));
      setDirty(true);
      setStatusMessage('');
      setErrorMessage('');
    },
    [],
  );

  const selectedTable = useMemo(
    () => config.tables.find((t) => t.id === selectedTableId) ?? config.tables[0] ?? null,
    [config.tables, selectedTableId],
  );

  const selectedRole = useMemo(
    () => config.roles.find((r) => r.id === selectedRoleId) ?? config.roles[0] ?? null,
    [config.roles, selectedRoleId],
  );

  const handleSave = useCallback(async (): Promise<StudioDataAccessConfig | null> => {
    setSaving(true);
    setErrorMessage('');
    try {
      if (typeof api.saveDataAccessConfig === 'function') {
        const saved = await api.saveDataAccessConfig(project.id, config);
        setConfig(saved.config);
        setFilePath(saved.filePath || '.daxe/studio-data-access.json');
        setDirty(false);
        setStatusMessage('已保存到项目配置（.daxe/studio-data-access.json）');
        return saved.config;
      }
      setDirty(false);
      setStatusMessage('配置已在当前工作台生效');
      return config;
    } catch (cause) {
      setErrorMessage(cause instanceof Error ? cause.message : '保存配置失败');
      return null;
    } finally {
      setSaving(false);
    }
  }, [api, config, project.id]);

  const handleApplyToAi = useCallback(async () => {
    const saved = await handleSave();
    const targetConfig = saved ?? config;
    const prompt = buildAiSyncPrompt(project, targetConfig, filePath);
    onSendToAi(prompt);
  }, [config, filePath, handleSave, onSendToAi, project]);

  // ── 数据表操作 ──────────────────────────────────────────────────────────────
  const handleAddBlankTable = useCallback(() => {
    const idx = config.tables.length + 1;
    const id = `tbl_${Date.now().toString(36)}`;
    const nextTable: StudioDataTable = {
      id,
      name: `table_${idx}`,
      label: `新数据表 ${idx}`,
      description: '',
      fields: [
        {
          id: `fld_${Date.now().toString(36)}_1`,
          name: 'name',
          label: '名称',
          type: 'text',
          required: true,
          unique: false,
        },
      ],
    };
    patchConfig((prev) => ({
      ...prev,
      tables: [...prev.tables, nextTable],
      permissions: {
        ...prev.permissions,
        ...(prev.roles.find((r) => r.code === 'admin')
          ? {
              [prev.roles.find((r) => r.code === 'admin')!.id]: {
                tables: {
                  ...(prev.permissions[prev.roles.find((r) => r.code === 'admin')!.id]?.tables ?? {}),
                  [id]: { read: true, create: true, update: true, delete: true, ownOnly: false },
                },
                features: prev.permissions[prev.roles.find((r) => r.code === 'admin')!.id]?.features ?? {},
              },
            }
          : {}),
      },
    }));
    setSelectedTableId(id);
  }, [config.tables.length, patchConfig]);

  const handleAddTemplateTable = useCallback(
    (builder: () => StudioDataTable) => {
      const table = builder();
      patchConfig((prev) => {
        const adminRole = prev.roles.find((r) => r.code === 'admin');
        const nextPermissions = { ...prev.permissions };
        if (adminRole) {
          const cur = nextPermissions[adminRole.id] ?? { tables: {}, features: {} };
          nextPermissions[adminRole.id] = {
            ...cur,
            tables: {
              ...cur.tables,
              [table.id]: { read: true, create: true, update: true, delete: true, ownOnly: false },
            },
          };
        }
        return {
          ...prev,
          tables: [...prev.tables, table],
          permissions: nextPermissions,
        };
      });
      setSelectedTableId(table.id);
    },
    [patchConfig],
  );

  const handleDeleteTable = useCallback(
    (tableId: string) => {
      patchConfig((prev) => {
        const remaining = prev.tables.filter((t) => t.id !== tableId);
        const nextPermissions: StudioDataAccessConfig['permissions'] = {};
        for (const [roleId, grant] of Object.entries(prev.permissions)) {
          const nextTables = { ...grant.tables };
          delete nextTables[tableId];
          nextPermissions[roleId] = { ...grant, tables: nextTables };
        }
        if (selectedTableId === tableId) {
          setSelectedTableId(remaining[0]?.id ?? '');
        }
        return { ...prev, tables: remaining, permissions: nextPermissions };
      });
    },
    [patchConfig, selectedTableId],
  );

  const handleUpdateTable = useCallback(
    (tableId: string, patch: Partial<StudioDataTable>) => {
      patchConfig((prev) => ({
        ...prev,
        tables: prev.tables.map((t) => (t.id === tableId ? { ...t, ...patch } : t)),
      }));
    },
    [patchConfig],
  );

  const handleAddField = useCallback(
    (tableId: string) => {
      patchConfig((prev) => ({
        ...prev,
        tables: prev.tables.map((t) => {
          if (t.id !== tableId) return t;
          const nextIdx = t.fields.length + 1;
          const nextField: StudioDataField = {
            id: `fld_${Date.now().toString(36)}_${nextIdx}`,
            name: `field_${nextIdx}`,
            label: `新字段 ${nextIdx}`,
            type: 'text',
            required: false,
            unique: false,
          };
          return { ...t, fields: [...t.fields, nextField] };
        }),
      }));
    },
    [patchConfig],
  );

  const handleUpdateField = useCallback(
    (tableId: string, fieldId: string, patch: Partial<StudioDataField>) => {
      patchConfig((prev) => ({
        ...prev,
        tables: prev.tables.map((t) => {
          if (t.id !== tableId) return t;
          return {
            ...t,
            fields: t.fields.map((f) => (f.id === fieldId ? { ...f, ...patch } : f)),
          };
        }),
      }));
    },
    [patchConfig],
  );

  const handleDeleteField = useCallback(
    (tableId: string, fieldId: string) => {
      patchConfig((prev) => ({
        ...prev,
        tables: prev.tables.map((t) =>
          t.id === tableId ? { ...t, fields: t.fields.filter((f) => f.id !== fieldId) } : t,
        ),
      }));
    },
    [patchConfig],
  );

  // ── 角色操作 ────────────────────────────────────────────────────────────────
  const handleAddRole = useCallback(
    (preset?: (typeof QUICK_ROLE_TEMPLATES)[number]) => {
      const idx = config.roles.length + 1;
      const id = `role_${Date.now().toString(36)}`;
      const role: StudioRole = preset
        ? {
            id,
            code: preset.code,
            name: preset.name,
            description: preset.description,
            color: preset.color,
            isDefault: false,
            isSystem: false,
          }
        : {
            id,
            code: `role_${idx}`,
            name: `自定义角色 ${idx}`,
            description: '请填写该角色适合哪类人员使用',
            color: ROLE_COLORS[idx % ROLE_COLORS.length]!.value,
            isDefault: false,
            isSystem: false,
          };
      patchConfig((prev) => {
        const tableGrants: Record<string, StudioTablePermission> = {};
        for (const tbl of prev.tables) {
          if (preset?.preset === 'editor') {
            tableGrants[tbl.id] = { read: true, create: true, update: true, delete: false, ownOnly: false };
          } else if (preset?.preset === 'reviewer') {
            tableGrants[tbl.id] = { read: true, create: false, update: true, delete: false, ownOnly: false };
          } else {
            tableGrants[tbl.id] = { read: true, create: false, update: false, delete: false, ownOnly: false };
          }
        }
        return {
          ...prev,
          roles: [...prev.roles, role],
          permissions: {
            ...prev.permissions,
            [id]: { tables: tableGrants, features: {} },
          },
        };
      });
      setSelectedRoleId(id);
    },
    [config.roles.length, patchConfig],
  );

  const handleUpdateRole = useCallback(
    (roleId: string, patch: Partial<StudioRole>) => {
      patchConfig((prev) => ({
        ...prev,
        roles: prev.roles.map((r) => {
          if (patch.isDefault === true) {
            return r.id === roleId ? { ...r, ...patch, isDefault: true } : { ...r, isDefault: false };
          }
          return r.id === roleId ? { ...r, ...patch } : r;
        }),
      }));
    },
    [patchConfig],
  );

  const handleDeleteRole = useCallback(
    (roleId: string) => {
      patchConfig((prev) => {
        const remaining = prev.roles.filter((r) => r.id !== roleId);
        const nextPermissions = { ...prev.permissions };
        delete nextPermissions[roleId];
        if (selectedRoleId === roleId) {
          setSelectedRoleId(remaining[0]?.id ?? '');
        }
        return { ...prev, roles: remaining, permissions: nextPermissions };
      });
    },
    [patchConfig, selectedRoleId],
  );

  // ── 权限操作 ────────────────────────────────────────────────────────────────
  const getRoleTablePerm = useCallback(
    (roleId: string, tableId: string): StudioTablePermission =>
      config.permissions[roleId]?.tables?.[tableId] ?? EMPTY_TABLE_PERM,
    [config.permissions],
  );

  const getRoleFeaturePerm = useCallback(
    (roleId: string, featureId: string): boolean =>
      Boolean(config.permissions[roleId]?.features?.[featureId]),
    [config.permissions],
  );

  const handleToggleTablePerm = useCallback(
    (roleId: string, tableId: string, key: keyof StudioTablePermission) => {
      patchConfig((prev) => {
        const curGrant = prev.permissions[roleId] ?? { tables: {}, features: {} };
        const curPerm = curGrant.tables[tableId] ?? { ...EMPTY_TABLE_PERM };
        const nextVal = !curPerm[key];
        const nextPerm: StudioTablePermission = {
          ...curPerm,
          [key]: nextVal,
          // 勾选新增/修改/删除时自动顺带开启「查看」，避免小白困惑“能改不能看”
          ...(key !== 'read' && key !== 'ownOnly' && nextVal ? { read: true } : {}),
        };
        return {
          ...prev,
          permissions: {
            ...prev.permissions,
            [roleId]: {
              ...curGrant,
              tables: { ...curGrant.tables, [tableId]: nextPerm },
            },
          },
        };
      });
    },
    [patchConfig],
  );

  const handleToggleFeaturePerm = useCallback(
    (roleId: string, featureId: string) => {
      patchConfig((prev) => {
        const curGrant = prev.permissions[roleId] ?? { tables: {}, features: {} };
        const nextVal = !curGrant.features[featureId];
        return {
          ...prev,
          permissions: {
            ...prev.permissions,
            [roleId]: {
              ...curGrant,
              features: { ...curGrant.features, [featureId]: nextVal },
            },
          },
        };
      });
    },
    [patchConfig],
  );

  const handleApplyRolePermissionPreset = useCallback(
    (roleId: string, preset: 'all' | 'standard' | 'readonly' | 'none') => {
      patchConfig((prev) => {
        const tables: Record<string, StudioTablePermission> = {};
        const features: Record<string, boolean> = {};
        for (const tbl of prev.tables) {
          if (preset === 'all') {
            tables[tbl.id] = { read: true, create: true, update: true, delete: true, ownOnly: false };
          } else if (preset === 'standard') {
            tables[tbl.id] = { read: true, create: true, update: true, delete: false, ownOnly: true };
          } else if (preset === 'readonly') {
            tables[tbl.id] = { read: true, create: false, update: false, delete: false, ownOnly: false };
          } else {
            tables[tbl.id] = { ...EMPTY_TABLE_PERM };
          }
        }
        for (const feat of prev.features) {
          features[feat.id] = preset === 'all';
        }
        return {
          ...prev,
          permissions: {
            ...prev.permissions,
            [roleId]: { tables, features },
          },
        };
      });
    },
    [patchConfig],
  );

  const handleAddFeature = useCallback(() => {
    const label = newFeatureLabel.trim();
    if (!label) return;
    const id = `feat_${Date.now().toString(36)}`;
    const nextFeat: StudioFeaturePermission = {
      id,
      code: slugifyIdent(label, id),
      label,
      description: newFeatureDesc.trim() || undefined,
    };
    patchConfig((prev) => ({
      ...prev,
      features: [...prev.features, nextFeat],
    }));
    setNewFeatureLabel('');
    setNewFeatureDesc('');
  }, [newFeatureDesc, newFeatureLabel, patchConfig]);

  const handleImportRoutesAsFeatures = useCallback(() => {
    if (routes.length === 0) return;
    patchConfig((prev) => {
      const existingRoutes = new Set(prev.features.map((f) => f.route).filter(Boolean));
      const added: StudioFeaturePermission[] = [];
      for (const r of routes) {
        if (existingRoutes.has(r.path)) continue;
        added.push({
          id: `feat_route_${slugifyIdent(r.path, String(added.length + 1))}_${Date.now().toString(36)}`,
          code: `page.${slugifyIdent(r.path, 'home')}`,
          label: `访问页面：${r.label || r.path}`,
          description: `允许进入路由 ${r.path}`,
          route: r.path,
        });
      }
      if (added.length === 0) return prev;
      return { ...prev, features: [...prev.features, ...added] };
    });
  }, [patchConfig, routes]);

  const handleDeleteFeature = useCallback(
    (featureId: string) => {
      patchConfig((prev) => {
        const nextPermissions: StudioDataAccessConfig['permissions'] = {};
        for (const [roleId, grant] of Object.entries(prev.permissions)) {
          const nextFeatures = { ...grant.features };
          delete nextFeatures[featureId];
          nextPermissions[roleId] = { ...grant, features: nextFeatures };
        }
        return {
          ...prev,
          features: prev.features.filter((f) => f.id !== featureId),
          permissions: nextPermissions,
        };
      });
    },
    [patchConfig],
  );

  const countRoleGrants = useCallback(
    (roleId: string): number => {
      const grant = config.permissions[roleId];
      if (!grant) return 0;
      let total = 0;
      for (const tbl of config.tables) {
        const p = grant.tables?.[tbl.id];
        if (!p) continue;
        if (p.read) total += 1;
        if (p.create) total += 1;
        if (p.update) total += 1;
        if (p.delete) total += 1;
      }
      for (const feat of config.features) {
        if (grant.features?.[feat.id]) total += 1;
      }
      return total;
    },
    [config.features, config.permissions, config.tables],
  );

  const sqlPreviewText = useMemo(() => buildSqlPreview(config), [config]);

  const filteredTables = useMemo(() => {
    const q = tableSearch.trim().toLowerCase();
    if (!q) return config.tables;
    return config.tables.filter(
      (t) =>
        t.label.toLowerCase().includes(q) ||
        t.name.toLowerCase().includes(q) ||
        (t.description ?? '').toLowerCase().includes(q),
    );
  }, [config.tables, tableSearch]);

  const unimportedRoutes = useMemo(() => {
    const existing = new Set(config.features.map((f) => f.route).filter(Boolean));
    return routes.filter((r) => !existing.has(r.path));
  }, [config.features, routes]);

  return (
    <div className="st-da" data-testid="studio-data-access-panel">
      {/* 顶部总览与小白操作条 */}
      <div className="st-da__header">
        <div className="st-da__title-group">
          <div className="st-da__title-row">
            <h3>可视化数据与权限中心</h3>
            {dirty ? (
              <span className="st-badge st-badge--warn">未保存</span>
            ) : (
              <span className="st-badge st-badge--linked">已同步</span>
            )}
          </div>
          <p className="st-muted-xs">
            配置「存什么数据 → 有哪些角色 → 谁能看/能改 → 数据库」，右侧按钮可让 AI 自动生成代码；第 4 项可直接操作测试库或直连生产库增删改查。
          </p>
        </div>
        <div className="st-da__actions">
          <button
            type="button"
            className="st-btn st-btn--sm"
            data-testid="studio-da-save"
            disabled={saving || loading}
            onClick={() => void handleSave()}
          >
            {saving ? '保存中…' : '保存配置'}
          </button>
          <button
            type="button"
            className="st-btn st-btn--primary st-btn--sm"
            data-testid="studio-da-sync-ai"
            disabled={saving || loading}
            onClick={() => void handleApplyToAi()}
            title="保存配置并将完整数据表、角色与权限规则直接发给左侧 AI 会话生成代码"
          >
            让 AI 生成/更新代码
          </button>
        </div>
      </div>

      {(statusMessage || errorMessage) && (
        <div className={`st-da__banner ${errorMessage ? 'is-error' : 'is-ok'}`}>
          <span>{errorMessage || statusMessage}</span>
        </div>
      )}

      {/* 三步式导航：1 数据库 -> 2 角色管理 -> 3 权限配置 */}
      <div className="st-da__tabs" role="tablist" aria-label="数据与权限模块">
        <button
          type="button"
          role="tab"
          aria-selected={section === 'tables'}
          data-testid="studio-da-tab-tables"
          className={`st-da__tab ${section === 'tables' ? 'is-active' : ''}`}
          onClick={() => setSection('tables')}
        >
          <span className="st-da__step">1</span>
          <span>数据表管理</span>
          <span className="st-badge st-badge--muted">{config.tables.length} 张表</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={section === 'roles'}
          data-testid="studio-da-tab-roles"
          className={`st-da__tab ${section === 'roles' ? 'is-active' : ''}`}
          onClick={() => setSection('roles')}
        >
          <span className="st-da__step">2</span>
          <span>角色管理</span>
          <span className="st-badge st-badge--muted">{config.roles.length} 个角色</span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={section === 'permissions'}
          data-testid="studio-da-tab-permissions"
          className={`st-da__tab ${section === 'permissions' ? 'is-active' : ''}`}
          onClick={() => setSection('permissions')}
        >
          <span className="st-da__step">3</span>
          <span>权限分配</span>
          <span className="st-badge st-badge--muted">
            {config.tables.length + config.features.length} 项可控
          </span>
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={section === 'database'}
          data-testid="studio-da-tab-database"
          className={`st-da__tab ${section === 'database' ? 'is-active' : ''}`}
          onClick={() => setSection('database')}
        >
          <span className="st-da__step">4</span>
          <span>数据库</span>
        </button>
      </div>

      {/* ────────────────── 1. 可视化数据库（数据表管理） ────────────────── */}
      {section === 'tables' && (
        <div className="st-da__body">
          <div className="st-da__toolbar-row">
            <label className="st-da__inline-field">
              <span>存储引擎</span>
              <select
                className="st-input st-input--xs"
                value={config.databaseEngine}
                onChange={(e) =>
                  patchConfig((prev) => ({
                    ...prev,
                    databaseEngine: e.target.value as StudioDatabaseEngine,
                  }))
                }
              >
                {DATABASE_ENGINE_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {opt.label}
                  </option>
                ))}
              </select>
            </label>
            <div className="st-da__quick-chips">
              <span className="st-muted-xs">快捷加表：</span>
              {QUICK_TABLE_TEMPLATES.map((tpl) => (
                <button
                  key={tpl.key}
                  type="button"
                  className="st-btn st-btn--ghost st-btn--xs"
                  onClick={() => handleAddTemplateTable(tpl.build)}
                >
                  {tpl.label}
                </button>
              ))}
            </div>
          </div>

          {/* 数据表下拉选择 + 搜索筛选条 */}
          <div className="st-da__table-selector" data-testid="studio-da-table-selector">
            <label className="st-da__table-picker">
              <span>当前数据表</span>
              <select
                className="st-input st-input--xs"
                aria-label="选择数据表"
                data-testid="studio-da-table-select"
                value={selectedTable?.id ?? ''}
                disabled={filteredTables.length === 0}
                onChange={(e) => setSelectedTableId(e.target.value)}
              >
                {filteredTables.length === 0 ? (
                  <option value="">无匹配数据表</option>
                ) : (
                  filteredTables.map((tbl) => (
                    <option key={tbl.id} value={tbl.id}>
                      {tbl.label}（{tbl.name} · {tbl.fields.length} 字段）
                    </option>
                  ))
                )}
              </select>
            </label>
            <input
              type="search"
              className="st-input st-input--xs st-da__table-search"
              data-testid="studio-da-table-search"
              placeholder="搜索表名或中文名筛选…"
              aria-label="搜索数据表"
              value={tableSearch}
              onChange={(e) => {
                const next = e.target.value;
                setTableSearch(next);
                const q = next.trim().toLowerCase();
                if (!q) return;
                const matches = config.tables.filter(
                  (t) =>
                    t.label.toLowerCase().includes(q) ||
                    t.name.toLowerCase().includes(q) ||
                    (t.description ?? '').toLowerCase().includes(q),
                );
                if (matches.length > 0 && !matches.some((t) => t.id === selectedTableId)) {
                  setSelectedTableId(matches[0]!.id);
                }
              }}
            />
            <div className="st-da__table-selector-actions">
              <button
                type="button"
                className="st-btn st-btn--xs"
                data-testid="studio-da-add-table"
                onClick={handleAddBlankTable}
              >
                + 新建表
              </button>
              {selectedTable && config.tables.length > 1 && (
                <button
                  type="button"
                  className="st-btn st-btn--ghost st-btn--xs"
                  title="删除当前数据表"
                  onClick={() => handleDeleteTable(selectedTable.id)}
                >
                  删除当前表
                </button>
              )}
            </div>
          </div>

          <div className="st-da__table-editor">
            {selectedTable ? (
              <>
                <div className="st-da__table-meta">
                  <label className="st-da__field-group">
                    <span>数据表中文名</span>
                      <input
                        type="text"
                        className="st-input st-input--xs"
                        value={selectedTable.label}
                        placeholder="如：用户账号、商品列表"
                        onChange={(e) =>
                          handleUpdateTable(selectedTable.id, { label: e.target.value })
                        }
                      />
                    </label>
                    <label className="st-da__field-group">
                      <span>英文表名（代码用）</span>
                      <input
                        type="text"
                        className="st-input st-input--xs mono"
                        value={selectedTable.name}
                        placeholder="如：users"
                        onChange={(e) =>
                          handleUpdateTable(selectedTable.id, {
                            name: e.target.value.replace(/[^a-zA-Z0-9_]/g, '_'),
                          })
                        }
                      />
                    </label>
                    <label className="st-da__field-group st-da__field-group--wide">
                      <span>这张表用来存什么？（给 AI 和团队看）</span>
                      <input
                        type="text"
                        className="st-input st-input--xs"
                        value={selectedTable.description ?? ''}
                        placeholder="一句话描述用途，如：存放商城的所有商品与库存信息"
                        onChange={(e) =>
                          handleUpdateTable(selectedTable.id, { description: e.target.value })
                        }
                      />
                    </label>
                  </div>

                  <div className="st-da__pane-head">
                    <strong>字段列表（系统会自动附带唯一编号 ID）</strong>
                    <button
                      type="button"
                      className="st-btn st-btn--xs"
                      data-testid="studio-da-add-field"
                      onClick={() => handleAddField(selectedTable.id)}
                    >
                      + 添加字段
                    </button>
                  </div>

                  <div className="st-da__fields-list">
                    {selectedTable.fields.map((field) => (
                      <div key={field.id} className="st-da__field-row">
                        <div className="st-da__field-main">
                          <input
                            type="text"
                            className="st-input st-input--xs"
                            value={field.label}
                            placeholder="字段中文名"
                            aria-label="字段中文名"
                            onChange={(e) =>
                              handleUpdateField(selectedTable.id, field.id, { label: e.target.value })
                            }
                          />
                          <input
                            type="text"
                            className="st-input st-input--xs mono"
                            value={field.name}
                            placeholder="英文标识"
                            aria-label="字段英文标识"
                            onChange={(e) =>
                              handleUpdateField(selectedTable.id, field.id, {
                                name: e.target.value.replace(/[^a-zA-Z0-9_]/g, '_'),
                              })
                            }
                          />
                          <select
                            className="st-input st-input--xs"
                            value={field.type}
                            aria-label="字段类型"
                            onChange={(e) =>
                              handleUpdateField(selectedTable.id, field.id, {
                                type: e.target.value as StudioFieldType,
                              })
                            }
                          >
                            {FIELD_TYPE_OPTIONS.map((opt) => (
                              <option key={opt.value} value={opt.value}>
                                {opt.label}
                              </option>
                            ))}
                          </select>
                        </div>

                        <div className="st-da__field-foot">
                          <div className="st-da__field-flags">
                            <label className="st-da__check">
                              <input
                                type="checkbox"
                                checked={field.required}
                                onChange={(e) =>
                                  handleUpdateField(selectedTable.id, field.id, {
                                    required: e.target.checked,
                                  })
                                }
                              />
                              <span>必填</span>
                            </label>

                            <label className="st-da__check">
                              <input
                                type="checkbox"
                                checked={field.unique}
                                onChange={(e) =>
                                  handleUpdateField(selectedTable.id, field.id, {
                                    unique: e.target.checked,
                                  })
                                }
                              />
                              <span>不重复</span>
                            </label>
                          </div>

                          <button
                            type="button"
                            className="st-btn st-btn--ghost st-btn--xs"
                            title="删除字段"
                            onClick={() => handleDeleteField(selectedTable.id, field.id)}
                          >
                            删除
                          </button>
                        </div>

                        {field.type === 'enum' && (
                          <div className="st-da__field-extra">
                            <span className="st-muted-xs">可选值（用逗号隔开）：</span>
                            <input
                              type="text"
                              className="st-input st-input--xs"
                              value={(field.options ?? []).join(', ')}
                              placeholder="如：待处理, 进行中, 已完成"
                              onChange={(e) =>
                                handleUpdateField(selectedTable.id, field.id, {
                                  options: e.target.value
                                    .split(/[,，]/)
                                    .map((s) => s.trim())
                                    .filter(Boolean),
                                })
                              }
                            />
                          </div>
                        )}

                        {field.type === 'relation' && (
                          <div className="st-da__field-extra">
                            <span className="st-muted-xs">关联到哪张表：</span>
                            <select
                              className="st-input st-input--xs"
                              value={field.relationTableId ?? ''}
                              onChange={(e) =>
                                handleUpdateField(selectedTable.id, field.id, {
                                  relationTableId: e.target.value || undefined,
                                })
                              }
                            >
                              <option value="">请选择关联表…</option>
                              {config.tables.map((other) => (
                                <option key={other.id} value={other.id}>
                                  {other.label}（{other.name}）
                                </option>
                              ))}
                            </select>
                          </div>
                        )}
                      </div>
                    ))}
                  </div>

                  <div className="st-da__sql-toggle">
                    <button
                      type="button"
                      className="st-btn st-btn--ghost st-btn--xs"
                      onClick={() => setShowSqlPreview((v) => !v)}
                    >
                      {showSqlPreview ? '收起建表 SQL 草案' : '查看自动生成的建表 SQL 草案（选看）'}
                    </button>
                    {showSqlPreview && (
                      <pre className="st-da__sql-pre mono">{sqlPreviewText}</pre>
                    )}
                  </div>
                </>
            ) : (
              <p className="st-muted-xs">请先新建一张数据表。</p>
            )}
          </div>
        </div>
      )}

      {/* ────────────────── 2. 可视化角色管理 ────────────────── */}
      {section === 'roles' && (
        <div className="st-da__body">
          <div className="st-da__toolbar-row">
            <button
              type="button"
              className="st-btn st-btn--primary st-btn--xs"
              data-testid="studio-da-add-role"
              onClick={() => handleAddRole()}
            >
              + 新增自定义角色
            </button>
            <div className="st-da__quick-chips">
              <span className="st-muted-xs">快速套用常见身份：</span>
              {QUICK_ROLE_TEMPLATES.map((tpl) => (
                <button
                  key={tpl.code}
                  type="button"
                  className="st-btn st-btn--ghost st-btn--xs"
                  onClick={() => handleAddRole(tpl)}
                >
                  + {tpl.name}
                </button>
              ))}
            </div>
          </div>

          <div className="st-da__role-grid">
            {config.roles.map((role) => (
              <div key={role.id} className="st-da__role-card" data-testid={`studio-da-role-${role.code}`}>
                <div className="st-da__role-card-head">
                  <span
                    className="st-da__role-dot"
                    style={{ background: roleColorHex(role.color) }}
                    aria-hidden="true"
                  />
                  <input
                    type="text"
                    className="st-input st-input--xs st-da__role-name"
                    value={role.name}
                    aria-label="角色名称"
                    onChange={(e) => handleUpdateRole(role.id, { name: e.target.value })}
                  />
                  <span className="st-badge st-badge--muted">
                    已开 {countRoleGrants(role.id)} 项权限
                  </span>
                </div>

                <div className="st-da__role-card-row">
                  <label className="st-da__inline-field">
                    <span>标识</span>
                    <input
                      type="text"
                      className="st-input st-input--xs mono"
                      value={role.code}
                      disabled={role.isSystem}
                      onChange={(e) =>
                        handleUpdateRole(role.id, {
                          code: e.target.value.replace(/[^a-zA-Z0-9_-]/g, '_'),
                        })
                      }
                    />
                  </label>
                  <div className="st-da__color-dots" aria-label="角色颜色">
                    {ROLE_COLORS.map((c) => (
                      <button
                        key={c.value}
                        type="button"
                        className={`st-da__color-dot ${role.color === c.value ? 'is-active' : ''}`}
                        style={{ background: c.hex }}
                        title={c.label}
                        onClick={() => handleUpdateRole(role.id, { color: c.value })}
                      />
                    ))}
                  </div>
                </div>

                <textarea
                  className="st-input st-da__role-desc"
                  rows={2}
                  value={role.description ?? ''}
                  placeholder="一句话描述这个角色适合谁、能做什么…"
                  onChange={(e) => handleUpdateRole(role.id, { description: e.target.value })}
                />

                <div className="st-da__role-card-foot">
                  <label className="st-da__check">
                    <input
                      type="radio"
                      name="studio-default-role"
                      checked={role.isDefault}
                      onChange={() => handleUpdateRole(role.id, { isDefault: true })}
                    />
                    <span>新用户默认角色</span>
                  </label>
                  <div className="st-da__role-card-btns">
                    <button
                      type="button"
                      className="st-btn st-btn--xs"
                      onClick={() => {
                        setSelectedRoleId(role.id);
                        setSection('permissions');
                      }}
                    >
                      去配权限 →
                    </button>
                    {!role.isSystem && config.roles.length > 1 && (
                      <button
                        type="button"
                        className="st-btn st-btn--ghost st-btn--xs"
                        onClick={() => handleDeleteRole(role.id)}
                      >
                        删除
                      </button>
                    )}
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* ────────────────── 3. 可视化权限分配 ────────────────── */}
      {section === 'permissions' && (
        <div className="st-da__body">
          <div className="st-da__toolbar-row">
            <div className="st-seg" role="group" aria-label="权限查看方式">
              <button
                type="button"
                className={permViewMode === 'by-role' ? 'is-active' : ''}
                onClick={() => setPermViewMode('by-role')}
              >
                按角色勾选
              </button>
              <button
                type="button"
                className={permViewMode === 'matrix' ? 'is-active' : ''}
                data-testid="studio-da-perm-matrix-btn"
                onClick={() => setPermViewMode('matrix')}
              >
                全局权限一览表
              </button>
            </div>

            {routes.length > 0 && (
              unimportedRoutes.length > 0 ? (
                <button
                  type="button"
                  className="st-btn st-btn--ghost st-btn--xs"
                  data-testid="studio-da-import-routes"
                  onClick={handleImportRoutesAsFeatures}
                  title="把当前项目扫描到且尚未导入的页面路由一键导入为可勾选权限"
                >
                  + 从项目页面导入权限（{unimportedRoutes.length}）
                </button>
              ) : (
                <span className="st-badge st-badge--linked" data-testid="studio-da-routes-imported">
                  已导入全部页面权限
                </span>
              )
            )}
          </div>

          {permViewMode === 'by-role' && selectedRole ? (
            <div className="st-da__perm-single">
              {/* 角色选择条 + 一键快捷模板 */}
              <div className="st-da__role-picker">
                <div className="st-da__role-pills">
                  {config.roles.map((role) => (
                    <button
                      key={role.id}
                      type="button"
                      className={`st-da__role-pill ${selectedRole.id === role.id ? 'is-active' : ''}`}
                      onClick={() => setSelectedRoleId(role.id)}
                    >
                      <span
                        className="st-da__role-dot"
                        style={{ background: roleColorHex(role.color) }}
                      />
                      <span>{role.name}</span>
                    </button>
                  ))}
                </div>
                <div className="st-da__quick-chips">
                  <span className="st-muted-xs">一键配置：</span>
                  <button
                    type="button"
                    className="st-btn st-btn--ghost st-btn--xs"
                    onClick={() => handleApplyRolePermissionPreset(selectedRole.id, 'all')}
                  >
                    全部允许
                  </button>
                  <button
                    type="button"
                    className="st-btn st-btn--ghost st-btn--xs"
                    onClick={() => handleApplyRolePermissionPreset(selectedRole.id, 'standard')}
                  >
                    常规读写（仅本人）
                  </button>
                  <button
                    type="button"
                    className="st-btn st-btn--ghost st-btn--xs"
                    onClick={() => handleApplyRolePermissionPreset(selectedRole.id, 'readonly')}
                  >
                    仅查看
                  </button>
                  <button
                    type="button"
                    className="st-btn st-btn--ghost st-btn--xs"
                    onClick={() => handleApplyRolePermissionPreset(selectedRole.id, 'none')}
                  >
                    全部清空
                  </button>
                </div>
              </div>

              {/* A. 数据表读写权限 */}
              <section className="st-da__perm-section">
                <div className="st-da__pane-head">
                  <strong>数据表操作权限（勾选允许「{selectedRole.name}」执行的操作）</strong>
                </div>
                <div className="st-da__perm-table-list">
                  {config.tables.map((tbl) => {
                    const perm = getRoleTablePerm(selectedRole.id, tbl.id);
                    return (
                      <div key={tbl.id} className="st-da__perm-table-row">
                        <div className="st-da__perm-table-name">
                          <strong>{tbl.label}</strong>
                          <span className="st-muted-xs mono">{tbl.name}</span>
                        </div>
                        <div className="st-da__perm-toggles">
                          {(
                            [
                              ['read', '查看'],
                              ['create', '新增'],
                              ['update', '修改'],
                              ['delete', '删除'],
                            ] as const
                          ).map(([key, text]) => (
                            <button
                              key={key}
                              type="button"
                              aria-pressed={perm[key]}
                              className={`st-da__toggle-pill ${perm[key] ? 'is-on' : ''}`}
                              onClick={() => handleToggleTablePerm(selectedRole.id, tbl.id, key)}
                            >
                              {perm[key] ? '✓ ' : ''}
                              {text}
                            </button>
                          ))}
                          <button
                            type="button"
                            aria-pressed={perm.ownOnly}
                            className={`st-da__toggle-pill st-da__toggle-pill--scope ${perm.ownOnly ? 'is-on' : ''}`}
                            title="开启后，该角色只能查看/修改自己创建的数据，看不到别人的"
                            onClick={() => handleToggleTablePerm(selectedRole.id, tbl.id, 'ownOnly')}
                          >
                            {perm.ownOnly ? '仅限本人数据' : '全部数据范围'}
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </section>

              {/* B. 页面与功能开关权限 */}
              <section className="st-da__perm-section">
                <div className="st-da__pane-head">
                  <strong>页面与功能权限（控制按钮、菜单与后台入口）</strong>
                </div>
                <div className="st-da__feature-grid">
                  {config.features.map((feat) => {
                    const enabled = getRoleFeaturePerm(selectedRole.id, feat.id);
                    return (
                      <div
                        key={feat.id}
                        className={`st-da__feature-card ${enabled ? 'is-on' : ''}`}
                        onClick={() => handleToggleFeaturePerm(selectedRole.id, feat.id)}
                      >
                        <div className="st-da__feature-card-top">
                          <label
                            className="st-da__check"
                            onClick={(e) => e.stopPropagation()}
                          >
                            <input
                              type="checkbox"
                              checked={enabled}
                              onChange={() => handleToggleFeaturePerm(selectedRole.id, feat.id)}
                            />
                            <strong>{feat.label}</strong>
                          </label>
                          <button
                            type="button"
                            className="st-btn st-btn--ghost st-btn--xs"
                            title="移除该权限项"
                            onClick={(e) => {
                              e.stopPropagation();
                              handleDeleteFeature(feat.id);
                            }}
                          >
                            ×
                          </button>
                        </div>
                        {feat.description && <p className="st-muted-xs">{feat.description}</p>}
                      </div>
                    );
                  })}
                </div>

                <div className="st-da__add-feature">
                  <input
                    type="text"
                    className="st-input st-input--xs"
                    value={newFeatureLabel}
                    placeholder="新增功能权限，如：审核发布内容、导出财务报表"
                    onChange={(e) => setNewFeatureLabel(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        handleAddFeature();
                      }
                    }}
                  />
                  <input
                    type="text"
                    className="st-input st-input--xs"
                    value={newFeatureDesc}
                    placeholder="一句话说明（选填）"
                    onChange={(e) => setNewFeatureDesc(e.target.value)}
                  />
                  <button
                    type="button"
                    className="st-btn st-btn--xs"
                    disabled={!newFeatureLabel.trim()}
                    onClick={handleAddFeature}
                  >
                    + 添加功能权限
                  </button>
                </div>
              </section>
            </div>
          ) : (
            /* 全局权限一览矩阵 */
            <div className="st-da__matrix-wrap" data-testid="studio-da-perm-matrix">
              <table className="st-da__matrix">
                <thead>
                  <tr>
                    <th>权限项目</th>
                    {config.roles.map((role) => (
                      <th key={role.id}>
                        <span
                          className="st-da__role-dot"
                          style={{ background: roleColorHex(role.color) }}
                        />{' '}
                        {role.name}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {config.tables.map((tbl) => (
                    <tr key={tbl.id}>
                      <td>
                        <strong>{tbl.label}</strong>
                        <div className="st-muted-xs mono">数据表 · {tbl.name}</div>
                      </td>
                      {config.roles.map((role) => {
                        const perm = getRoleTablePerm(role.id, tbl.id);
                        return (
                          <td key={role.id}>
                            <div className="st-da__matrix-pills">
                              {(
                                [
                                  ['read', '查'],
                                  ['create', '增'],
                                  ['update', '改'],
                                  ['delete', '删'],
                                ] as const
                              ).map(([key, short]) => (
                                <button
                                  key={key}
                                  type="button"
                                  className={`st-da__mini-pill ${perm[key] ? 'is-on' : ''}`}
                                  onClick={() => handleToggleTablePerm(role.id, tbl.id, key)}
                                >
                                  {short}
                                </button>
                              ))}
                            </div>
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                  {config.features.map((feat) => (
                    <tr key={feat.id}>
                      <td>
                        <strong>{feat.label}</strong>
                        <div className="st-muted-xs">功能权限</div>
                      </td>
                      {config.roles.map((role) => {
                        const enabled = getRoleFeaturePerm(role.id, feat.id);
                        return (
                          <td key={role.id}>
                            <button
                              type="button"
                              className={`st-da__mini-pill ${enabled ? 'is-on' : ''}`}
                              onClick={() => handleToggleFeaturePerm(role.id, feat.id)}
                            >
                              {enabled ? '允许' : '禁止'}
                            </button>
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* ────────────────── 4. 数据库（测试库 + 生产库 CRUD） ────────────────── */}
      {section === 'database' && (
        <StudioDatabasePanel
          api={api}
          project={project}
          config={config}
          dirty={dirty}
          onEnsureSaved={handleSave}
          onDatabaseStateChanged={onDatabaseStateChanged}
        />
      )}
    </div>
  );
}
