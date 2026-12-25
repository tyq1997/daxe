/**
 * Daxe Studio 可视化数据库管理后端（第 4 项「数据库」）。
 *
 * 支持双环境：
 * 1. `test`（临时测试数据库）：基于 `better-sqlite3` 存于 `<workspacePath>/.daxe/studio-test.db`，
 *    可一键根据「数据表管理」配置建表/同步新增字段并写入示例种子数据，也支持重置。
 * 2. `production`（生产数据库）：支持直连 PostgreSQL 或指定 SQLite 文件，
 *    配置存于 `<workspacePath>/.daxe/studio-database.local.json`（自动加入 `.gitignore`），
 *    所有响应与错误信息均严格脱敏，永不回传密码或带密码的连接串。
 */

import { spawn } from 'node:child_process';
import { randomBytes, randomInt, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import Database from 'better-sqlite3';
import { Client as PgClient } from 'pg';
import { z } from 'zod';
import { appError } from '../../http/errors.ts';
import { getStudioDataAccessState, type StudioDataField, type StudioDataTable } from './data-access.ts';

export const StudioDatabaseTargetSchema = z.enum(['test', 'production']);
export type StudioDatabaseTarget = z.infer<typeof StudioDatabaseTargetSchema>;

export const StudioProductionDbEngineSchema = z.enum(['postgres', 'sqlite', 'ssh_sqlite']);
export type StudioProductionDbEngine = z.infer<typeof StudioProductionDbEngineSchema>;

export const StudioDatabaseConfirmActionSchema = z.enum(['read', 'create', 'update', 'delete', 'query']);
export type StudioDatabaseConfirmAction = z.infer<typeof StudioDatabaseConfirmActionSchema>;

export const StudioDatabaseAccessPasswordSchema = z
  .object({
    action: z.enum(['set', 'remove']),
    currentPassword: z.string().max(128).optional(),
    newPassword: z.string().max(128).optional(),
  })
  .strict();

export const StudioDatabaseUnlockSchema = z
  .object({
    password: z.string().min(1, '请输入数据库访问密码').max(128),
  })
  .strict();

export const StudioDatabaseConfirmPrepareSchema = z
  .object({
    target: StudioDatabaseTargetSchema.default('test'),
    action: StudioDatabaseConfirmActionSchema,
    table: z.string().trim().max(128).optional(),
    summary: z.string().trim().max(500).optional(),
  })
  .strict();

export const StudioDatabaseProductionPatchSchema = z
  .object({
    engine: StudioProductionDbEngineSchema.default('postgres'),
    label: z.string().trim().max(120).optional(),
    connectionUrl: z.string().trim().max(2048).optional(),
    clearConnectionUrl: z.boolean().optional(),
    host: z.string().trim().max(255).optional(),
    port: z.coerce.number().int().min(1).max(65535).optional(),
    database: z.string().trim().max(128).optional(),
    username: z.string().trim().max(128).optional(),
    password: z.string().max(512).optional(),
    clearPassword: z.boolean().optional(),
    schema: z.string().trim().min(1).max(64).optional(),
    ssl: z.boolean().optional(),
    sqlitePath: z.string().trim().max(1024).optional(),
    sshHost: z.string().trim().max(255).optional(),
    sshPort: z.coerce.number().int().min(1).max(65535).optional(),
    sshUsername: z.string().trim().max(128).optional(),
    sshPrivateKeyPath: z.string().trim().max(512).optional(),
    apiUrl: z
      .string()
      .trim()
      .max(512)
      .refine((v) => {
        if (!v) return true;
        try {
          const parsed = new URL(v);
          return parsed.protocol === 'http:' || parsed.protocol === 'https:';
        } catch {
          return false;
        }
      }, '预览接口地址必须以 http:// 或 https:// 开头')
      .optional(),
    readOnly: z.boolean().optional(),
  })
  .strict();

export const StudioDatabaseConfigPatchSchema = z
  .object({
    activeTarget: StudioDatabaseTargetSchema.optional(),
    lastConnectedTarget: StudioDatabaseTargetSchema.nullable().optional(),
    lastConnectedAt: z.string().max(64).nullable().optional(),
    production: StudioDatabaseProductionPatchSchema.optional(),
  })
  .strict();

export type StudioDatabaseConfigPatch = z.infer<typeof StudioDatabaseConfigPatchSchema>;

export const StudioTestDbInitSchema = z
  .object({
    reset: z.boolean().optional(),
    seed: z.boolean().optional(),
  })
  .strict();

export const StudioDatabaseTargetQuerySchema = z
  .object({
    target: StudioDatabaseTargetSchema.default('test'),
  })
  .strict();

export const StudioDatabaseRowsQuerySchema = z
  .object({
    target: StudioDatabaseTargetSchema.default('test'),
    page: z.coerce.number().int().min(1).max(10_000).default(1),
    pageSize: z.coerce.number().int().min(1).max(200).default(25),
    search: z.string().max(200).optional(),
    orderBy: z.string().max(128).optional(),
    orderDir: z.enum(['asc', 'desc']).default('asc'),
  })
  .strict();

export const StudioDatabaseRowInsertSchema = z
  .object({
    target: StudioDatabaseTargetSchema.default('test'),
    values: z.record(z.string(), z.unknown()),
  })
  .strict();

export const StudioDatabaseRowUpdateSchema = z
  .object({
    target: StudioDatabaseTargetSchema.default('test'),
    match: z.record(z.string(), z.unknown()).refine((m) => Object.keys(m).length > 0, {
      message: '缺少用于定位记录的主键条件 match',
    }),
    values: z.record(z.string(), z.unknown()).refine((v) => Object.keys(v).length > 0, {
      message: '缺少要更新的字段 values',
    }),
  })
  .strict();

export const StudioDatabaseRowDeleteSchema = z
  .object({
    target: StudioDatabaseTargetSchema.default('test'),
    match: z.record(z.string(), z.unknown()).refine((m) => Object.keys(m).length > 0, {
      message: '缺少用于定位记录的主键条件 match',
    }),
  })
  .strict();

export const StudioDatabaseSqlQuerySchema = z
  .object({
    target: StudioDatabaseTargetSchema.default('test'),
    sql: z.string().trim().min(1, 'SQL 不能为空').max(20_000),
    confirmWrite: z.boolean().optional(),
  })
  .strict();

export const StudioDatabaseBackupCreateSchema = z
  .object({
    target: StudioDatabaseTargetSchema.default('test'),
    note: z.string().trim().max(200).optional(),
  })
  .strict();

export const StudioDatabaseBackupListQuerySchema = z
  .object({
    target: StudioDatabaseTargetSchema.optional(),
  })
  .strict();

export interface StudioDatabaseBackupItem {
  id: string;
  target: StudioDatabaseTarget;
  engine: 'sqlite' | 'ssh_sqlite' | 'postgres';
  fileName: string;
  filePath: string;
  sizeBytes: number;
  tableCount: number | null;
  createdAt: string;
  note: string;
}

interface StoredProductionDbConfig {
  engine: StudioProductionDbEngine;
  label: string;
  connectionUrl: string;
  host: string;
  port: number;
  database: string;
  username: string;
  password: string;
  schema: string;
  ssl: boolean;
  sqlitePath: string;
  sshHost: string;
  sshPort: number;
  sshUsername: string;
  sshPrivateKeyPath: string;
  apiUrl: string;
  readOnly: boolean;
}

interface StoredAccessGuard {
  enabled: boolean;
  passwordHash: string;
  salt: string;
  updatedAt?: string;
}

interface StoredDatabaseLocalConfig {
  version: 1;
  activeTarget: StudioDatabaseTarget;
  lastConnectedTarget?: StudioDatabaseTarget | null;
  lastConnectedAt?: string | null;
  production: StoredProductionDbConfig;
  accessGuard?: StoredAccessGuard;
  updatedAt?: string;
}

export interface StudioDatabaseColumnInfo {
  name: string;
  type: string;
  nullable: boolean;
  primaryKey: boolean;
  defaultValue: string | null;
}

export interface StudioDatabaseTableInfo {
  name: string;
  rowCount: number;
  columns: StudioDatabaseColumnInfo[];
}

export interface StudioDatabaseProductionConfigView {
  configured: boolean;
  engine: StudioProductionDbEngine;
  label: string;
  host: string;
  port: number;
  database: string;
  username: string;
  schema: string;
  ssl: boolean;
  sqlitePath: string;
  sshHost: string;
  sshPort: number;
  sshUsername: string;
  sshPrivateKeyPath: string;
  apiUrl: string;
  readOnly: boolean;
  hasPassword: boolean;
  hasConnectionUrl: boolean;
  maskedConnectionUrl: string;
}

export interface StudioDatabaseAccessGuardView {
  enabled: boolean;
  unlocked: boolean;
  unlockExpiresAt: string | null;
  updatedAt: string | null;
}

export interface StudioDatabaseConfirmChallenge {
  confirmId: string;
  code: string;
  target: StudioDatabaseTarget;
  action: StudioDatabaseConfirmAction;
  table: string;
  summary: string;
  expiresAt: string;
}

export interface StudioPreviewDataSourceInfo {
  target: StudioDatabaseTarget;
  effectiveMode: 'production_api' | 'production_direct_db' | 'local_test';
  apiTarget: string | null;
  label: string;
}

export interface StudioDatabaseState {
  activeTarget: StudioDatabaseTarget;
  lastConnectedTarget: StudioDatabaseTarget | null;
  lastConnectedAt: string | null;
  testDb: {
    exists: boolean;
    filePath: string;
    sizeBytes: number;
    tableCount: number;
    updatedAt: string | null;
  };
  production: StudioDatabaseProductionConfigView;
  accessGuard: StudioDatabaseAccessGuardView;
  previewDataSource?: StudioPreviewDataSourceInfo;
}

export interface StudioDatabaseTestResult {
  ok: boolean;
  engine: StudioProductionDbEngine;
  latencyMs: number;
  serverVersion: string;
  tableCount: number;
  message: string;
}

export interface StudioDatabaseInitResult {
  ok: boolean;
  filePath: string;
  sizeBytes: number;
  tablesCreated: number;
  columnsAdded: number;
  rowsSeeded: number;
  tables: StudioDatabaseTableInfo[];
}

export interface StudioDatabaseRowsPage {
  target: StudioDatabaseTarget;
  table: string;
  columns: StudioDatabaseColumnInfo[];
  primaryKeys: string[];
  syntheticKey: string | null;
  rows: Record<string, unknown>[];
  total: number;
  page: number;
  pageSize: number;
  readOnly: boolean;
}

export interface StudioDatabaseQueryResult {
  target: StudioDatabaseTarget;
  columns: string[];
  rows: Record<string, unknown>[];
  rowCount: number;
  changes: number | null;
  durationMs: number;
  isWrite: boolean;
}

const DB_CONFIG_REL_PATH = join('.daxe', 'studio-database.local.json');
const TEST_DB_REL_PATH = join('.daxe', 'studio-test.db');
const BACKUPS_REL_DIR = join('.daxe', 'backups');
const BACKUPS_MANIFEST_FILE = 'index.json';
const IDENT_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const GITIGNORE_ENTRIES = [
  '.daxe/*.local.json',
  '.daxe/*.db',
  '.daxe/*.db-wal',
  '.daxe/*.db-shm',
  '.daxe/backups/',
];

const DEFAULT_PRODUCTION_CONFIG: StoredProductionDbConfig = {
  engine: 'postgres',
  label: '生产数据库',
  connectionUrl: '',
  host: '',
  port: 5432,
  database: '',
  username: '',
  password: '',
  schema: 'public',
  ssl: false,
  sqlitePath: '',
  sshHost: '',
  sshPort: 22,
  sshUsername: 'root',
  sshPrivateKeyPath: '',
  apiUrl: '',
  readOnly: false,
};

const ACCESS_UNLOCK_TTL_MS = 30 * 60_000;
const CONFIRM_CHALLENGE_TTL_MS = 120_000;

interface UnlockSessionEntry {
  workspaceKey: string;
  expiresAt: number;
}

interface PendingConfirmEntry {
  workspaceKey: string;
  target: StudioDatabaseTarget;
  action: StudioDatabaseConfirmAction;
  table: string;
  summary: string;
  code: string;
  expiresAt: number;
}

const unlockedSessions = new Map<string, UnlockSessionEntry>();
const pendingConfirmations = new Map<string, PendingConfirmEntry>();

function workspaceKeyOf(workspacePath: string): string {
  return resolve(workspacePath).toLowerCase();
}

function hashAccessPassword(password: string, salt?: string): { salt: string; hash: string } {
  const actualSalt = salt ?? randomBytes(16).toString('hex');
  const hash = scryptSync(password, actualSalt, 64).toString('hex');
  return { salt: actualSalt, hash };
}

function verifyAccessPassword(password: string, guard: StoredAccessGuard): boolean {
  if (!guard.enabled || !guard.passwordHash || !guard.salt) return false;
  try {
    const derived = scryptSync(password, guard.salt, 64);
    const expected = Buffer.from(guard.passwordHash, 'hex');
    if (derived.length !== expected.length) return false;
    return timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

function purgeExpiredGuardState(): void {
  const now = Date.now();
  for (const [token, entry] of unlockedSessions.entries()) {
    if (entry.expiresAt <= now) unlockedSessions.delete(token);
  }
  for (const [id, entry] of pendingConfirmations.entries()) {
    if (entry.expiresAt <= now) pendingConfirmations.delete(id);
  }
}

function revokeWorkspaceUnlockTokens(workspaceKey: string): void {
  for (const [token, entry] of unlockedSessions.entries()) {
    if (entry.workspaceKey === workspaceKey) unlockedSessions.delete(token);
  }
}

function findValidUnlockSession(workspacePath: string, unlockToken?: string): UnlockSessionEntry | null {
  if (!unlockToken) return null;
  purgeExpiredGuardState();
  const entry = unlockedSessions.get(unlockToken);
  if (!entry) return null;
  if (entry.workspaceKey !== workspaceKeyOf(workspacePath)) return null;
  if (entry.expiresAt <= Date.now()) {
    unlockedSessions.delete(unlockToken);
    return null;
  }
  return entry;
}

function issueUnlockToken(workspacePath: string): { unlockToken: string; expiresAt: string } {
  purgeExpiredGuardState();
  const unlockToken = randomBytes(24).toString('hex');
  const expiresAtMs = Date.now() + ACCESS_UNLOCK_TTL_MS;
  unlockedSessions.set(unlockToken, {
    workspaceKey: workspaceKeyOf(workspacePath),
    expiresAt: expiresAtMs,
  });
  return { unlockToken, expiresAt: new Date(expiresAtMs).toISOString() };
}

function defaultLocalConfig(): StoredDatabaseLocalConfig {
  return {
    version: 1,
    activeTarget: 'test',
    production: { ...DEFAULT_PRODUCTION_CONFIG },
  };
}

function assertSafeIdentifier(name: string, kind: string): string {
  const trimmed = name.trim();
  if (!IDENT_PATTERN.test(trimmed)) {
    throw appError('VALIDATION_ERROR', `非法的${kind}标识：${trimmed}`);
  }
  return trimmed;
}

function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

function redactDbError(raw: unknown): string {
  const msg = raw instanceof Error ? raw.message : String(raw);
  return msg
    .replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^:\s/]+:)[^@\s/]+(@)/g, '$1***$2')
    .replace(/(password\s*=\s*)([^\s;]+)/gi, '$1***');
}

function maskConnectionUrl(url: string): string {
  if (!url.trim()) return '';
  try {
    const parsed = new URL(url.trim());
    if (parsed.password) {
      parsed.password = '***';
    }
    return parsed.toString();
  } catch {
    return url.replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^:\s/]+:)[^@\s/]+(@)/g, '$1***$2');
  }
}

function ensureDatabaseGitignore(workspacePath: string): void {
  try {
    const gitignorePath = join(workspacePath, '.gitignore');
    let content = existsSync(gitignorePath) ? readFileSync(gitignorePath, 'utf8') : '';
    const existingLines = new Set(
      content.split(/\r?\n/).map((line) => line.trim()),
    );
    const missing = GITIGNORE_ENTRIES.filter((entry) => !existingLines.has(entry));
    if (missing.length === 0) return;
    const prefix = content && !content.endsWith('\n') ? '\n' : '';
    const block = `${prefix}${content ? '\n' : ''}# Daxe Studio local database files\n${missing.join('\n')}\n`;
    writeFileSync(gitignorePath, `${content}${block}`, 'utf8');
  } catch {
    // 忽略 .gitignore 写入失败，不阻塞核心数据库能力
  }
}

function readLocalConfig(workspacePath: string): StoredDatabaseLocalConfig {
  const configPath = join(workspacePath, DB_CONFIG_REL_PATH);
  if (!existsSync(configPath)) return defaultLocalConfig();
  try {
    const raw = JSON.parse(readFileSync(configPath, 'utf8')) as Partial<StoredDatabaseLocalConfig>;
    const prod = raw.production ?? ({} as Partial<StoredProductionDbConfig>);
    const engine: StudioProductionDbEngine =
      prod.engine === 'ssh_sqlite' ? 'ssh_sqlite' : prod.engine === 'sqlite' ? 'sqlite' : 'postgres';
    const guard = raw.accessGuard;
    return {
      version: 1,
      activeTarget: raw.activeTarget === 'production' ? 'production' : 'test',
      lastConnectedTarget:
        raw.lastConnectedTarget === 'production' || raw.lastConnectedTarget === 'test'
          ? raw.lastConnectedTarget
          : null,
      lastConnectedAt: typeof raw.lastConnectedAt === 'string' ? raw.lastConnectedAt : null,
      production: {
        engine,
        label: typeof prod.label === 'string' && prod.label.trim() ? prod.label.trim() : '生产数据库',
        connectionUrl: typeof prod.connectionUrl === 'string' ? prod.connectionUrl : '',
        host: typeof prod.host === 'string' ? prod.host : '',
        port: typeof prod.port === 'number' && Number.isFinite(prod.port) ? prod.port : 5432,
        database: typeof prod.database === 'string' ? prod.database : '',
        username: typeof prod.username === 'string' ? prod.username : '',
        password: typeof prod.password === 'string' ? prod.password : '',
        schema: typeof prod.schema === 'string' && prod.schema.trim() ? prod.schema.trim() : 'public',
        ssl: Boolean(prod.ssl),
        sqlitePath: typeof prod.sqlitePath === 'string' ? prod.sqlitePath : '',
        sshHost: typeof prod.sshHost === 'string' ? prod.sshHost : '',
        sshPort: typeof prod.sshPort === 'number' && Number.isFinite(prod.sshPort) ? prod.sshPort : 22,
        sshUsername: typeof prod.sshUsername === 'string' && prod.sshUsername.trim() ? prod.sshUsername.trim() : 'root',
        sshPrivateKeyPath: typeof prod.sshPrivateKeyPath === 'string' ? prod.sshPrivateKeyPath : '',
        apiUrl: typeof prod.apiUrl === 'string' ? prod.apiUrl : '',
        readOnly: Boolean(prod.readOnly),
      },
      ...(guard && guard.enabled && typeof guard.passwordHash === 'string' && typeof guard.salt === 'string'
        ? {
            accessGuard: {
              enabled: true,
              passwordHash: guard.passwordHash,
              salt: guard.salt,
              ...(typeof guard.updatedAt === 'string' ? { updatedAt: guard.updatedAt } : {}),
            },
          }
        : {}),
      ...(typeof raw.updatedAt === 'string' ? { updatedAt: raw.updatedAt } : {}),
    };
  } catch {
    return defaultLocalConfig();
  }
}

function writeLocalConfig(workspacePath: string, config: StoredDatabaseLocalConfig): void {
  const configPath = join(workspacePath, DB_CONFIG_REL_PATH);
  mkdirSync(dirname(configPath), { recursive: true });
  ensureDatabaseGitignore(workspacePath);
  const payload: StoredDatabaseLocalConfig = {
    ...config,
    updatedAt: new Date().toISOString(),
  };
  writeFileSync(configPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
}

function isProductionConfigured(prod: StoredProductionDbConfig): boolean {
  if (prod.engine === 'sqlite') {
    return Boolean(prod.sqlitePath.trim());
  }
  if (prod.engine === 'ssh_sqlite') {
    return Boolean(prod.sshHost.trim() && prod.sshUsername.trim() && prod.sqlitePath.trim());
  }
  return Boolean(prod.connectionUrl.trim() || (prod.host.trim() && prod.database.trim()));
}

function sanitizeProductionConfig(
  prod: StoredProductionDbConfig,
  redactConnectionDetails = false,
): StudioDatabaseProductionConfigView {
  return {
    configured: isProductionConfigured(prod),
    engine: prod.engine,
    label: prod.label || '生产数据库',
    host: redactConnectionDetails ? '' : prod.host,
    port: prod.port,
    database: prod.database,
    username: redactConnectionDetails ? '' : prod.username,
    schema: prod.schema || 'public',
    ssl: prod.ssl,
    sqlitePath: redactConnectionDetails ? '' : prod.sqlitePath,
    sshHost: redactConnectionDetails ? '' : prod.sshHost,
    sshPort: prod.sshPort || 22,
    sshUsername: redactConnectionDetails ? '' : prod.sshUsername,
    sshPrivateKeyPath: redactConnectionDetails ? '' : prod.sshPrivateKeyPath,
    apiUrl: redactConnectionDetails ? '' : prod.apiUrl,
    readOnly: prod.readOnly,
    hasPassword: Boolean(prod.password),
    hasConnectionUrl: Boolean(prod.connectionUrl.trim()),
    maskedConnectionUrl: redactConnectionDetails
      ? (prod.connectionUrl.trim() ? '***' : '')
      : maskConnectionUrl(prod.connectionUrl),
  };
}

function testDbFilePath(workspacePath: string): string {
  return join(workspacePath, TEST_DB_REL_PATH);
}

function resolveProductionSqlitePath(workspacePath: string, sqlitePath: string): string {
  const trimmed = sqlitePath.trim();
  if (!trimmed) {
    throw appError('VALIDATION_ERROR', '请先填写生产 SQLite 数据库文件路径');
  }
  return isAbsolute(trimmed) ? resolve(trimmed) : resolve(workspacePath, trimmed);
}

function mergeProductionPatch(
  current: StoredProductionDbConfig,
  patch: z.infer<typeof StudioDatabaseProductionPatchSchema>,
): StoredProductionDbConfig {
  const next: StoredProductionDbConfig = {
    engine: patch.engine ?? current.engine,
    label: patch.label !== undefined ? (patch.label || '生产数据库') : current.label,
    connectionUrl: patch.clearConnectionUrl
      ? ''
      : patch.connectionUrl !== undefined && patch.connectionUrl !== ''
        ? patch.connectionUrl
        : current.connectionUrl,
    host: patch.host !== undefined ? patch.host : current.host,
    port: patch.port !== undefined ? patch.port : current.port,
    database: patch.database !== undefined ? patch.database : current.database,
    username: patch.username !== undefined ? patch.username : current.username,
    password: patch.clearPassword
      ? ''
      : patch.password !== undefined && patch.password !== ''
        ? patch.password
        : current.password,
    schema: patch.schema !== undefined ? patch.schema : current.schema,
    ssl: patch.ssl !== undefined ? patch.ssl : current.ssl,
    sqlitePath: patch.sqlitePath !== undefined ? patch.sqlitePath : current.sqlitePath,
    sshHost: patch.sshHost !== undefined ? patch.sshHost : current.sshHost,
    sshPort: patch.sshPort !== undefined ? patch.sshPort : (current.sshPort || 22),
    sshUsername: patch.sshUsername !== undefined ? patch.sshUsername : (current.sshUsername || 'root'),
    sshPrivateKeyPath: patch.sshPrivateKeyPath !== undefined ? patch.sshPrivateKeyPath : current.sshPrivateKeyPath,
    apiUrl: patch.apiUrl !== undefined ? patch.apiUrl : current.apiUrl,
    readOnly: patch.readOnly !== undefined ? patch.readOnly : current.readOnly,
  };
  if (next.schema && !IDENT_PATTERN.test(next.schema)) {
    throw appError('VALIDATION_ERROR', `非法的 Schema 名称：${next.schema}`);
  }
  return next;
}

function normalizeSqlValue(value: unknown, sqlite = false): unknown {
  if (value === undefined) return null;
  if (value === null) return null;
  if (typeof value === 'boolean') return sqlite ? (value ? 1 : 0) : value;
  if (typeof value === 'object') return JSON.stringify(value);
  return value;
}

function isReadOnlySql(sql: string): boolean {
  const stripped = sql
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\r\n]*/g, ' ')
    .trim();
  if (!stripped) return true;
  // 禁止多语句夹带写操作（允许末尾单个分号）
  const body = stripped.replace(/;\s*$/, '');
  if (body.includes(';')) return false;
  const first = body.split(/\s+/)[0]?.toUpperCase() ?? '';
  if (!['SELECT', 'PRAGMA', 'EXPLAIN', 'SHOW', 'WITH'].includes(first)) return false;
  if (first === 'WITH' && /\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE)\b/i.test(body)) {
    return false;
  }
  if (first === 'PRAGMA' && body.includes('=')) return false;
  return true;
}

function sqliteTypeForField(field: StudioDataField): string {
  switch (field.type) {
    case 'number':
      return 'REAL';
    case 'boolean':
      return 'INTEGER';
    default:
      return 'TEXT';
  }
}

function sampleValueForField(
  field: StudioDataField,
  rowIndex: number,
  table: StudioDataTable,
  seededIdsByTableId: Map<string, string[]>,
): unknown {
  const fname = field.name.toLowerCase();
  const label = field.label.toLowerCase();
  if (field.type === 'boolean') {
    return rowIndex === 2 ? 0 : 1;
  }
  if (field.type === 'number') {
    if (fname.includes('price') || fname.includes('amount') || label.includes('价') || label.includes('金额')) {
      return Number(((rowIndex + 1) * 99.5).toFixed(2));
    }
    if (fname.includes('stock') || label.includes('库存')) {
      return (rowIndex + 1) * 20;
    }
    return (rowIndex + 1) * 10;
  }
  if (field.type === 'enum') {
    if (field.options && field.options.length > 0) {
      return field.options[rowIndex % field.options.length]!;
    }
    return field.defaultValue || `选项${rowIndex + 1}`;
  }
  if (field.type === 'datetime') {
    return new Date(Date.now() - (3 - rowIndex) * 86_400_000).toISOString();
  }
  if (field.type === 'relation') {
    const relIds = field.relationTableId ? seededIdsByTableId.get(field.relationTableId) : undefined;
    if (relIds && relIds.length > 0) {
      return relIds[rowIndex % relIds.length]!;
    }
    return `ref_${rowIndex + 1}`;
  }
  if (field.type === 'file') {
    return `https://example.com/assets/${table.name}_${rowIndex + 1}.png`;
  }
  if (fname.includes('email') || label.includes('邮箱')) {
    return `demo${rowIndex + 1}@example.com`;
  }
  if (fname.includes('order_no') || label.includes('订单编号')) {
    return `ORD-2026120${rowIndex + 1}`;
  }
  if (fname.includes('name') || label.includes('姓名') || label.includes('昵称')) {
    return ['张三（示例）', '李四（示例）', '王五（示例）'][rowIndex % 3]!;
  }
  if (fname.includes('title') || label.includes('标题')) {
    return [`${table.label}示例 A`, `${table.label}示例 B`, `${table.label}示例 C`][rowIndex % 3]!;
  }
  if (field.type === 'longtext') {
    return `这是「${table.label}」自动生成的第 ${rowIndex + 1} 条测试记录，可在工作台直接修改或删除。`;
  }
  if (field.defaultValue) return field.defaultValue;
  return `${field.label} ${rowIndex + 1}`;
}

function withSqliteDb<T>(filePath: string, fn: (db: Database.Database) => T): T {
  const db = new Database(filePath);
  try {
    db.pragma('foreign_keys = OFF');
    return fn(db);
  } finally {
    db.close();
  }
}

function sqliteListTables(db: Database.Database): StudioDatabaseTableInfo[] {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC")
    .all() as Array<{ name: string }>;
  return rows.map(({ name }) => {
    const quoted = quoteIdent(name);
    const colRows = db.prepare(`PRAGMA table_info(${quoted})`).all() as Array<{
      name: string;
      type: string;
      notnull: number;
      pk: number;
      dflt_value: string | null;
    }>;
    const countRow = db.prepare(`SELECT COUNT(*) AS cnt FROM ${quoted}`).get() as { cnt: number };
    return {
      name,
      rowCount: Number(countRow?.cnt ?? 0),
      columns: colRows.map((col) => ({
        name: col.name,
        type: col.type || 'TEXT',
        nullable: col.notnull === 0 && col.pk === 0,
        primaryKey: col.pk > 0,
        defaultValue: col.dflt_value ?? null,
      })),
    };
  });
}

function sqliteGetTableInfo(db: Database.Database, tableName: string): StudioDatabaseTableInfo {
  const exists = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName) as { name: string } | undefined;
  if (!exists) {
    throw appError('NOT_FOUND', `数据表不存在：${tableName}`);
  }
  const quoted = quoteIdent(tableName);
  const colRows = db.prepare(`PRAGMA table_info(${quoted})`).all() as Array<{
    name: string;
    type: string;
    notnull: number;
    pk: number;
    dflt_value: string | null;
  }>;
  const countRow = db.prepare(`SELECT COUNT(*) AS cnt FROM ${quoted}`).get() as { cnt: number };
  return {
    name: tableName,
    rowCount: Number(countRow?.cnt ?? 0),
    columns: colRows.map((col) => ({
      name: col.name,
      type: col.type || 'TEXT',
      nullable: col.notnull === 0 && col.pk === 0,
      primaryKey: col.pk > 0,
      defaultValue: col.dflt_value ?? null,
    })),
  };
}

function sqliteListRows(
  db: Database.Database,
  tableName: string,
  target: StudioDatabaseTarget,
  readOnly: boolean,
  params: z.infer<typeof StudioDatabaseRowsQuerySchema>,
): StudioDatabaseRowsPage {
  const info = sqliteGetTableInfo(db, tableName);
  const quotedTable = quoteIdent(tableName);
  const primaryKeys = info.columns.filter((c) => c.primaryKey).map((c) => c.name);
  const syntheticKey = primaryKeys.length === 0 ? '_studio_rowid_' : null;
  const colNames = info.columns.map((c) => c.name);

  let whereSql = '';
  const whereArgs: unknown[] = [];
  const search = params.search?.trim();
  if (search && colNames.length > 0) {
    const like = `%${search}%`;
    const conds = colNames.map((c) => `CAST(${quoteIdent(c)} AS TEXT) LIKE ?`);
    whereSql = ` WHERE (${conds.join(' OR ')})`;
    for (let i = 0; i < colNames.length; i += 1) whereArgs.push(like);
  }

  let orderSql = '';
  if (params.orderBy && colNames.includes(params.orderBy)) {
    orderSql = ` ORDER BY ${quoteIdent(params.orderBy)} ${params.orderDir === 'desc' ? 'DESC' : 'ASC'}`;
  } else if (primaryKeys.length > 0) {
    orderSql = ` ORDER BY ${quoteIdent(primaryKeys[0]!)} ASC`;
  }

  const totalRow = db
    .prepare(`SELECT COUNT(*) AS cnt FROM ${quotedTable}${whereSql}`)
    .get(...whereArgs) as { cnt: number };
  const total = Number(totalRow?.cnt ?? 0);
  const offset = (params.page - 1) * params.pageSize;
  const selectExpr = syntheticKey ? `rowid AS ${quoteIdent(syntheticKey)}, *` : '*';
  const rows = db
    .prepare(`SELECT ${selectExpr} FROM ${quotedTable}${whereSql}${orderSql} LIMIT ? OFFSET ?`)
    .all(...whereArgs, params.pageSize, offset) as Record<string, unknown>[];

  return {
    target,
    table: tableName,
    columns: info.columns,
    primaryKeys,
    syntheticKey,
    rows,
    total,
    page: params.page,
    pageSize: params.pageSize,
    readOnly,
  };
}

function sqliteInsertRow(
  db: Database.Database,
  tableName: string,
  rawValues: Record<string, unknown>,
): Record<string, unknown> {
  const info = sqliteGetTableInfo(db, tableName);
  const colMap = new Map(info.columns.map((c) => [c.name, c]));
  const data: Record<string, unknown> = {};

  for (const [k, v] of Object.entries(rawValues)) {
    if (k === '_studio_rowid_') continue;
    if (!colMap.has(k)) {
      throw appError('VALIDATION_ERROR', `字段不存在：${k}`);
    }
    data[k] = normalizeSqlValue(v, true);
  }

  const idCol = colMap.get('id');
  if (idCol?.primaryKey && (data['id'] === undefined || data['id'] === null || data['id'] === '')) {
    const typeUpper = idCol.type.toUpperCase();
    if (!typeUpper.includes('INT')) {
      data['id'] = randomUUID().slice(0, 12);
    }
  }

  const keys = Object.keys(data);
  const quotedTable = quoteIdent(tableName);
  let insertedRowId: number | bigint;
  if (keys.length === 0) {
    const res = db.prepare(`INSERT INTO ${quotedTable} DEFAULT VALUES`).run();
    insertedRowId = res.lastInsertRowid;
  } else {
    const colsSql = keys.map(quoteIdent).join(', ');
    const placeholders = keys.map(() => '?').join(', ');
    const res = db
      .prepare(`INSERT INTO ${quotedTable} (${colsSql}) VALUES (${placeholders})`)
      .run(...keys.map((k) => data[k]));
    insertedRowId = res.lastInsertRowid;
  }
  const fetched = db
    .prepare(`SELECT * FROM ${quotedTable} WHERE rowid = ?`)
    .get(insertedRowId) as Record<string, unknown> | undefined;
  return fetched ?? data;
}

function sqliteBuildWhere(
  colSet: Set<string>,
  match: Record<string, unknown>,
): { whereSql: string; args: unknown[] } {
  const conds: string[] = [];
  const args: unknown[] = [];
  for (const [k, v] of Object.entries(match)) {
    if (k === '_studio_rowid_') {
      conds.push('rowid = ?');
      args.push(v);
      continue;
    }
    if (!colSet.has(k)) {
      throw appError('VALIDATION_ERROR', `匹配字段不存在：${k}`);
    }
    if (v === null) {
      conds.push(`${quoteIdent(k)} IS NULL`);
    } else {
      conds.push(`${quoteIdent(k)} = ?`);
      args.push(normalizeSqlValue(v, true));
    }
  }
  if (conds.length === 0) {
    throw appError('VALIDATION_ERROR', '缺少有效的定位条件');
  }
  return { whereSql: conds.join(' AND '), args };
}

function sqliteUpdateRow(
  db: Database.Database,
  tableName: string,
  match: Record<string, unknown>,
  rawValues: Record<string, unknown>,
): { changes: number } {
  const info = sqliteGetTableInfo(db, tableName);
  const colSet = new Set(info.columns.map((c) => c.name));
  const setKeys: string[] = [];
  const setArgs: unknown[] = [];
  for (const [k, v] of Object.entries(rawValues)) {
    if (k === '_studio_rowid_') continue;
    if (!colSet.has(k)) {
      throw appError('VALIDATION_ERROR', `字段不存在：${k}`);
    }
    setKeys.push(`${quoteIdent(k)} = ?`);
    setArgs.push(normalizeSqlValue(v, true));
  }
  if (setKeys.length === 0) {
    throw appError('VALIDATION_ERROR', '没有可更新的字段');
  }
  const { whereSql, args: whereArgs } = sqliteBuildWhere(colSet, match);
  const res = db
    .prepare(`UPDATE ${quoteIdent(tableName)} SET ${setKeys.join(', ')} WHERE ${whereSql}`)
    .run(...setArgs, ...whereArgs);
  return { changes: res.changes };
}

function sqliteDeleteRow(
  db: Database.Database,
  tableName: string,
  match: Record<string, unknown>,
): { changes: number } {
  const info = sqliteGetTableInfo(db, tableName);
  const colSet = new Set(info.columns.map((c) => c.name));
  const { whereSql, args } = sqliteBuildWhere(colSet, match);
  const res = db
    .prepare(`DELETE FROM ${quoteIdent(tableName)} WHERE ${whereSql}`)
    .run(...args);
  return { changes: res.changes };
}

function sqliteExecuteSql(
  db: Database.Database,
  sql: string,
  target: StudioDatabaseTarget,
): StudioDatabaseQueryResult {
  const start = Date.now();
  const readOnlySql = isReadOnlySql(sql);
  if (readOnlySql) {
    const stmt = db.prepare(sql);
    const rows = stmt.all() as Record<string, unknown>[];
    const columns = rows.length > 0 ? Object.keys(rows[0]!) : [];
    return {
      target,
      columns,
      rows,
      rowCount: rows.length,
      changes: null,
      durationMs: Date.now() - start,
      isWrite: false,
    };
  }
  const res = db.prepare(sql).run();
  return {
    target,
    columns: [],
    rows: [],
    rowCount: 0,
    changes: res.changes,
    durationMs: Date.now() - start,
    isWrite: true,
  };
}

async function withPgClient<T>(
  prod: StoredProductionDbConfig,
  fn: (client: PgClient) => Promise<T>,
): Promise<T> {
  if (!isProductionConfigured(prod)) {
    throw appError('VALIDATION_ERROR', '请先配置并保存生产数据库连接信息');
  }
  const ssl = prod.ssl ? { rejectUnauthorized: false } : false;
  const client = prod.connectionUrl.trim()
    ? new PgClient({
        connectionString: prod.connectionUrl.trim(),
        ssl,
        connectionTimeoutMillis: 8_000,
        statement_timeout: 15_000,
      })
    : new PgClient({
        host: prod.host.trim(),
        port: prod.port || 5432,
        database: prod.database.trim(),
        user: prod.username.trim(),
        password: prod.password,
        ssl,
        connectionTimeoutMillis: 8_000,
        statement_timeout: 15_000,
      });

  try {
    await client.connect();
  } catch (err) {
    throw appError('CONFLICT', `连接 PostgreSQL 失败：${redactDbError(err)}`);
  }

  try {
    return await fn(client);
  } catch (err) {
    if (err instanceof Error && 'code' in err && typeof (err as { code?: unknown }).code === 'string') {
      const code = (err as { code: string }).code;
      if (['NOT_FOUND', 'VALIDATION_ERROR', 'FORBIDDEN', 'CONFLICT'].includes(code)) {
        throw err;
      }
    }
    throw appError('CONFLICT', `PostgreSQL 执行失败：${redactDbError(err)}`);
  } finally {
    await client.end().catch(() => {});
  }
}

async function pgGetTableColumns(
  client: PgClient,
  schema: string,
  tableName: string,
): Promise<{ columns: StudioDatabaseColumnInfo[]; primaryKeys: string[] }> {
  const existsRes = await client.query<{ exists: boolean }>(
    `SELECT EXISTS (
       SELECT 1 FROM information_schema.tables
       WHERE table_schema = $1 AND table_name = $2 AND table_type = 'BASE TABLE'
     ) AS exists`,
    [schema, tableName],
  );
  if (!existsRes.rows[0]?.exists) {
    throw appError('NOT_FOUND', `数据表不存在：${schema}.${tableName}`);
  }

  const colRes = await client.query<{
    column_name: string;
    data_type: string;
    is_nullable: string;
    column_default: string | null;
  }>(
    `SELECT column_name, data_type, is_nullable, column_default
     FROM information_schema.columns
     WHERE table_schema = $1 AND table_name = $2
     ORDER BY ordinal_position ASC`,
    [schema, tableName],
  );

  const pkRes = await client.query<{ attname: string }>(
    `SELECT a.attname
     FROM pg_index i
     JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
     JOIN pg_class c ON c.oid = i.indrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE i.indisprimary AND n.nspname = $1 AND c.relname = $2`,
    [schema, tableName],
  );
  const pkSet = new Set(pkRes.rows.map((r) => r.attname));
  const columns: StudioDatabaseColumnInfo[] = colRes.rows.map((col) => ({
    name: col.column_name,
    type: col.data_type,
    nullable: col.is_nullable === 'YES',
    primaryKey: pkSet.has(col.column_name),
    defaultValue: col.column_default ?? null,
  }));
  return { columns, primaryKeys: columns.filter((c) => c.primaryKey).map((c) => c.name) };
}

async function pgListTables(client: PgClient, schema: string): Promise<StudioDatabaseTableInfo[]> {
  const safeSchema = assertSafeIdentifier(schema || 'public', 'Schema');
  const tablesRes = await client.query<{ table_name: string }>(
    `SELECT table_name
     FROM information_schema.tables
     WHERE table_schema = $1 AND table_type = 'BASE TABLE'
     ORDER BY table_name ASC`,
    [safeSchema],
  );
  const results: StudioDatabaseTableInfo[] = [];
  for (const row of tablesRes.rows) {
    const tableName = row.table_name;
    const { columns } = await pgGetTableColumns(client, safeSchema, tableName);
    const countRes = await client.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM ${quoteIdent(safeSchema)}.${quoteIdent(tableName)}`,
    );
    results.push({
      name: tableName,
      rowCount: Number(countRes.rows[0]?.cnt ?? 0),
      columns,
    });
  }
  return results;
}

async function pgListRows(
  client: PgClient,
  schema: string,
  tableName: string,
  readOnly: boolean,
  params: z.infer<typeof StudioDatabaseRowsQuerySchema>,
): Promise<StudioDatabaseRowsPage> {
  const safeSchema = assertSafeIdentifier(schema || 'public', 'Schema');
  const { columns, primaryKeys } = await pgGetTableColumns(client, safeSchema, tableName);
  const qualified = `${quoteIdent(safeSchema)}.${quoteIdent(tableName)}`;
  const syntheticKey = primaryKeys.length === 0 ? '_studio_ctid_' : null;
  const colNames = columns.map((c) => c.name);

  const whereArgs: unknown[] = [];
  let whereSql = '';
  const search = params.search?.trim();
  if (search && colNames.length > 0) {
    whereArgs.push(`%${search}%`);
    const conds = colNames.map((c) => `CAST(${quoteIdent(c)} AS TEXT) ILIKE $1`);
    whereSql = ` WHERE (${conds.join(' OR ')})`;
  }

  let orderSql = '';
  if (params.orderBy && colNames.includes(params.orderBy)) {
    orderSql = ` ORDER BY ${quoteIdent(params.orderBy)} ${params.orderDir === 'desc' ? 'DESC' : 'ASC'}`;
  } else if (primaryKeys.length > 0) {
    orderSql = ` ORDER BY ${quoteIdent(primaryKeys[0]!)} ASC`;
  }

  const countRes = await client.query<{ cnt: number }>(
    `SELECT COUNT(*)::int AS cnt FROM ${qualified}${whereSql}`,
    whereArgs,
  );
  const total = Number(countRes.rows[0]?.cnt ?? 0);
  const offset = (params.page - 1) * params.pageSize;
  const selectExpr = syntheticKey ? `ctid::text AS ${quoteIdent(syntheticKey)}, *` : '*';
  const rowsRes = await client.query<Record<string, unknown>>(
    `SELECT ${selectExpr} FROM ${qualified}${whereSql}${orderSql} LIMIT $${whereArgs.length + 1} OFFSET $${whereArgs.length + 2}`,
    [...whereArgs, params.pageSize, offset],
  );

  return {
    target: 'production',
    table: tableName,
    columns,
    primaryKeys,
    syntheticKey,
    rows: rowsRes.rows,
    total,
    page: params.page,
    pageSize: params.pageSize,
    readOnly,
  };
}

function pgBuildWhere(
  colSet: Set<string>,
  match: Record<string, unknown>,
  startIdx: number,
): { whereSql: string; args: unknown[] } {
  const conds: string[] = [];
  const args: unknown[] = [];
  let idx = startIdx;
  for (const [k, v] of Object.entries(match)) {
    if (k === '_studio_ctid_') {
      conds.push(`ctid = $${idx}::tid`);
      args.push(String(v));
      idx += 1;
      continue;
    }
    if (!colSet.has(k)) {
      throw appError('VALIDATION_ERROR', `匹配字段不存在：${k}`);
    }
    if (v === null) {
      conds.push(`${quoteIdent(k)} IS NULL`);
    } else {
      conds.push(`${quoteIdent(k)} = $${idx}`);
      args.push(v);
      idx += 1;
    }
  }
  if (conds.length === 0) {
    throw appError('VALIDATION_ERROR', '缺少有效的定位条件');
  }
  return { whereSql: conds.join(' AND '), args };
}

function assertWritable(target: StudioDatabaseTarget, readOnly: boolean): void {
  if (target === 'production' && readOnly) {
    throw appError('FORBIDDEN', '当前生产数据库已开启「只读保护模式」，禁止增删改或写入 SQL');
  }
}

// ── 远端 SSH SQLite 通道（零 shell 拼接，固定 Python 3 脚本 + Base64 JSON stdin）──

const REMOTE_SQLITE_PYTHON_SCRIPT = String.raw`
import base64, json, os, re, sqlite3, sys, time, uuid
from urllib.parse import quote

def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False, default=str))
    sys.stdout.flush()

def qident(name):
    return '"' + str(name).replace('"', '""') + '"'

def is_read_only_sql(sql):
    s = re.sub(r'/\*[\s\S]*?\*/', ' ', sql)
    s = re.sub(r'--[^\r\n]*', ' ', s).strip()
    if not s:
        return True
    body = re.sub(r';\s*$', '', s)
    if ';' in body:
        return False
    first = body.split()[0].upper() if body.split() else ''
    if first not in ('SELECT', 'PRAGMA', 'EXPLAIN', 'SHOW', 'WITH'):
        return False
    if first == 'WITH' and re.search(r'\b(INSERT|UPDATE|DELETE|DROP|ALTER|CREATE|TRUNCATE)\b', body, re.I):
        return False
    if first == 'PRAGMA' and '=' in body:
        return False
    return True

def get_table_info(cur, table):
    exists = cur.execute("SELECT name FROM sqlite_master WHERE type='table' AND name=?", (table,)).fetchone()
    if not exists:
        raise ValueError(f"NOT_FOUND:数据表不存在：{table}")
    qt = qident(table)
    cols = []
    for r in cur.execute(f"PRAGMA table_info({qt})").fetchall():
        cols.append({
            "name": r[1],
            "type": r[2] or "TEXT",
            "nullable": r[3] == 0 and r[5] == 0,
            "primaryKey": r[5] > 0,
            "defaultValue": r[4],
        })
    cnt = cur.execute(f"SELECT COUNT(*) FROM {qt}").fetchone()[0]
    return {"name": table, "rowCount": int(cnt), "columns": cols}

def norm_val(v):
    if isinstance(v, bool):
        return 1 if v else 0
    if isinstance(v, (dict, list)):
        return json.dumps(v, ensure_ascii=False)
    return v

def build_where(col_set, match):
    conds = []
    args = []
    for k, v in match.items():
        if k == '_studio_rowid_':
            conds.append('rowid = ?')
            args.append(v)
            continue
        if k not in col_set:
            raise ValueError(f"VALIDATION_ERROR:匹配字段不存在：{k}")
        if v is None:
            conds.append(f"{qident(k)} IS NULL")
        else:
            conds.append(f"{qident(k)} = ?")
            args.append(norm_val(v))
    if not conds:
        raise ValueError("VALIDATION_ERROR:缺少有效的定位条件")
    return " AND ".join(conds), args

def main():
    payload = json.loads(base64.b64decode(PAYLOAD_B64).decode('utf-8'))
    db_path = payload['dbPath']
    op = payload['op']
    if not os.path.exists(db_path):
        emit({"ok": False, "code": "NOT_FOUND", "error": f"远端找不到 SQLite 文件：{db_path}"})
        return
    # 若以 root 运行，切换到数据库文件属主（如 daxe:daxe），避免破坏 WAL/SHM 权限
    try:
        if hasattr(os, 'geteuid') and os.geteuid() == 0:
            st = os.stat(db_path)
            if st.st_uid != 0:
                os.setegid(st.st_gid)
                os.seteuid(st.st_uid)
    except Exception:
        pass

    ro = op in ('test', 'list_tables', 'list_rows') or (op == 'query' and is_read_only_sql(payload.get('sql', '')))
    if ro:
        uri = f"file:{quote(db_path, safe='/')}?mode=ro"
        conn = sqlite3.connect(uri, uri=True, timeout=8.0)
    else:
        conn = sqlite3.connect(db_path, timeout=8.0)
    try:
        conn.execute("PRAGMA busy_timeout = 8000")
        cur = conn.cursor()
        if op == 'test':
            ver = cur.execute("SELECT sqlite_version()").fetchone()[0]
            cnt = cur.execute("SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").fetchone()[0]
            emit({"ok": True, "data": {"serverVersion": f"SQLite {ver}", "tableCount": int(cnt)}})
        elif op == 'list_tables':
            names = [r[0] for r in cur.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name ASC").fetchall()]
            tables = [get_table_info(cur, n) for n in names]
            emit({"ok": True, "data": {"tables": tables}})
        elif op == 'list_rows':
            table = payload['table']
            info = get_table_info(cur, table)
            qt = qident(table)
            cols = info['columns']
            pks = [c['name'] for c in cols if c['primaryKey']]
            syn = '_studio_rowid_' if not pks else None
            col_names = [c['name'] for c in cols]
            where_sql = ''
            where_args = []
            search = (payload.get('search') or '').strip()
            if search and col_names:
                like = f"%{search}%"
                where_sql = ' WHERE (' + ' OR '.join(f"CAST({qident(c)} AS TEXT) LIKE ?" for c in col_names) + ')'
                where_args = [like] * len(col_names)
            order_by = payload.get('orderBy')
            order_dir = 'DESC' if payload.get('orderDir') == 'desc' else 'ASC'
            if order_by and order_by in col_names:
                order_sql = f" ORDER BY {qident(order_by)} {order_dir}"
            elif pks:
                order_sql = f" ORDER BY {qident(pks[0])} ASC"
            else:
                order_sql = ''
            total = int(cur.execute(f"SELECT COUNT(*) FROM {qt}{where_sql}", where_args).fetchone()[0])
            page = max(1, int(payload.get('page', 1)))
            page_size = max(1, min(200, int(payload.get('pageSize', 25))))
            offset = (page - 1) * page_size
            sel = f"rowid AS {qident(syn)}, *" if syn else '*'
            cur.execute(f"SELECT {sel} FROM {qt}{where_sql}{order_sql} LIMIT ? OFFSET ?", [*where_args, page_size, offset])
            desc_names = [d[0] for d in (cur.description or [])]
            rows = [dict(zip(desc_names, r)) for r in cur.fetchall()]
            emit({"ok": True, "data": {
                "target": "production",
                "table": table,
                "columns": cols,
                "primaryKeys": pks,
                "syntheticKey": syn,
                "rows": rows,
                "total": total,
                "page": page,
                "pageSize": page_size,
                "readOnly": bool(payload.get('readOnly', False)),
            }})
        elif op == 'insert_row':
            table = payload['table']
            info = get_table_info(cur, table)
            col_map = {c['name']: c for c in info['columns']}
            data = {}
            for k, v in (payload.get('values') or {}).items():
                if k == '_studio_rowid_':
                    continue
                if k not in col_map:
                    raise ValueError(f"VALIDATION_ERROR:字段不存在：{k}")
                data[k] = norm_val(v)
            id_col = col_map.get('id')
            if id_col and id_col['primaryKey'] and data.get('id') in (None, ''):
                if 'INT' not in id_col['type'].upper():
                    data['id'] = uuid.uuid4().hex[:12]
            qt = qident(table)
            if not data:
                cur.execute(f"INSERT INTO {qt} DEFAULT VALUES")
            else:
                keys = list(data.keys())
                cur.execute(f"INSERT INTO {qt} ({', '.join(qident(k) for k in keys)}) VALUES ({', '.join('?' for _ in keys)})", [data[k] for k in keys])
            rid = cur.lastrowid
            conn.commit()
            cur.execute(f"SELECT * FROM {qt} WHERE rowid = ?", (rid,))
            row_vals = cur.fetchone()
            desc_names = [d[0] for d in (cur.description or [])]
            fetched = dict(zip(desc_names, row_vals)) if row_vals is not None else data
            emit({"ok": True, "data": {"ok": True, "row": fetched}})
        elif op == 'update_row':
            table = payload['table']
            info = get_table_info(cur, table)
            col_set = {c['name'] for c in info['columns']}
            set_clauses = []
            set_args = []
            for k, v in (payload.get('values') or {}).items():
                if k == '_studio_rowid_':
                    continue
                if k not in col_set:
                    raise ValueError(f"VALIDATION_ERROR:字段不存在：{k}")
                set_clauses.append(f"{qident(k)} = ?")
                set_args.append(norm_val(v))
            if not set_clauses:
                raise ValueError("VALIDATION_ERROR:没有可更新的字段")
            where_sql, where_args = build_where(col_set, payload.get('match') or {})
            cur.execute(f"UPDATE {qident(table)} SET {', '.join(set_clauses)} WHERE {where_sql}", [*set_args, *where_args])
            conn.commit()
            emit({"ok": True, "data": {"ok": True, "changes": int(cur.rowcount)}})
        elif op == 'delete_row':
            table = payload['table']
            info = get_table_info(cur, table)
            col_set = {c['name'] for c in info['columns']}
            where_sql, where_args = build_where(col_set, payload.get('match') or {})
            cur.execute(f"DELETE FROM {qident(table)} WHERE {where_sql}", where_args)
            conn.commit()
            emit({"ok": True, "data": {"ok": True, "changes": int(cur.rowcount)}})
        elif op == 'query':
            sql = payload['sql']
            t0 = time.time()
            is_ro = is_read_only_sql(sql)
            cur.execute(sql)
            if is_ro:
                rows_raw = cur.fetchall()
                desc_names = [d[0] for d in (cur.description or [])]
                rows = [dict(zip(desc_names, r)) for r in rows_raw]
                emit({"ok": True, "data": {
                    "target": "production",
                    "columns": desc_names,
                    "rows": rows,
                    "rowCount": len(rows),
                    "changes": None,
                    "durationMs": int((time.time() - t0) * 1000),
                    "isWrite": False,
                }})
            else:
                conn.commit()
                emit({"ok": True, "data": {
                    "target": "production",
                    "columns": [],
                    "rows": [],
                    "rowCount": 0,
                    "changes": int(cur.rowcount if cur.rowcount >= 0 else 0),
                    "durationMs": int((time.time() - t0) * 1000),
                    "isWrite": True,
                }})
        else:
            emit({"ok": False, "code": "VALIDATION_ERROR", "error": f"不支持的操作：{op}"})
    except ValueError as ve:
        msg = str(ve)
        if ':' in msg:
            code, detail = msg.split(':', 1)
            emit({"ok": False, "code": code, "error": detail})
        else:
            emit({"ok": False, "code": "VALIDATION_ERROR", "error": msg})
    except Exception as exc:
        emit({"ok": False, "code": "CONFLICT", "error": str(exc)})
    finally:
        conn.close()

main()
`;

async function runRemoteSqliteOp<T>(
  prod: StoredProductionDbConfig,
  payload: Record<string, unknown>,
): Promise<T> {
  if (!isProductionConfigured(prod)) {
    throw appError('VALIDATION_ERROR', '请先配置并保存 SSH 远端 SQLite 连接信息');
  }
  const sshHost = prod.sshHost.trim();
  const sshUser = prod.sshUsername.trim();
  const sshPort = prod.sshPort || 22;
  const keyPath = prod.sshPrivateKeyPath.trim();
  const args: string[] = [
    ...(keyPath ? ['-i', keyPath] : []),
    '-p',
    String(sshPort),
    '-o',
    'BatchMode=yes',
    '-o',
    'ConnectTimeout=8',
    '-o',
    'StrictHostKeyChecking=accept-new',
    `${sshUser}@${sshHost}`,
    'python3 -',
  ];
  const encodedPayload = Buffer.from(
    JSON.stringify({ ...payload, dbPath: prod.sqlitePath.trim(), readOnly: prod.readOnly }),
    'utf8',
  ).toString('base64');
  const script = `PAYLOAD_B64 = "${encodedPayload}"\n${REMOTE_SQLITE_PYTHON_SCRIPT}`;

  return await new Promise<T>((resolvePromise, rejectPromise) => {
    const child = spawn('ssh', args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;
    const finishError = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPromise(err);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      finishError(appError('CONFLICT', 'SSH 远程数据库操作超时（20s）'));
    }, 20_000);

    child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));
    child.on('error', (err) => {
      finishError(appError('CONFLICT', `无法启动 SSH 客户端：${redactDbError(err)}`));
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stdout = Buffer.concat(stdoutChunks).toString('utf8').trim();
      const stderr = Buffer.concat(stderrChunks).toString('utf8').trim();
      if (!stdout) {
        rejectPromise(
          appError('CONFLICT', `SSH 连接或远程执行失败（exit=${code}）：${redactDbError(stderr || '无输出')}`),
        );
        return;
      }
      try {
        const parsed = JSON.parse(stdout) as { ok: boolean; data?: T; code?: string; error?: string };
        if (!parsed.ok) {
          const errCode =
            parsed.code === 'NOT_FOUND' || parsed.code === 'VALIDATION_ERROR' || parsed.code === 'FORBIDDEN'
              ? parsed.code
              : 'CONFLICT';
          rejectPromise(appError(errCode, redactDbError(parsed.error || '远程 SQLite 执行失败')));
          return;
        }
        resolvePromise(parsed.data as T);
      } catch {
        rejectPromise(
          appError('CONFLICT', `远程返回格式无效：${redactDbError(stdout.slice(0, 200))}`),
        );
      }
    });
    child.stdin.write(script, 'utf8');
    child.stdin.end();
  });
}

// ── 对外导出：访问密码与二次验证 ────────────────────────────────────────────

export function assertStudioDatabaseUnlocked(
  workspacePath: string,
  auth?: { unlockToken?: string; accessPassword?: string },
): void {
  const config = readLocalConfig(workspacePath);
  const guard = config.accessGuard;
  if (!guard?.enabled) return;
  if (findValidUnlockSession(workspacePath, auth?.unlockToken)) return;
  if (auth?.accessPassword && verifyAccessPassword(auth.accessPassword, guard)) return;
  throw appError('UNAUTHORIZED', '数据库已开启访问密码保护，请先输入访问密码解锁', { dbLocked: true });
}

export function setStudioDatabaseAccessPassword(
  workspacePath: string,
  input: z.infer<typeof StudioDatabaseAccessPasswordSchema>,
): { state: StudioDatabaseState; unlockToken?: string; expiresAt?: string } {
  const config = readLocalConfig(workspacePath);
  const existing = config.accessGuard;
  const wKey = workspaceKeyOf(workspacePath);

  if (input.action === 'set') {
    const newPassword = input.newPassword ?? '';
    if (newPassword.length < 4 || newPassword.length > 128) {
      throw appError('VALIDATION_ERROR', '访问密码长度需在 4 到 128 位之间');
    }
    if (existing?.enabled && !verifyAccessPassword(input.currentPassword ?? '', existing)) {
      throw appError('UNAUTHORIZED', '当前访问密码不正确');
    }
    const { salt, hash } = hashAccessPassword(newPassword);
    const next: StoredDatabaseLocalConfig = {
      ...config,
      accessGuard: {
        enabled: true,
        passwordHash: hash,
        salt,
        updatedAt: new Date().toISOString(),
      },
    };
    writeLocalConfig(workspacePath, next);
    revokeWorkspaceUnlockTokens(wKey);
    const issued = issueUnlockToken(workspacePath);
    return {
      state: getStudioDatabaseState(workspacePath, issued.unlockToken),
      unlockToken: issued.unlockToken,
      expiresAt: issued.expiresAt,
    };
  }

  // remove
  if (existing?.enabled && !verifyAccessPassword(input.currentPassword ?? '', existing)) {
    throw appError('UNAUTHORIZED', '当前访问密码不正确，无法移除密码保护');
  }
  const next: StoredDatabaseLocalConfig = {
    version: 1,
    activeTarget: config.activeTarget,
    lastConnectedTarget: config.lastConnectedTarget ?? null,
    lastConnectedAt: config.lastConnectedAt ?? null,
    production: config.production,
  };
  writeLocalConfig(workspacePath, next);
  revokeWorkspaceUnlockTokens(wKey);
  return { state: getStudioDatabaseState(workspacePath) };
}

export function unlockStudioDatabase(
  workspacePath: string,
  password: string,
): { unlocked: true; unlockToken: string; expiresAt: string } {
  const config = readLocalConfig(workspacePath);
  if (!config.accessGuard?.enabled) {
    const issued = issueUnlockToken(workspacePath);
    return { unlocked: true, ...issued };
  }
  if (!verifyAccessPassword(password, config.accessGuard)) {
    throw appError('UNAUTHORIZED', '数据库访问密码错误');
  }
  const issued = issueUnlockToken(workspacePath);
  return { unlocked: true, ...issued };
}

export function lockStudioDatabase(
  workspacePath: string,
  unlockToken?: string,
): { locked: true } {
  if (unlockToken) {
    unlockedSessions.delete(unlockToken);
  } else {
    revokeWorkspaceUnlockTokens(workspaceKeyOf(workspacePath));
  }
  return { locked: true };
}

export function prepareStudioDatabaseConfirm(
  workspacePath: string,
  input: z.infer<typeof StudioDatabaseConfirmPrepareSchema>,
): StudioDatabaseConfirmChallenge {
  purgeExpiredGuardState();
  const confirmId = randomUUID();
  const code = String(randomInt(1000, 10000));
  const expiresAtMs = Date.now() + CONFIRM_CHALLENGE_TTL_MS;
  const entry: PendingConfirmEntry = {
    workspaceKey: workspaceKeyOf(workspacePath),
    target: input.target,
    action: input.action,
    table: (input.table ?? '').trim(),
    summary: (input.summary ?? '').trim(),
    code,
    expiresAt: expiresAtMs,
  };
  pendingConfirmations.set(confirmId, entry);
  return {
    confirmId,
    code,
    target: entry.target,
    action: entry.action,
    table: entry.table,
    summary: entry.summary,
    expiresAt: new Date(expiresAtMs).toISOString(),
  };
}

export function consumeStudioDatabaseConfirm(
  workspacePath: string,
  expected: { target: StudioDatabaseTarget; action: StudioDatabaseConfirmAction; table?: string },
  proof?: { confirmId?: string; confirmCode?: string },
): void {
  purgeExpiredGuardState();
  const confirmId = proof?.confirmId?.trim() ?? '';
  const confirmCode = proof?.confirmCode?.trim() ?? '';
  if (!confirmId || !confirmCode) {
    throw appError('FORBIDDEN', '操作需要二次验证，请先获取并输入验证码', { confirmationRequired: true });
  }
  const entry = pendingConfirmations.get(confirmId);
  if (!entry) {
    throw appError('FORBIDDEN', '二次验证码已失效或已使用，请重新验证', { confirmationRequired: true });
  }
  // 单次有效：无论校验成功与否均立即消耗，防止重放爆破
  pendingConfirmations.delete(confirmId);
  const expectedTable = (expected.table ?? '').trim();
  if (
    entry.expiresAt <= Date.now() ||
    entry.workspaceKey !== workspaceKeyOf(workspacePath) ||
    entry.target !== expected.target ||
    entry.action !== expected.action ||
    (expectedTable && entry.table !== expectedTable) ||
    entry.code !== confirmCode
  ) {
    throw appError('FORBIDDEN', '二次验证未通过，请重新确认并输入正确验证码', { confirmationRequired: true });
  }
}

// ── 对外导出服务函数 ──────────────────────────────────────────────────────────

function normalizeHttpOriginUrl(raw: string | undefined | null): string | null {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return trimmed.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

function readDeployFallbackApiUrl(workspacePath: string): string | null {
  const deployPath = join(workspacePath, '.daxe', 'studio-deploy.local.json');
  if (!existsSync(deployPath)) return null;
  try {
    const raw = JSON.parse(readFileSync(deployPath, 'utf8')) as {
      deploy?: {
        mode?: string;
        ssh?: { publicUrl?: string };
        custom?: { publicUrl?: string };
      };
    };
    const deploy = raw.deploy;
    if (!deploy) return null;
    const preferred =
      deploy.mode === 'ssh'
        ? deploy.ssh?.publicUrl
        : deploy.mode === 'custom'
          ? deploy.custom?.publicUrl
          : '';
    return (
      normalizeHttpOriginUrl(preferred) ??
      normalizeHttpOriginUrl(deploy.ssh?.publicUrl) ??
      normalizeHttpOriginUrl(deploy.custom?.publicUrl)
    );
  } catch {
    return null;
  }
}

export interface ResolvedStudioDatabaseRuntimeEnv extends StudioPreviewDataSourceInfo {
  env: Record<string, string>;
}

/**
 * 解析当前工作区数据库配置应注入给 Studio 预览子进程的环境变量：
 * - 当 activeTarget='production' 且生产库已配置时，注入 DAXE_STUDIO_DB_TARGET=production
 *   及 API_TARGET/DAXE_STUDIO_API_TARGET（优先 production.apiUrl，其次部署公网地址）或直连 DATABASE_URL/DAXE_STUDIO_DB_PATH；
 * - 切回 test（或生产库未配置）时，仅注入 local_test 环境且不设置 API_TARGET，保持预览使用本地测试库。
 */
export function resolveStudioDatabaseRuntimeEnv(workspacePath: string): ResolvedStudioDatabaseRuntimeEnv {
  const config = readLocalConfig(workspacePath);
  const env: Record<string, string> = {};

  if (config.activeTarget === 'production' && isProductionConfigured(config.production)) {
    const prod = config.production;
    env['DAXE_STUDIO_DB_TARGET'] = 'production';
    const apiTarget = normalizeHttpOriginUrl(prod.apiUrl) ?? readDeployFallbackApiUrl(workspacePath);
    if (apiTarget) {
      env['API_TARGET'] = apiTarget;
      env['DAXE_STUDIO_API_TARGET'] = apiTarget;
    }
    if (prod.engine === 'sqlite' && prod.sqlitePath.trim()) {
      const abs = resolveProductionSqlitePath(workspacePath, prod.sqlitePath);
      env['DAXE_STUDIO_DB_PATH'] = abs;
      env['DATABASE_URL'] = abs;
    } else if (prod.engine === 'postgres') {
      const connUrl = prod.connectionUrl.trim();
      if (connUrl) {
        env['DATABASE_URL'] = connUrl;
      } else if (prod.host.trim() && prod.database.trim()) {
        const auth = prod.username.trim()
          ? `${encodeURIComponent(prod.username.trim())}:${encodeURIComponent(prod.password)}@`
          : '';
        const ssl = prod.ssl ? '?sslmode=require' : '';
        env['DATABASE_URL'] = `postgresql://${auth}${prod.host.trim()}:${prod.port || 5432}/${encodeURIComponent(prod.database.trim())}${ssl}`;
      }
    }
    return {
      target: 'production',
      effectiveMode: apiTarget ? 'production_api' : 'production_direct_db',
      apiTarget,
      label: prod.label || '生产数据库',
      env,
    };
  }

  env['DAXE_STUDIO_DB_TARGET'] = 'test';
  const testPath = testDbFilePath(workspacePath);
  if (existsSync(testPath)) {
    env['DAXE_STUDIO_DB_PATH'] = testPath;
  }
  return {
    target: 'test',
    effectiveMode: 'local_test',
    apiTarget: null,
    label: '本地测试数据库',
    env,
  };
}

export function getStudioDatabaseState(
  workspacePath: string,
  unlockToken?: string,
): StudioDatabaseState {
  const config = readLocalConfig(workspacePath);
  const guardEnabled = Boolean(config.accessGuard?.enabled);
  const session = guardEnabled ? findValidUnlockSession(workspacePath, unlockToken) : null;
  const unlocked = !guardEnabled || Boolean(session);
  const resolved = resolveStudioDatabaseRuntimeEnv(workspacePath);

  const testPath = testDbFilePath(workspacePath);
  const exists = existsSync(testPath);
  let sizeBytes = 0;
  let tableCount = 0;
  let updatedAt: string | null = null;
  if (exists) {
    try {
      const st = statSync(testPath);
      sizeBytes = st.size;
      updatedAt = st.mtime.toISOString();
      tableCount = withSqliteDb(testPath, (db) => {
        const row = db
          .prepare("SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
          .get() as { cnt: number };
        return Number(row?.cnt ?? 0);
      });
    } catch {
      /* ignore corrupt test db stat */
    }
  }
  return {
    activeTarget: config.activeTarget,
    lastConnectedTarget: config.lastConnectedTarget ?? null,
    lastConnectedAt: config.lastConnectedAt ?? null,
    testDb: {
      exists,
      filePath: unlocked ? testPath : '',
      sizeBytes,
      tableCount,
      updatedAt,
    },
    production: sanitizeProductionConfig(config.production, !unlocked),
    accessGuard: {
      enabled: guardEnabled,
      unlocked,
      unlockExpiresAt: session ? new Date(session.expiresAt).toISOString() : null,
      updatedAt: config.accessGuard?.updatedAt ?? null,
    },
    previewDataSource: {
      target: resolved.target,
      effectiveMode: resolved.effectiveMode,
      apiTarget: unlocked ? resolved.apiTarget : null,
      label: resolved.label,
    },
  };
}

export function saveStudioDatabaseConfig(
  workspacePath: string,
  patch: StudioDatabaseConfigPatch,
  unlockToken?: string,
): StudioDatabaseState {
  const current = readLocalConfig(workspacePath);
  const lastConnectedTarget =
    patch.lastConnectedTarget !== undefined
      ? patch.lastConnectedTarget
      : (current.lastConnectedTarget ?? null);
  const lastConnectedAt =
    patch.lastConnectedTarget !== undefined
      ? (patch.lastConnectedAt !== undefined
          ? patch.lastConnectedAt
          : patch.lastConnectedTarget
            ? new Date().toISOString()
            : null)
      : (current.lastConnectedAt ?? null);
  const next: StoredDatabaseLocalConfig = {
    version: 1,
    activeTarget: patch.activeTarget ?? current.activeTarget,
    lastConnectedTarget,
    lastConnectedAt,
    production: patch.production
      ? mergeProductionPatch(current.production, patch.production)
      : current.production,
    ...(current.accessGuard ? { accessGuard: current.accessGuard } : {}),
  };
  writeLocalConfig(workspacePath, next);
  return getStudioDatabaseState(workspacePath, unlockToken);
}

export async function testStudioDatabaseConnection(
  workspacePath: string,
  patch?: z.infer<typeof StudioDatabaseProductionPatchSchema>,
): Promise<StudioDatabaseTestResult> {
  const current = readLocalConfig(workspacePath);
  const effective = patch ? mergeProductionPatch(current.production, patch) : current.production;
  const start = Date.now();

  if (effective.engine === 'ssh_sqlite') {
    const res = await runRemoteSqliteOp<{ serverVersion: string; tableCount: number }>(effective, {
      op: 'test',
    });
    const latencyMs = Date.now() - start;
    return {
      ok: true,
      engine: 'ssh_sqlite',
      latencyMs,
      serverVersion: res.serverVersion,
      tableCount: res.tableCount,
      message: `SSH 连接成功（${res.serverVersion} · 共 ${res.tableCount} 张表 · ${latencyMs}ms）`,
    };
  }

  if (effective.engine === 'sqlite') {
    const filePath = resolveProductionSqlitePath(workspacePath, effective.sqlitePath);
    if (!existsSync(filePath)) {
      throw appError('NOT_FOUND', `找不到指定的 SQLite 文件：${filePath}`);
    }
    const { tableCount, serverVersion } = withSqliteDb(filePath, (db) => {
      const ver = db.prepare('SELECT sqlite_version() AS v').get() as { v: string };
      const cnt = db
        .prepare("SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
        .get() as { cnt: number };
      return { serverVersion: `SQLite ${ver?.v ?? ''}`.trim(), tableCount: Number(cnt?.cnt ?? 0) };
    });
    const latencyMs = Date.now() - start;
    return {
      ok: true,
      engine: 'sqlite',
      latencyMs,
      serverVersion,
      tableCount,
      message: `连接成功（${serverVersion} · 共 ${tableCount} 张表 · ${latencyMs}ms）`,
    };
  }

  return withPgClient(effective, async (client) => {
    const verRes = await client.query<{ version: string }>('SELECT version() AS version');
    const safeSchema = assertSafeIdentifier(effective.schema || 'public', 'Schema');
    const cntRes = await client.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM information_schema.tables WHERE table_schema = $1 AND table_type = 'BASE TABLE'`,
      [safeSchema],
    );
    const latencyMs = Date.now() - start;
    const rawVer = verRes.rows[0]?.version ?? 'PostgreSQL';
    const serverVersion = rawVer.split(',')[0]?.trim() || rawVer.slice(0, 60);
    const tableCount = Number(cntRes.rows[0]?.cnt ?? 0);
    return {
      ok: true,
      engine: 'postgres',
      latencyMs,
      serverVersion,
      tableCount,
      message: `连接成功（${serverVersion} · ${safeSchema} 共 ${tableCount} 张表 · ${latencyMs}ms）`,
    };
  });
}

export function initStudioTestDatabase(
  workspacePath: string,
  options: { reset?: boolean; seed?: boolean } = {},
): StudioDatabaseInitResult {
  const filePath = testDbFilePath(workspacePath);
  mkdirSync(dirname(filePath), { recursive: true });
  ensureDatabaseGitignore(workspacePath);

  if (options.reset) {
    for (const suffix of ['', '-wal', '-shm']) {
      const target = `${filePath}${suffix}`;
      if (existsSync(target)) {
        rmSync(target, { force: true });
      }
    }
  }

  const dataAccess = getStudioDataAccessState(workspacePath).config;
  const shouldSeed = options.seed !== false;
  let tablesCreated = 0;
  let columnsAdded = 0;
  let rowsSeeded = 0;

  const tables = withSqliteDb(filePath, (db) => {
    db.pragma('journal_mode = WAL');
    const seededIdsByTableId = new Map<string, string[]>();

    for (const table of dataAccess.tables) {
      const tableName = assertSafeIdentifier(table.name, '表名');
      const quotedTable = quoteIdent(tableName);
      const existing = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
        .get(tableName) as { name: string } | undefined;

      if (!existing) {
        const colDefs: string[] = [`${quoteIdent('id')} TEXT PRIMARY KEY`];
        const seen = new Set<string>(['id']);
        for (const field of table.fields) {
          const fname = field.name.trim();
          if (!IDENT_PATTERN.test(fname) || seen.has(fname.toLowerCase())) continue;
          seen.add(fname.toLowerCase());
          const sqlType = sqliteTypeForField(field);
          const parts = [quoteIdent(fname), sqlType];
          if (field.unique) parts.push('UNIQUE');
          if (field.defaultValue !== undefined && field.defaultValue !== '') {
            if (field.type === 'number' && Number.isFinite(Number(field.defaultValue))) {
              parts.push(`DEFAULT ${Number(field.defaultValue)}`);
            } else if (field.type === 'boolean') {
              parts.push(`DEFAULT ${field.defaultValue === 'true' || field.defaultValue === '1' ? 1 : 0}`);
            } else {
              parts.push(`DEFAULT '${field.defaultValue.replace(/'/g, "''")}'`);
            }
          }
          colDefs.push(parts.join(' '));
        }
        db.exec(`CREATE TABLE IF NOT EXISTS ${quotedTable} (${colDefs.join(', ')})`);
        tablesCreated += 1;
      } else {
        const existingCols = db.prepare(`PRAGMA table_info(${quotedTable})`).all() as Array<{ name: string }>;
        const existingSet = new Set(existingCols.map((c) => c.name.toLowerCase()));
        for (const field of table.fields) {
          const fname = field.name.trim();
          if (!IDENT_PATTERN.test(fname) || existingSet.has(fname.toLowerCase())) continue;
          existingSet.add(fname.toLowerCase());
          const sqlType = sqliteTypeForField(field);
          db.exec(`ALTER TABLE ${quotedTable} ADD COLUMN ${quoteIdent(fname)} ${sqlType}`);
          columnsAdded += 1;
        }
      }

      if (shouldSeed) {
        const cntRow = db.prepare(`SELECT COUNT(*) AS cnt FROM ${quotedTable}`).get() as { cnt: number };
        if (Number(cntRow?.cnt ?? 0) === 0) {
          const sampleCount = 3;
          const insertedIds: string[] = [];
          const info = sqliteGetTableInfo(db, tableName);
          const colSet = new Set(info.columns.map((c) => c.name));
          for (let i = 0; i < sampleCount; i += 1) {
            const rowId = `${tableName}_${i + 1}`;
            const rowData: Record<string, unknown> = {};
            if (colSet.has('id')) rowData['id'] = rowId;
            for (const field of table.fields) {
              if (!colSet.has(field.name) || field.name.toLowerCase() === 'id') continue;
              rowData[field.name] = sampleValueForField(field, i, table, seededIdsByTableId);
            }
            const keys = Object.keys(rowData);
            if (keys.length > 0) {
              const colsSql = keys.map(quoteIdent).join(', ');
              const placeholders = keys.map(() => '?').join(', ');
              try {
                db.prepare(`INSERT INTO ${quotedTable} (${colsSql}) VALUES (${placeholders})`).run(
                  ...keys.map((k) => rowData[k]),
                );
                insertedIds.push(rowId);
                rowsSeeded += 1;
              } catch {
                // 若字段唯一约束冲突等情况，跳过单条示例数据
              }
            }
          }
          if (insertedIds.length > 0) seededIdsByTableId.set(table.id, insertedIds);
        } else {
          try {
            const existingIds = db
              .prepare(`SELECT id FROM ${quotedTable} LIMIT 5`)
              .all() as Array<{ id: unknown }>;
            seededIdsByTableId.set(
              table.id,
              existingIds.map((r) => String(r.id)),
            );
          } catch {
            /* 表无 id 列 */
          }
        }
      }
    }

    return sqliteListTables(db);
  });

  const sizeBytes = existsSync(filePath) ? statSync(filePath).size : 0;
  return {
    ok: true,
    filePath,
    sizeBytes,
    tablesCreated,
    columnsAdded,
    rowsSeeded,
    tables,
  };
}

export async function listStudioDatabaseTables(
  workspacePath: string,
  target: StudioDatabaseTarget,
): Promise<{ target: StudioDatabaseTarget; readOnly: boolean; tables: StudioDatabaseTableInfo[] }> {
  const config = readLocalConfig(workspacePath);
  if (target === 'test') {
    const filePath = testDbFilePath(workspacePath);
    if (!existsSync(filePath)) {
      return { target: 'test', readOnly: false, tables: [] };
    }
    const tables = withSqliteDb(filePath, (db) => sqliteListTables(db));
    return { target: 'test', readOnly: false, tables };
  }

  const prod = config.production;
  if (prod.engine === 'ssh_sqlite') {
    const res = await runRemoteSqliteOp<{ tables: StudioDatabaseTableInfo[] }>(prod, { op: 'list_tables' });
    return { target: 'production', readOnly: prod.readOnly, tables: res.tables };
  }
  if (prod.engine === 'sqlite') {
    const filePath = resolveProductionSqlitePath(workspacePath, prod.sqlitePath);
    if (!existsSync(filePath)) {
      throw appError('NOT_FOUND', `找不到指定的 SQLite 文件：${filePath}`);
    }
    const tables = withSqliteDb(filePath, (db) => sqliteListTables(db));
    return { target: 'production', readOnly: prod.readOnly, tables };
  }

  const tables = await withPgClient(prod, (client) => pgListTables(client, prod.schema));
  return { target: 'production', readOnly: prod.readOnly, tables };
}

export async function listStudioDatabaseRows(
  workspacePath: string,
  tableName: string,
  params: z.infer<typeof StudioDatabaseRowsQuerySchema>,
): Promise<StudioDatabaseRowsPage> {
  const config = readLocalConfig(workspacePath);
  if (params.target === 'test') {
    const filePath = testDbFilePath(workspacePath);
    if (!existsSync(filePath)) {
      throw appError('NOT_FOUND', '测试数据库尚未生成，请先点击「生成测试数据库」');
    }
    return withSqliteDb(filePath, (db) => sqliteListRows(db, tableName, 'test', false, params));
  }

  const prod = config.production;
  if (prod.engine === 'ssh_sqlite') {
    return runRemoteSqliteOp<StudioDatabaseRowsPage>(prod, {
      op: 'list_rows',
      table: tableName,
      page: params.page,
      pageSize: params.pageSize,
      search: params.search ?? '',
      orderBy: params.orderBy ?? '',
      orderDir: params.orderDir,
    });
  }
  if (prod.engine === 'sqlite') {
    const filePath = resolveProductionSqlitePath(workspacePath, prod.sqlitePath);
    if (!existsSync(filePath)) {
      throw appError('NOT_FOUND', `找不到指定的 SQLite 文件：${filePath}`);
    }
    return withSqliteDb(filePath, (db) =>
      sqliteListRows(db, tableName, 'production', prod.readOnly, params),
    );
  }

  return withPgClient(prod, (client) => pgListRows(client, prod.schema, tableName, prod.readOnly, params));
}

export async function insertStudioDatabaseRow(
  workspacePath: string,
  tableName: string,
  input: z.infer<typeof StudioDatabaseRowInsertSchema>,
): Promise<{ ok: true; row: Record<string, unknown> }> {
  const config = readLocalConfig(workspacePath);
  assertWritable(input.target, config.production.readOnly);

  if (input.target === 'test') {
    const filePath = testDbFilePath(workspacePath);
    if (!existsSync(filePath)) {
      throw appError('NOT_FOUND', '测试数据库尚未生成');
    }
    const row = withSqliteDb(filePath, (db) => sqliteInsertRow(db, tableName, input.values));
    return { ok: true, row };
  }

  const prod = config.production;
  if (prod.engine === 'ssh_sqlite') {
    return runRemoteSqliteOp<{ ok: true; row: Record<string, unknown> }>(prod, {
      op: 'insert_row',
      table: tableName,
      values: input.values,
    });
  }
  if (prod.engine === 'sqlite') {
    const filePath = resolveProductionSqlitePath(workspacePath, prod.sqlitePath);
    const row = withSqliteDb(filePath, (db) => sqliteInsertRow(db, tableName, input.values));
    return { ok: true, row };
  }

  const row = await withPgClient(prod, async (client) => {
    const safeSchema = assertSafeIdentifier(prod.schema || 'public', 'Schema');
    const { columns } = await pgGetTableColumns(client, safeSchema, tableName);
    const colSet = new Set(columns.map((c) => c.name));
    const keys: string[] = [];
    const args: unknown[] = [];
    for (const [k, v] of Object.entries(input.values)) {
      if (k === '_studio_ctid_') continue;
      if (!colSet.has(k)) throw appError('VALIDATION_ERROR', `字段不存在：${k}`);
      keys.push(k);
      args.push(normalizeSqlValue(v, false));
    }
    const qualified = `${quoteIdent(safeSchema)}.${quoteIdent(tableName)}`;
    if (keys.length === 0) {
      const res = await client.query<Record<string, unknown>>(`INSERT INTO ${qualified} DEFAULT VALUES RETURNING *`);
      return res.rows[0] ?? {};
    }
    const colsSql = keys.map(quoteIdent).join(', ');
    const placeholders = keys.map((_, i) => `$${i + 1}`).join(', ');
    const res = await client.query<Record<string, unknown>>(
      `INSERT INTO ${qualified} (${colsSql}) VALUES (${placeholders}) RETURNING *`,
      args,
    );
    return res.rows[0] ?? {};
  });
  return { ok: true, row };
}

export async function updateStudioDatabaseRow(
  workspacePath: string,
  tableName: string,
  input: z.infer<typeof StudioDatabaseRowUpdateSchema>,
): Promise<{ ok: true; changes: number }> {
  const config = readLocalConfig(workspacePath);
  assertWritable(input.target, config.production.readOnly);

  if (input.target === 'test') {
    const filePath = testDbFilePath(workspacePath);
    if (!existsSync(filePath)) {
      throw appError('NOT_FOUND', '测试数据库尚未生成');
    }
    const { changes } = withSqliteDb(filePath, (db) =>
      sqliteUpdateRow(db, tableName, input.match, input.values),
    );
    return { ok: true, changes };
  }

  const prod = config.production;
  if (prod.engine === 'ssh_sqlite') {
    return runRemoteSqliteOp<{ ok: true; changes: number }>(prod, {
      op: 'update_row',
      table: tableName,
      match: input.match,
      values: input.values,
    });
  }
  if (prod.engine === 'sqlite') {
    const filePath = resolveProductionSqlitePath(workspacePath, prod.sqlitePath);
    const { changes } = withSqliteDb(filePath, (db) =>
      sqliteUpdateRow(db, tableName, input.match, input.values),
    );
    return { ok: true, changes };
  }

  const changes = await withPgClient(prod, async (client) => {
    const safeSchema = assertSafeIdentifier(prod.schema || 'public', 'Schema');
    const { columns } = await pgGetTableColumns(client, safeSchema, tableName);
    const colSet = new Set(columns.map((c) => c.name));
    const setClauses: string[] = [];
    const args: unknown[] = [];
    let idx = 1;
    for (const [k, v] of Object.entries(input.values)) {
      if (k === '_studio_ctid_') continue;
      if (!colSet.has(k)) throw appError('VALIDATION_ERROR', `字段不存在：${k}`);
      setClauses.push(`${quoteIdent(k)} = $${idx}`);
      args.push(normalizeSqlValue(v, false));
      idx += 1;
    }
    if (setClauses.length === 0) {
      throw appError('VALIDATION_ERROR', '没有可更新的字段');
    }
    const { whereSql, args: whereArgs } = pgBuildWhere(colSet, input.match, idx);
    const qualified = `${quoteIdent(safeSchema)}.${quoteIdent(tableName)}`;
    const res = await client.query(
      `UPDATE ${qualified} SET ${setClauses.join(', ')} WHERE ${whereSql}`,
      [...args, ...whereArgs],
    );
    return res.rowCount ?? 0;
  });
  return { ok: true, changes };
}

export async function deleteStudioDatabaseRow(
  workspacePath: string,
  tableName: string,
  input: z.infer<typeof StudioDatabaseRowDeleteSchema>,
): Promise<{ ok: true; changes: number }> {
  const config = readLocalConfig(workspacePath);
  assertWritable(input.target, config.production.readOnly);

  if (input.target === 'test') {
    const filePath = testDbFilePath(workspacePath);
    if (!existsSync(filePath)) {
      throw appError('NOT_FOUND', '测试数据库尚未生成');
    }
    const { changes } = withSqliteDb(filePath, (db) => sqliteDeleteRow(db, tableName, input.match));
    return { ok: true, changes };
  }

  const prod = config.production;
  if (prod.engine === 'ssh_sqlite') {
    return runRemoteSqliteOp<{ ok: true; changes: number }>(prod, {
      op: 'delete_row',
      table: tableName,
      match: input.match,
    });
  }
  if (prod.engine === 'sqlite') {
    const filePath = resolveProductionSqlitePath(workspacePath, prod.sqlitePath);
    const { changes } = withSqliteDb(filePath, (db) => sqliteDeleteRow(db, tableName, input.match));
    return { ok: true, changes };
  }

  const changes = await withPgClient(prod, async (client) => {
    const safeSchema = assertSafeIdentifier(prod.schema || 'public', 'Schema');
    const { columns } = await pgGetTableColumns(client, safeSchema, tableName);
    const colSet = new Set(columns.map((c) => c.name));
    const { whereSql, args } = pgBuildWhere(colSet, input.match, 1);
    const qualified = `${quoteIdent(safeSchema)}.${quoteIdent(tableName)}`;
    const res = await client.query(`DELETE FROM ${qualified} WHERE ${whereSql}`, args);
    return res.rowCount ?? 0;
  });
  return { ok: true, changes };
}

export async function executeStudioDatabaseQuery(
  workspacePath: string,
  input: z.infer<typeof StudioDatabaseSqlQuerySchema>,
): Promise<StudioDatabaseQueryResult> {
  const config = readLocalConfig(workspacePath);
  const readOnlySql = isReadOnlySql(input.sql);
  if (!readOnlySql) {
    assertWritable(input.target, config.production.readOnly);
    if (input.target === 'production' && !input.confirmWrite) {
      throw appError('VALIDATION_ERROR', '在生产数据库执行写入/变更 SQL 前，请先勾选确认');
    }
  }

  if (input.target === 'test') {
    const filePath = testDbFilePath(workspacePath);
    if (!existsSync(filePath)) {
      throw appError('NOT_FOUND', '测试数据库尚未生成，请先点击「生成测试数据库」');
    }
    try {
      return withSqliteDb(filePath, (db) => sqliteExecuteSql(db, input.sql, 'test'));
    } catch (err) {
      throw appError('VALIDATION_ERROR', `SQL 执行失败：${redactDbError(err)}`);
    }
  }

  const prod = config.production;
  if (prod.engine === 'ssh_sqlite') {
    return runRemoteSqliteOp<StudioDatabaseQueryResult>(prod, {
      op: 'query',
      sql: input.sql,
    });
  }
  if (prod.engine === 'sqlite') {
    const filePath = resolveProductionSqlitePath(workspacePath, prod.sqlitePath);
    try {
      return withSqliteDb(filePath, (db) => sqliteExecuteSql(db, input.sql, 'production'));
    } catch (err) {
      throw appError('VALIDATION_ERROR', `SQL 执行失败：${redactDbError(err)}`);
    }
  }

  const start = Date.now();
  return withPgClient(prod, async (client) => {
    const res = await client.query<Record<string, unknown>>(input.sql);
    const isSelect = Array.isArray(res.fields) && res.fields.length > 0;
    const rows = isSelect ? res.rows : [];
    const columns = isSelect ? res.fields.map((f) => f.name) : [];
    return {
      target: 'production',
      columns,
      rows,
      rowCount: rows.length,
      changes: isSelect ? null : (res.rowCount ?? 0),
      durationMs: Date.now() - start,
      isWrite: !readOnlySql,
    };
  });
}

// ── 一键数据库备份（SQLite 在线快照 / SSH SQLite 压缩流 / PostgreSQL pg_dump 或 SQL 导出）──

const REMOTE_SQLITE_BACKUP_SCRIPT = String.raw`
import base64, gzip, os, shutil, sqlite3, sys, tempfile
from urllib.parse import quote

def main():
    payload = __import__('json').loads(base64.b64decode(PAYLOAD_B64).decode('utf-8'))
    db_path = payload['dbPath']
    if not os.path.exists(db_path):
        sys.stderr.write(f"远端找不到 SQLite 文件：{db_path}\n")
        sys.exit(2)
    try:
        if hasattr(os, 'geteuid') and os.geteuid() == 0:
            st = os.stat(db_path)
            if st.st_uid != 0:
                os.setegid(st.st_gid)
                os.seteuid(st.st_uid)
    except Exception:
        pass

    fd, tmp_path = tempfile.mkstemp(prefix='daxe-studio-bkp-', suffix='.db')
    os.close(fd)
    src = None
    dst = None
    try:
        try:
            uri = f"file:{quote(db_path, safe='/')}?mode=ro"
            src = sqlite3.connect(uri, uri=True, timeout=15.0)
        except Exception:
            src = sqlite3.connect(db_path, timeout=15.0)
        src.execute("PRAGMA busy_timeout = 15000")
        dst = sqlite3.connect(tmp_path)
        src.backup(dst)
        dst.close()
        dst = None
        src.close()
        src = None
        with open(tmp_path, 'rb') as f_in, gzip.GzipFile(fileobj=sys.stdout.buffer, mode='wb', compresslevel=6) as gz_out:
            shutil.copyfileobj(f_in, gz_out, length=65536)
        sys.stdout.buffer.flush()
    finally:
        if dst is not None:
            try: dst.close()
            except Exception: pass
        if src is not None:
            try: src.close()
            except Exception: pass
        try:
            if os.path.exists(tmp_path):
                os.unlink(tmp_path)
        except Exception:
            pass

main()
`;

function backupsDirPath(workspacePath: string): string {
  return join(workspacePath, BACKUPS_REL_DIR);
}

function backupsManifestPath(workspacePath: string): string {
  return join(backupsDirPath(workspacePath), BACKUPS_MANIFEST_FILE);
}

function assertBackupPathContained(workspacePath: string, filePath: string): string {
  const dirResolved = resolve(backupsDirPath(workspacePath));
  const fileResolved = resolve(filePath);
  const prefix = dirResolved.endsWith(sep) ? dirResolved : `${dirResolved}${sep}`;
  if (!fileResolved.toLowerCase().startsWith(prefix.toLowerCase())) {
    throw appError('FORBIDDEN', '非法的备份文件路径');
  }
  return fileResolved;
}

function readBackupManifest(workspacePath: string): StudioDatabaseBackupItem[] {
  const manifestPath = backupsManifestPath(workspacePath);
  if (!existsSync(manifestPath)) return [];
  try {
    const raw = JSON.parse(readFileSync(manifestPath, 'utf8')) as unknown;
    const list = Array.isArray(raw) ? raw : [];
    const items: StudioDatabaseBackupItem[] = [];
    for (const entry of list) {
      if (!entry || typeof entry !== 'object') continue;
      const e = entry as Record<string, unknown>;
      const id = typeof e['id'] === 'string' ? e['id'].trim() : '';
      const fileName = typeof e['fileName'] === 'string' ? e['fileName'].trim() : '';
      const targetVal = e['target'] === 'production' ? 'production' : 'test';
      const engineVal =
        e['engine'] === 'ssh_sqlite' || e['engine'] === 'postgres' ? e['engine'] : 'sqlite';
      const filePath =
        typeof e['filePath'] === 'string' && e['filePath'].trim()
          ? e['filePath'].trim()
          : join(backupsDirPath(workspacePath), fileName);
      if (!id || !fileName) continue;
      items.push({
        id,
        target: targetVal,
        engine: engineVal,
        fileName,
        filePath,
        sizeBytes: typeof e['sizeBytes'] === 'number' && Number.isFinite(e['sizeBytes']) ? e['sizeBytes'] : 0,
        tableCount: typeof e['tableCount'] === 'number' && Number.isFinite(e['tableCount']) ? e['tableCount'] : null,
        createdAt: typeof e['createdAt'] === 'string' ? e['createdAt'] : new Date().toISOString(),
        note: typeof e['note'] === 'string' ? e['note'] : '',
      });
    }
    return items;
  } catch {
    return [];
  }
}

function writeBackupManifest(workspacePath: string, items: StudioDatabaseBackupItem[]): void {
  const dir = backupsDirPath(workspacePath);
  mkdirSync(dir, { recursive: true });
  writeFileSync(backupsManifestPath(workspacePath), JSON.stringify(items, null, 2), 'utf8');
}

function formatBackupTimestamp(date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function countSqliteTablesInFile(filePath: string): number {
  const db = new Database(filePath, { readonly: true, fileMustExist: true });
  try {
    const row = db
      .prepare("SELECT COUNT(*) AS cnt FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .get() as { cnt: number };
    return Number(row?.cnt ?? 0);
  } finally {
    db.close();
  }
}

async function backupLocalSqliteFile(srcPath: string, destPath: string): Promise<number> {
  if (!existsSync(srcPath)) {
    throw appError('NOT_FOUND', `找不到要备份的 SQLite 文件：${srcPath}`);
  }
  const db = new Database(srcPath, { fileMustExist: true });
  try {
    await db.backup(destPath);
  } finally {
    db.close();
  }
  return countSqliteTablesInFile(destPath);
}

async function backupRemoteSshSqlite(
  prod: StoredProductionDbConfig,
  destPath: string,
): Promise<number> {
  if (!isProductionConfigured(prod)) {
    throw appError('VALIDATION_ERROR', '请先配置并保存 SSH 远端 SQLite 连接信息');
  }
  const sshHost = prod.sshHost.trim();
  const sshUser = prod.sshUsername.trim();
  const sshPort = prod.sshPort || 22;
  const keyPath = prod.sshPrivateKeyPath.trim();
  const args: string[] = [
    ...(keyPath ? ['-i', keyPath] : []),
    '-p',
    String(sshPort),
    '-o',
    'BatchMode=yes',
    '-o',
    'ConnectTimeout=10',
    '-o',
    'StrictHostKeyChecking=accept-new',
    `${sshUser}@${sshHost}`,
    'python3 -',
  ];
  const encodedPayload = Buffer.from(
    JSON.stringify({ dbPath: prod.sqlitePath.trim() }),
    'utf8',
  ).toString('base64');
  const script = `PAYLOAD_B64 = "${encodedPayload}"\n${REMOTE_SQLITE_BACKUP_SCRIPT}`;

  const child = spawn('ssh', args, { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const stderrChunks: Buffer[] = [];
  child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));

  const timer = setTimeout(() => {
    try {
      child.kill();
    } catch {
      /* ignore */
    }
  }, 120_000);

  const exitPromise = new Promise<number | null>((res, rej) => {
    child.on('error', rej);
    child.on('close', (code) => res(code));
  });

  try {
    child.stdin.write(script, 'utf8');
    child.stdin.end();
    await pipeline(child.stdout, createGunzip(), createWriteStream(destPath));
    const exitCode = await exitPromise;
    if (exitCode !== 0) {
      const stderr = Buffer.concat(stderrChunks).toString('utf8').trim();
      throw new Error(stderr || `SSH 备份命令退出码 ${exitCode}`);
    }
    return countSqliteTablesInFile(destPath);
  } catch (err) {
    rmSync(destPath, { force: true });
    const stderr = Buffer.concat(stderrChunks).toString('utf8').trim();
    throw appError('CONFLICT', `SSH 远程数据库备份失败：${redactDbError(stderr || err)}`);
  } finally {
    clearTimeout(timer);
  }
}

function escapePgLiteral(value: unknown): string {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'boolean') return value ? 'TRUE' : 'FALSE';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : 'NULL';
  if (value instanceof Date) return `'${value.toISOString().replace(/'/g, "''")}'`;
  if (Buffer.isBuffer(value)) return `'\\x${value.toString('hex')}'`;
  const text = typeof value === 'object' ? JSON.stringify(value) : String(value);
  return `'${text.replace(/'/g, "''")}'`;
}

async function backupPostgresDatabase(
  prod: StoredProductionDbConfig,
  destPath: string,
): Promise<number> {
  if (!isProductionConfigured(prod)) {
    throw appError('VALIDATION_ERROR', '请先配置并保存 PostgreSQL 连接信息');
  }
  const safeSchema = assertSafeIdentifier(prod.schema || 'public', 'Schema');
  let pgDumpMissing = false;

  try {
    const args: string[] = ['--no-owner', '--no-privileges', '--format=plain', '--schema', safeSchema];
    const env: NodeJS.ProcessEnv = { ...process.env };
    if (prod.connectionUrl.trim()) {
      args.push('--dbname', prod.connectionUrl.trim());
    } else {
      if (prod.host.trim()) args.push('-h', prod.host.trim());
      if (prod.port) args.push('-p', String(prod.port));
      if (prod.username.trim()) args.push('-U', prod.username.trim());
      if (prod.database.trim()) args.push('-d', prod.database.trim());
      if (prod.password) env['PGPASSWORD'] = prod.password;
    }
    if (prod.ssl) env['PGSSLMODE'] = 'require';

    const child = spawn('pg_dump', args, { windowsHide: true, env, stdio: ['ignore', 'pipe', 'pipe'] });
    const stderrChunks: Buffer[] = [];
    child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk));
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* ignore */
      }
    }, 120_000);

    const exitPromise = new Promise<number | null>((res, rej) => {
      child.on('error', rej);
      child.on('close', (code) => res(code));
    });

    try {
      await pipeline(child.stdout, createWriteStream(destPath));
      const exitCode = await exitPromise;
      if (exitCode !== 0) {
        const stderr = Buffer.concat(stderrChunks).toString('utf8').trim();
        throw new Error(stderr || `pg_dump 退出码 ${exitCode}`);
      }
    } finally {
      clearTimeout(timer);
    }

    return await withPgClient(prod, async (client) => {
      const cntRes = await client.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM information_schema.tables WHERE table_schema = $1 AND table_type = 'BASE TABLE'`,
        [safeSchema],
      );
      return Number(cntRes.rows[0]?.cnt ?? 0);
    });
  } catch (err) {
    rmSync(destPath, { force: true });
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      pgDumpMissing = true;
    } else {
      throw appError('CONFLICT', `PostgreSQL pg_dump 备份失败：${redactDbError(err)}`);
    }
  }

  if (!pgDumpMissing) {
    throw appError('CONFLICT', 'PostgreSQL 备份失败');
  }

  // Fallback: pure-Node SQL INSERT dump when pg_dump binary is unavailable
  return withPgClient(prod, async (client) => {
    const tables = await pgListTables(client, safeSchema);
    const out = createWriteStream(destPath, { encoding: 'utf8' });
    const writeChunk = (text: string) =>
      new Promise<void>((res, rej) => {
        if (out.write(text)) res();
        else out.once('drain', res);
        out.once('error', rej);
      });
    try {
      await writeChunk(
        `-- Daxe Studio PostgreSQL SQL Backup\n-- Schema: ${safeSchema}\n-- GeneratedAt: ${new Date().toISOString()}\n-- Note: pg_dump unavailable; data exported as INSERT statements.\n\n`,
      );
      for (const tbl of tables) {
        const qualified = `${quoteIdent(safeSchema)}.${quoteIdent(tbl.name)}`;
        const colNames = tbl.columns.map((c) => c.name);
        if (colNames.length === 0) continue;
        await writeChunk(`-- Table: ${tbl.name} (${tbl.rowCount} rows)\n`);
        const res = await client.query<Record<string, unknown>>(`SELECT * FROM ${qualified}`);
        const colsSql = colNames.map(quoteIdent).join(', ');
        for (const row of res.rows) {
          const valsSql = colNames.map((c) => escapePgLiteral(row[c])).join(', ');
          await writeChunk(`INSERT INTO ${qualified} (${colsSql}) VALUES (${valsSql});\n`);
        }
        await writeChunk('\n');
      }
      await new Promise<void>((res, rej) => {
        out.end((err?: Error | null) => (err ? rej(err) : res()));
      });
      return tables.length;
    } catch (err) {
      out.destroy();
      rmSync(destPath, { force: true });
      throw appError('CONFLICT', `PostgreSQL SQL 导出备份失败：${redactDbError(err)}`);
    }
  });
}

export function listStudioDatabaseBackups(
  workspacePath: string,
  target?: StudioDatabaseTarget,
): { backups: StudioDatabaseBackupItem[] } {
  const existing = readBackupManifest(workspacePath);
  const alive: StudioDatabaseBackupItem[] = [];
  let changed = false;
  for (const item of existing) {
    let safePath: string;
    try {
      safePath = assertBackupPathContained(workspacePath, item.filePath);
    } catch {
      changed = true;
      continue;
    }
    if (!existsSync(safePath)) {
      changed = true;
      continue;
    }
    const st = statSync(safePath);
    if (st.size !== item.sizeBytes || safePath !== item.filePath) {
      changed = true;
    }
    alive.push({
      ...item,
      filePath: safePath,
      sizeBytes: st.size,
    });
  }
  alive.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  if (changed) {
    writeBackupManifest(workspacePath, alive);
  }
  const filtered = target ? alive.filter((item) => item.target === target) : alive;
  return { backups: filtered };
}

export async function createStudioDatabaseBackup(
  workspacePath: string,
  input: z.infer<typeof StudioDatabaseBackupCreateSchema>,
): Promise<{ ok: true; backup: StudioDatabaseBackupItem }> {
  const config = readLocalConfig(workspacePath);
  const dir = backupsDirPath(workspacePath);
  mkdirSync(dir, { recursive: true });
  ensureDatabaseGitignore(workspacePath);

  const id = `bkp_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
  const stamp = formatBackupTimestamp();
  const suffix = randomBytes(2).toString('hex');
  const note = (input.note ?? '').trim();

  let engine: StudioDatabaseBackupItem['engine'] = 'sqlite';
  let ext = 'db';
  if (input.target === 'production') {
    engine = config.production.engine;
    ext = engine === 'postgres' ? 'sql' : 'db';
  }

  const fileName = `${input.target}-${engine}-${stamp}-${suffix}.${ext}`;
  const destPath = assertBackupPathContained(workspacePath, join(dir, fileName));

  let tableCount: number | null = null;
  if (input.target === 'test') {
    tableCount = await backupLocalSqliteFile(testDbFilePath(workspacePath), destPath);
  } else if (config.production.engine === 'sqlite') {
    const srcPath = resolveProductionSqlitePath(workspacePath, config.production.sqlitePath);
    tableCount = await backupLocalSqliteFile(srcPath, destPath);
  } else if (config.production.engine === 'ssh_sqlite') {
    tableCount = await backupRemoteSshSqlite(config.production, destPath);
  } else {
    tableCount = await backupPostgresDatabase(config.production, destPath);
  }

  const sizeBytes = existsSync(destPath) ? statSync(destPath).size : 0;
  const backup: StudioDatabaseBackupItem = {
    id,
    target: input.target,
    engine,
    fileName,
    filePath: destPath,
    sizeBytes,
    tableCount,
    createdAt: new Date().toISOString(),
    note,
  };

  const current = listStudioDatabaseBackups(workspacePath).backups;
  writeBackupManifest(workspacePath, [backup, ...current]);
  return { ok: true, backup };
}

export function getStudioDatabaseBackupFile(
  workspacePath: string,
  backupId: string,
): { backup: StudioDatabaseBackupItem; filePath: string } {
  const safeId = backupId.trim();
  if (!safeId || safeId.includes('/') || safeId.includes('\\') || safeId.includes('..')) {
    throw appError('VALIDATION_ERROR', '非法的备份 ID');
  }
  const { backups } = listStudioDatabaseBackups(workspacePath);
  const found = backups.find((item) => item.id === safeId);
  if (!found) {
    throw appError('NOT_FOUND', `找不到备份记录：${safeId}`);
  }
  const filePath = assertBackupPathContained(workspacePath, found.filePath);
  if (!existsSync(filePath)) {
    throw appError('NOT_FOUND', `备份文件不存在：${found.fileName}`);
  }
  return { backup: found, filePath };
}

export function deleteStudioDatabaseBackup(
  workspacePath: string,
  backupId: string,
): { ok: true; id: string } {
  const safeId = backupId.trim();
  if (!safeId || safeId.includes('/') || safeId.includes('\\') || safeId.includes('..')) {
    throw appError('VALIDATION_ERROR', '非法的备份 ID');
  }
  const existing = readBackupManifest(workspacePath);
  const found = existing.find((item) => item.id === safeId);
  if (!found) {
    throw appError('NOT_FOUND', `找不到备份记录：${safeId}`);
  }
  const safePath = assertBackupPathContained(workspacePath, found.filePath);
  if (existsSync(safePath)) {
    rmSync(safePath, { force: true });
  }
  const next = existing.filter((item) => item.id !== safeId);
  writeBackupManifest(workspacePath, next);
  return { ok: true, id: safeId };
}
