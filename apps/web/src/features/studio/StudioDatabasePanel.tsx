import { useCallback, useEffect, useMemo, useRef, useState, type ReactElement } from 'react';
import { ApiError } from '../../lib/api.ts';
import type {
  StudioDataAccessConfig,
  StudioDatabaseBackupItem,
  StudioDatabaseColumnInfo,
  StudioDatabaseConfirmAction,
  StudioDatabaseConfirmChallenge,
  StudioDatabaseProductionConfigPatch,
  StudioDatabaseQueryResult,
  StudioDatabaseRowsPage,
  StudioDatabaseState,
  StudioDatabaseTableInfo,
  StudioDatabaseTarget,
  StudioProductionDbEngine,
  StudioProjectRecord,
} from './contracts.ts';
import type { StudioApi } from './studio-api.ts';

export interface StudioDatabasePanelProps {
  api: StudioApi;
  project: StudioProjectRecord;
  config: StudioDataAccessConfig;
  dirty: boolean;
  onEnsureSaved: () => Promise<StudioDataAccessConfig | null>;
  onDatabaseStateChanged?: (state: StudioDatabaseState) => void;
}

interface RowEditorState {
  mode: 'create' | 'edit';
  originalRow?: Record<string, unknown>;
  match?: Record<string, unknown>;
  values: Record<string, string>;
  nulls: Record<string, boolean>;
}

interface PendingConfirmDialog {
  challenge: StudioDatabaseConfirmChallenge;
  codeInput: string;
  error: string;
  submitting: boolean;
  execute: (proof: { confirmId: string; confirmCode: string }) => Promise<void>;
}

const ACTION_LABELS: Record<StudioDatabaseConfirmAction, string> = {
  read: '查询数据',
  create: '新增记录',
  update: '修改记录',
  delete: '删除记录',
  query: '执行 SQL',
};

type DbConnStatus = 'idle' | 'connecting' | 'connected' | 'error';

interface DbConnInfo {
  status: DbConnStatus;
  serverVersion?: string;
  tableCount?: number;
  latencyMs?: number;
  message?: string;
  connectedAt?: string;
}

const lastConnCache = new Map<string, DbConnInfo>();

function connCacheKey(projectId: string, target: StudioDatabaseTarget): string {
  return `${projectId}:${target}`;
}

function lastTargetStorageKey(projectId: string): string {
  return `daxe.studio.db.lastTarget.${projectId}`;
}

function readStoredLastTarget(projectId: string): StudioDatabaseTarget | null {
  try {
    if (typeof localStorage === 'undefined') return null;
    const raw = localStorage.getItem(lastTargetStorageKey(projectId));
    return raw === 'production' || raw === 'test' ? raw : null;
  } catch {
    return null;
  }
}

function writeStoredLastTarget(projectId: string, target: StudioDatabaseTarget | null): void {
  try {
    if (typeof localStorage === 'undefined') return;
    if (target) localStorage.setItem(lastTargetStorageKey(projectId), target);
    else localStorage.removeItem(lastTargetStorageKey(projectId));
  } catch {
    /* ignore */
  }
}

function unlockStorageKey(projectId: string): string {
  return `daxe.studio.db.unlock.${projectId}`;
}

function readStoredUnlockToken(projectId: string): string {
  try {
    return typeof sessionStorage === 'undefined' ? '' : (sessionStorage.getItem(unlockStorageKey(projectId)) ?? '');
  } catch {
    return '';
  }
}

function writeStoredUnlockToken(projectId: string, token: string): void {
  try {
    if (typeof sessionStorage === 'undefined') return;
    if (token) sessionStorage.setItem(unlockStorageKey(projectId), token);
    else sessionStorage.removeItem(unlockStorageKey(projectId));
  } catch {
    /* ignore */
  }
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatCellValue(value: unknown): string {
  if (value === null || value === undefined) return 'NULL';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'object') {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

function isNumericSqlType(sqlType: string): boolean {
  return /(INT|REAL|FLOAT|DOUBLE|NUMERIC|DECIMAL|BIGINT|SMALLINT|SERIAL)/i.test(sqlType);
}

function isBooleanSqlType(sqlType: string): boolean {
  return /\bBOOL(EAN)?\b/i.test(sqlType);
}

function buildMatchFromRow(
  row: Record<string, unknown>,
  primaryKeys: readonly string[],
  syntheticKey: string | null,
): Record<string, unknown> {
  const match: Record<string, unknown> = {};
  if (primaryKeys.length > 0) {
    for (const pk of primaryKeys) match[pk] = row[pk] ?? null;
    return match;
  }
  if (syntheticKey && syntheticKey in row) {
    match[syntheticKey] = row[syntheticKey];
    return match;
  }
  for (const [k, v] of Object.entries(row)) match[k] = v;
  return match;
}

function matchesRow(row: Record<string, unknown>, match: Record<string, unknown>): boolean {
  return Object.entries(match).every(([k, v]) => {
    const cur = row[k] === undefined ? null : row[k];
    const targetVal = v === undefined ? null : v;
    return cur === targetVal || String(cur) === String(targetVal);
  });
}

export function StudioDatabasePanel({
  api,
  project,
  config,
  dirty,
  onEnsureSaved,
  onDatabaseStateChanged,
}: StudioDatabasePanelProps): ReactElement {
  const [unlockToken, setUnlockToken] = useState<string>(() => readStoredUnlockToken(project.id));
  const [unlockPasswordInput, setUnlockPasswordInput] = useState('');
  const [unlockError, setUnlockError] = useState('');

  // 密码管理弹窗
  const [showPasswordModal, setShowPasswordModal] = useState(false);
  const [pwMode, setPwMode] = useState<'set' | 'remove'>('set');
  const [pwCurrent, setPwCurrent] = useState('');
  const [pwNew, setPwNew] = useState('');
  const [pwConfirm, setPwConfirm] = useState('');
  const [pwError, setPwError] = useState('');

  const [dbState, setDbState] = useState<StudioDatabaseState | null>(null);
  const [target, setTarget] = useState<StudioDatabaseTarget>(() => readStoredLastTarget(project.id) ?? 'test');
  const [connByTarget, setConnByTarget] = useState<Record<StudioDatabaseTarget, DbConnInfo>>(() => ({
    test: lastConnCache.get(connCacheKey(project.id, 'test')) ?? { status: 'idle' },
    production: lastConnCache.get(connCacheKey(project.id, 'production')) ?? { status: 'idle' },
  }));
  const connectSeqRef = useRef(0);
  const autoConnectedKeyRef = useRef('');
  const [loadingState, setLoadingState] = useState(false);
  const [busyAction, setBusyAction] = useState('');
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  // 生产数据库连接表单状态
  const [showProdForm, setShowProdForm] = useState(false);
  const [prodEngine, setProdEngine] = useState<StudioProductionDbEngine>('ssh_sqlite');
  const [prodLabel, setProdLabel] = useState('生产数据库');
  const [prodUrl, setProdUrl] = useState('');
  const [prodHost, setProdHost] = useState('');
  const [prodPort, setProdPort] = useState('5432');
  const [prodDatabase, setProdDatabase] = useState('');
  const [prodUsername, setProdUsername] = useState('');
  const [prodPassword, setProdPassword] = useState('');
  const [prodClearPassword, setProdClearPassword] = useState(false);
  const [prodClearUrl, setProdClearUrl] = useState(false);
  const [prodSchema, setProdSchema] = useState('public');
  const [prodSsl, setProdSsl] = useState(false);
  const [prodSqlitePath, setProdSqlitePath] = useState('');
  const [prodSshHost, setProdSshHost] = useState('');
  const [prodSshPort, setProdSshPort] = useState('22');
  const [prodSshUser, setProdSshUser] = useState('root');
  const [prodSshKeyPath, setProdSshKeyPath] = useState('');
  const [prodApiUrl, setProdApiUrl] = useState('');
  const [prodReadOnly, setProdReadOnly] = useState(false);
  const [testConnResult, setTestConnResult] = useState<{ ok: boolean; message: string } | null>(null);

  // 表列表与行数据状态
  const [tables, setTables] = useState<StudioDatabaseTableInfo[]>([]);
  const [tableFilter, setTableFilter] = useState('');
  const [tablesReadOnly, setTablesReadOnly] = useState(false);
  const [selectedTable, setSelectedTable] = useState('');
  const [rowsPage, setRowsPage] = useState<StudioDatabaseRowsPage | null>(null);
  const [loadingTables, setLoadingTables] = useState(false);
  const [loadingRows, setLoadingRows] = useState(false);
  const [searchInput, setSearchInput] = useState('');
  const [searchApplied, setSearchApplied] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(25);

  // 增改弹窗 & 删除确认 & 重置确认 & 二次验证弹窗
  const [editor, setEditor] = useState<RowEditorState | null>(null);
  const [deletingRow, setDeletingRow] = useState<{
    match: Record<string, unknown>;
    preview: string;
  } | null>(null);
  const [confirmResetTest, setConfirmResetTest] = useState(false);
  const [confirmDialog, setConfirmDialog] = useState<PendingConfirmDialog | null>(null);

  // 数据库一键备份与备份记录
  const [backups, setBackups] = useState<StudioDatabaseBackupItem[]>([]);
  const [loadingBackups, setLoadingBackups] = useState(false);
  const [showBackups, setShowBackups] = useState(false);
  const [deletingBackupId, setDeletingBackupId] = useState<string | null>(null);

  // SQL 查询控制台
  const [showSql, setShowSql] = useState(false);
  const [sqlText, setSqlText] = useState('');
  const [sqlConfirmWrite, setSqlConfirmWrite] = useState(false);
  const [sqlResult, setSqlResult] = useState<StudioDatabaseQueryResult | null>(null);
  const [sqlError, setSqlError] = useState('');

  const schemaByTableName = useMemo(() => {
    const map = new Map<string, (typeof config.tables)[number]>();
    for (const tbl of config.tables) map.set(tbl.name, tbl);
    return map;
  }, [config.tables]);

  const filteredTables = useMemo(() => {
    const q = tableFilter.trim().toLowerCase();
    if (!q) return tables;
    return tables.filter((tbl) => {
      const label = (schemaByTableName.get(tbl.name)?.label ?? '').toLowerCase();
      return tbl.name.toLowerCase().includes(q) || label.includes(q);
    });
  }, [schemaByTableName, tableFilter, tables]);

  const isLocked = Boolean(dbState?.accessGuard?.enabled && !dbState?.accessGuard?.unlocked);

  const hydrateProdForm = useCallback((state: StudioDatabaseState) => {
    const p = state.production;
    setProdEngine(p.engine);
    setProdLabel(p.label || '生产数据库');
    setProdHost(p.host || '');
    setProdPort(String(p.port || 5432));
    setProdDatabase(p.database || '');
    setProdUsername(p.username || '');
    setProdSchema(p.schema || 'public');
    setProdSsl(Boolean(p.ssl));
    setProdSqlitePath(p.sqlitePath || '');
    setProdSshHost(p.sshHost || '');
    setProdSshPort(String(p.sshPort || 22));
    setProdSshUser(p.sshUsername || 'root');
    setProdSshKeyPath(p.sshPrivateKeyPath || '');
    setProdApiUrl(p.apiUrl || '');
    setProdReadOnly(Boolean(p.readOnly));
    setProdUrl('');
    setProdPassword('');
    setProdClearPassword(false);
    setProdClearUrl(false);
    setShowProdForm(!p.configured);
  }, []);

  const setConnState = useCallback(
    (envTarget: StudioDatabaseTarget, info: DbConnInfo) => {
      if (info.status === 'connected' || info.status === 'error') {
        lastConnCache.set(connCacheKey(project.id, envTarget), info);
      }
      setConnByTarget((prev) => ({ ...prev, [envTarget]: info }));
    },
    [project.id],
  );

  const loadDatabaseState = useCallback(
    async (overrideToken?: string) => {
      if (typeof api.getDatabaseState !== 'function') return;
      const tokenToUse = overrideToken !== undefined ? overrideToken : unlockToken;
      setLoadingState(true);
      setError('');
      try {
        const state = await api.getDatabaseState(project.id, tokenToUse || undefined);
        setDbState(state);
        onDatabaseStateChanged?.(state);
        const preferred =
          state.lastConnectedTarget ?? readStoredLastTarget(project.id) ?? state.activeTarget;
        setTarget(preferred);
        if (state.lastConnectedTarget) {
          writeStoredLastTarget(project.id, state.lastConnectedTarget);
        }
        if (!state.accessGuard?.enabled || state.accessGuard.unlocked) {
          hydrateProdForm(state);
        }
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : '读取数据库配置失败');
      } finally {
        setLoadingState(false);
      }
    },
    [api, hydrateProdForm, onDatabaseStateChanged, project.id, unlockToken],
  );

  const handlePossibleLockError = useCallback(
    (cause: unknown): boolean => {
      if (cause instanceof ApiError && cause.status === 401) {
        setUnlockToken('');
        writeStoredUnlockToken(project.id, '');
        setRowsPage(null);
        setTables([]);
        setConfirmDialog(null);
        void loadDatabaseState('');
        return true;
      }
      return false;
    },
    [loadDatabaseState, project.id],
  );

  useEffect(() => {
    void loadDatabaseState();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project.id]);

  const connectDatabase = useCallback(
    async (
      envTarget: StudioDatabaseTarget,
      options: { persist?: boolean; tokenOverride?: string; silent?: boolean } = {},
    ) => {
      if (typeof api.listDatabaseTables !== 'function') return;
      const tokenToUse = options.tokenOverride !== undefined ? options.tokenOverride : unlockToken;
      if (envTarget === 'production' && dbState && !dbState.production.configured) {
        setTables([]);
        setSelectedTable('');
        setRowsPage(null);
        setConnState('production', { status: 'idle', message: '尚未配置连接' });
        return;
      }
      if (envTarget === 'test' && dbState && !dbState.testDb.exists) {
        setTables([]);
        setSelectedTable('');
        setRowsPage(null);
        setConnState('test', { status: 'idle', message: '尚未生成测试库' });
        return;
      }

      const seq = ++connectSeqRef.current;
      setLoadingTables(true);
      setConnState(envTarget, { status: 'connecting', message: '正在连接数据库…' });
      if (!options.silent) setError('');
      const start = Date.now();
      try {
        let serverVersion = '本地 SQLite';
        let latencyMs = 0;
        let tableCount = 0;

        if (envTarget === 'production' && typeof api.testDatabaseConnection === 'function') {
          const [connRes, tblRes] = await Promise.all([
            api.testDatabaseConnection(project.id, undefined, tokenToUse || undefined),
            api.listDatabaseTables(project.id, 'production', tokenToUse || undefined),
          ]);
          if (seq !== connectSeqRef.current) return;
          serverVersion = connRes.serverVersion;
          latencyMs = connRes.latencyMs;
          tableCount = tblRes.tables.length;
          setTables(tblRes.tables);
          setTablesReadOnly(tblRes.readOnly);
          setSelectedTable((prev) => {
            if (prev && tblRes.tables.some((t) => t.name === prev)) return prev;
            return tblRes.tables[0]?.name ?? '';
          });
        } else {
          const res = await api.listDatabaseTables(project.id, envTarget, tokenToUse || undefined);
          if (seq !== connectSeqRef.current) return;
          latencyMs = Date.now() - start;
          tableCount = res.tables.length;
          if (envTarget === 'production') serverVersion = '生产数据库';
          setTables(res.tables);
          setTablesReadOnly(res.readOnly);
          setSelectedTable((prev) => {
            if (prev && res.tables.some((t) => t.name === prev)) return prev;
            return res.tables[0]?.name ?? '';
          });
        }

        const connectedAt = new Date().toISOString();
        setConnState(envTarget, {
          status: 'connected',
          serverVersion,
          tableCount,
          latencyMs,
          connectedAt,
        });
        writeStoredLastTarget(project.id, envTarget);

        if (options.persist !== false && typeof api.saveDatabaseConfig === 'function') {
          void api
            .saveDatabaseConfig(
              project.id,
              {
                activeTarget: envTarget,
                lastConnectedTarget: envTarget,
                lastConnectedAt: connectedAt,
              },
              tokenToUse || undefined,
            )
            .then((saved) => {
              if (seq === connectSeqRef.current) {
                setDbState(saved);
                onDatabaseStateChanged?.(saved);
              }
            })
            .catch(() => {
              /* ignore background persistence error */
            });
        }

        if (!options.silent) {
          setNotice(`已连接${envTarget === 'production' ? '生产' : '测试'}数据库（${serverVersion} · ${tableCount} 张表 · ${latencyMs}ms）`);
        }
      } catch (cause) {
        if (seq !== connectSeqRef.current) return;
        if (handlePossibleLockError(cause)) return;
        const msg = cause instanceof Error ? cause.message : '连接数据库失败';
        setTables([]);
        setRowsPage(null);
        setConnState(envTarget, { status: 'error', message: msg });
        setError(msg);
      } finally {
        if (seq === connectSeqRef.current) setLoadingTables(false);
      }
    },
    [api, dbState, handlePossibleLockError, project.id, setConnState, unlockToken],
  );

  const loadTables = useCallback(
    async (envTarget: StudioDatabaseTarget, tokenOverride?: string) => {
      await connectDatabase(envTarget, { persist: false, tokenOverride, silent: true });
    },
    [connectDatabase],
  );

  const loadBackups = useCallback(
    async (tokenOverride?: string) => {
      if (typeof api.listDatabaseBackups !== 'function') return;
      const tokenToUse = tokenOverride !== undefined ? tokenOverride : unlockToken;
      setLoadingBackups(true);
      try {
        const res = await api.listDatabaseBackups(project.id, undefined, tokenToUse || undefined);
        setBackups(res.backups);
        if (res.backups.length > 0) setShowBackups((prev) => prev || res.backups.length > 0);
      } catch (cause) {
        if (handlePossibleLockError(cause)) return;
      } finally {
        setLoadingBackups(false);
      }
    },
    [api, handlePossibleLockError, project.id, unlockToken],
  );

  useEffect(() => {
    if (!dbState || isLocked) {
      setBackups([]);
      return;
    }
    void loadBackups();
  }, [dbState?.accessGuard?.unlocked, isLocked, project.id]);

  const handleCreateBackup = async (backupTarget: StudioDatabaseTarget) => {
    if (typeof api.createDatabaseBackup !== 'function') return;
    setBusyAction('backup');
    setError('');
    setNotice('');
    try {
      const res = await api.createDatabaseBackup(
        project.id,
        { target: backupTarget },
        unlockToken || undefined,
      );
      setShowBackups(true);
      setNotice(
        `备份成功：${res.backup.fileName}（${formatBytes(res.backup.sizeBytes)}${res.backup.tableCount !== null ? ` · ${res.backup.tableCount} 张表` : ''}）`,
      );
      await loadBackups();
    } catch (cause) {
      if (handlePossibleLockError(cause)) return;
      setError(cause instanceof Error ? cause.message : '数据库备份失败');
    } finally {
      setBusyAction('');
    }
  };

  const handleDownloadBackup = async (item: StudioDatabaseBackupItem) => {
    if (typeof api.downloadDatabaseBackup !== 'function') return;
    setBusyAction(`dl:${item.id}`);
    setError('');
    try {
      await api.downloadDatabaseBackup(project.id, item.id, item.fileName, unlockToken || undefined);
    } catch (cause) {
      if (handlePossibleLockError(cause)) return;
      setError(cause instanceof Error ? cause.message : '下载备份失败');
    } finally {
      setBusyAction('');
    }
  };

  const handleDeleteBackup = async (item: StudioDatabaseBackupItem) => {
    if (typeof api.deleteDatabaseBackup !== 'function') return;
    setBusyAction(`del:${item.id}`);
    setError('');
    try {
      await api.deleteDatabaseBackup(project.id, item.id, unlockToken || undefined);
      setDeletingBackupId(null);
      setNotice(`已删除备份：${item.fileName}`);
      await loadBackups();
    } catch (cause) {
      if (handlePossibleLockError(cause)) return;
      setError(cause instanceof Error ? cause.message : '删除备份失败');
    } finally {
      setBusyAction('');
    }
  };

  useEffect(() => {
    if (!dbState || isLocked) return;
    if (target === 'production' && !dbState.production.configured) {
      setTables([]);
      setSelectedTable('');
      setRowsPage(null);
      return;
    }
    if (target === 'test' && !dbState.testDb.exists) {
      setTables([]);
      setSelectedTable('');
      setRowsPage(null);
      return;
    }
    const autoKey = `${project.id}:${target}:${unlockToken}`;
    if (autoConnectedKeyRef.current === autoKey) return;
    autoConnectedKeyRef.current = autoKey;
    void connectDatabase(target, { persist: true, silent: true });
  }, [
    connectDatabase,
    dbState?.accessGuard?.unlocked,
    dbState?.production?.configured,
    dbState?.testDb?.exists,
    isLocked,
    project.id,
    target,
    unlockToken,
  ]);

  // ── 统一二次验证流程（增 / 删 / 改 / 查 / SQL 全部必经） ──────────────────
  const openTwoStepConfirm = useCallback(
    async (
      action: StudioDatabaseConfirmAction,
      table: string,
      summary: string,
      execute: (proof: { confirmId: string; confirmCode: string }) => Promise<void>,
    ) => {
      if (typeof api.prepareDatabaseConfirm !== 'function') return;
      setBusyAction('prepare-confirm');
      setError('');
      try {
        const challenge = await api.prepareDatabaseConfirm(
          project.id,
          { target, action, ...(table ? { table } : {}), summary },
          unlockToken || undefined,
        );
        setConfirmDialog({
          challenge,
          codeInput: '',
          error: '',
          submitting: false,
          execute,
        });
      } catch (cause) {
        if (handlePossibleLockError(cause)) return;
        setError(cause instanceof Error ? cause.message : '申请二次验证码失败');
      } finally {
        setBusyAction('');
      }
    },
    [api, handlePossibleLockError, project.id, target, unlockToken],
  );

  const handleSubmitConfirmDialog = async () => {
    if (!confirmDialog) return;
    const trimmed = confirmDialog.codeInput.trim();
    if (trimmed !== confirmDialog.challenge.code) {
      setConfirmDialog((prev) =>
        prev ? { ...prev, error: '验证码不匹配，请输入上方显示的 4 位数字' } : null,
      );
      return;
    }
    setConfirmDialog((prev) => (prev ? { ...prev, submitting: true, error: '' } : null));
    const current = confirmDialog;
    try {
      await current.execute({ confirmId: current.challenge.confirmId, confirmCode: trimmed });
      setConfirmDialog(null);
    } catch (cause) {
      if (handlePossibleLockError(cause)) return;
      setConfirmDialog(null);
      setError(cause instanceof Error ? cause.message : '操作执行失败');
    }
  };

  const requestLoadRows = useCallback(
    (tableName: string, nextPage: number, nextPageSize: number, keyword: string) => {
      if (!tableName || typeof api.listDatabaseRows !== 'function') return;
      const summary = `表：${tableName} · 第 ${nextPage} 页（每页 ${nextPageSize} 条）${keyword.trim() ? ` · 搜索「${keyword.trim()}」` : ''}`;
      void openTwoStepConfirm('read', tableName, summary, async (confirm) => {
        setLoadingRows(true);
        setError('');
        try {
          const res = await api.listDatabaseRows!(
            project.id,
            tableName,
            {
              target,
              page: nextPage,
              pageSize: nextPageSize,
              ...(keyword.trim() ? { search: keyword.trim() } : {}),
            },
            { unlockToken: unlockToken || undefined, confirm },
          );
          setRowsPage(res);
          setPage(nextPage);
          setPageSize(nextPageSize);
          setSearchApplied(keyword);
          setNotice(`已通过二次验证，读取 ${tableName} 共 ${res.total} 条记录`);
        } finally {
          setLoadingRows(false);
        }
      });
    },
    [api, openTwoStepConfirm, project.id, target, unlockToken],
  );

  // ── 解锁 / 锁定 / 设置密码 ────────────────────────────────────────────────
  const handleUnlock = async () => {
    if (!unlockPasswordInput.trim() || typeof api.unlockDatabase !== 'function') return;
    setBusyAction('unlock');
    setUnlockError('');
    try {
      const res = await api.unlockDatabase(project.id, unlockPasswordInput);
      setUnlockToken(res.unlockToken);
      writeStoredUnlockToken(project.id, res.unlockToken);
      setUnlockPasswordInput('');
      setNotice('数据库已解锁（当前窗口会话有效 30 分钟）');
      await loadDatabaseState(res.unlockToken);
    } catch (cause) {
      setUnlockError(cause instanceof Error ? cause.message : '解锁失败，请检查密码');
    } finally {
      setBusyAction('');
    }
  };

  const handleLockNow = async () => {
    setBusyAction('lock');
    try {
      await api.lockDatabase?.(project.id, unlockToken || undefined);
    } catch {
      /* ignore */
    } finally {
      setUnlockToken('');
      writeStoredUnlockToken(project.id, '');
      setRowsPage(null);
      setTables([]);
      setConfirmDialog(null);
      setBusyAction('');
      setNotice('数据库已重新锁定');
      await loadDatabaseState('');
    }
  };

  const handleSaveAccessPassword = async () => {
    if (typeof api.setDatabaseAccessPassword !== 'function') return;
    setPwError('');
    if (pwMode === 'set') {
      if (pwNew.length < 4) {
        setPwError('新密码长度至少 4 位');
        return;
      }
      if (pwNew !== pwConfirm) {
        setPwError('两次输入的新密码不一致');
        return;
      }
    }
    setBusyAction('save-pw');
    try {
      const res = await api.setDatabaseAccessPassword(project.id, {
        action: pwMode,
        ...(dbState?.accessGuard?.enabled ? { currentPassword: pwCurrent } : {}),
        ...(pwMode === 'set' ? { newPassword: pwNew } : {}),
      });
      const nextToken = res.unlockToken ?? '';
      setUnlockToken(nextToken);
      writeStoredUnlockToken(project.id, nextToken);
      setDbState(res.state);
      setShowPasswordModal(false);
      setPwCurrent('');
      setPwNew('');
      setPwConfirm('');
      setNotice(pwMode === 'set' ? '数据库访问密码已保存并生效' : '数据库访问密码保护已移除');
    } catch (cause) {
      setPwError(cause instanceof Error ? cause.message : '操作失败');
    } finally {
      setBusyAction('');
    }
  };

  const handleSwitchTarget = async (next: StudioDatabaseTarget) => {
    if (next === target) return;
    setTarget(next);
    setSelectedTable('');
    setRowsPage(null);
    setTables([]);
    setTableFilter('');
    setPage(1);
    setSearchInput('');
    setSearchApplied('');
    setNotice('');
    setError('');
    setSqlResult(null);
    setSqlError('');
    setTestConnResult(null);
    if (next === 'production' && dbState && !dbState.production.configured) {
      setShowProdForm(true);
    }
    if (typeof api.saveDatabaseConfig === 'function') {
      try {
        const saved = await api.saveDatabaseConfig(
          project.id,
          { activeTarget: next },
          unlockToken || undefined,
        );
        setDbState(saved);
        onDatabaseStateChanged?.(saved);
        if (saved.previewReloaded) {
          setNotice(
            next === 'production'
              ? '已切换到生产数据库，预览服务已自动重载至生产数据源'
              : '已切换到本地测试数据库，预览服务已自动重载至本地测试数据源',
          );
        }
      } catch (cause) {
        handlePossibleLockError(cause);
      }
    }
  };

  const handleReuseDeploySsh = async () => {
    if (typeof api.getDeployState !== 'function') return;
    try {
      const deploy = await api.getDeployState(project.id);
      const ssh = deploy.config.ssh;
      setProdEngine('ssh_sqlite');
      if (ssh.host) setProdSshHost(ssh.host);
      if (ssh.port) setProdSshPort(String(ssh.port));
      if (ssh.username) setProdSshUser(ssh.username);
      if (ssh.privateKeyPath) setProdSshKeyPath(ssh.privateKeyPath);
      if (ssh.publicUrl && !prodApiUrl) setProdApiUrl(ssh.publicUrl);
      if (!prodSqlitePath) setProdSqlitePath('/opt/daxe/data/daex.db');
      setNotice('已填入项目部署 SSH 配置（默认远端库路径 /opt/daxe/data/daex.db）');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '读取部署 SSH 配置失败');
    }
  };

  const buildProdPatch = (): StudioDatabaseProductionConfigPatch => ({
    engine: prodEngine,
    label: prodLabel.trim() || '生产数据库',
    ...(prodClearUrl ? { clearConnectionUrl: true } : prodUrl.trim() ? { connectionUrl: prodUrl.trim() } : {}),
    host: prodHost.trim(),
    port: Number.parseInt(prodPort, 10) || 5432,
    database: prodDatabase.trim(),
    username: prodUsername.trim(),
    ...(prodClearPassword ? { clearPassword: true } : prodPassword ? { password: prodPassword } : {}),
    schema: prodSchema.trim() || 'public',
    ssl: prodSsl,
    sqlitePath: prodSqlitePath.trim(),
    sshHost: prodSshHost.trim(),
    sshPort: Number.parseInt(prodSshPort, 10) || 22,
    sshUsername: prodSshUser.trim() || 'root',
    sshPrivateKeyPath: prodSshKeyPath.trim(),
    apiUrl: prodApiUrl.trim(),
    readOnly: prodReadOnly,
  });

  const handleTestProductionConnection = async () => {
    if (typeof api.testDatabaseConnection !== 'function') return;
    setBusyAction('test-conn');
    setTestConnResult(null);
    setError('');
    try {
      const res = await api.testDatabaseConnection(
        project.id,
        { production: buildProdPatch() },
        unlockToken || undefined,
      );
      setTestConnResult({ ok: res.ok, message: res.message });
    } catch (cause) {
      if (handlePossibleLockError(cause)) return;
      setTestConnResult({
        ok: false,
        message: cause instanceof Error ? cause.message : '连接测试失败',
      });
    } finally {
      setBusyAction('');
    }
  };

  const handleSaveProductionConfig = async () => {
    if (typeof api.saveDatabaseConfig !== 'function') return;
    setBusyAction('save-prod');
    setError('');
    setNotice('');
    try {
      const saved = await api.saveDatabaseConfig(
        project.id,
        { activeTarget: 'production', production: buildProdPatch() },
        unlockToken || undefined,
      );
      setDbState(saved);
      onDatabaseStateChanged?.(saved);
      hydrateProdForm(saved);
      setShowProdForm(false);
      autoConnectedKeyRef.current = `${project.id}:production:${unlockToken}`;
      setNotice(
        saved.previewReloaded
          ? '生产数据库连接配置已保存（密码仅存本机且已加入 .gitignore），预览服务已自动重载至生产数据源'
          : '生产数据库连接配置已保存（密码仅存本机且已加入 .gitignore）',
      );
      await connectDatabase('production', { persist: true });
    } catch (cause) {
      if (handlePossibleLockError(cause)) return;
      setError(cause instanceof Error ? cause.message : '保存生产数据库配置失败');
    } finally {
      setBusyAction('');
    }
  };

  const handleInitTestDb = async (reset: boolean) => {
    if (typeof api.initTestDatabase !== 'function') return;
    setBusyAction(reset ? 'reset-test' : 'init-test');
    setError('');
    setNotice('');
    try {
      if (dirty) await onEnsureSaved();
      const res = await api.initTestDatabase(
        project.id,
        { reset, seed: true },
        unlockToken || undefined,
      );
      setConfirmResetTest(false);
      setNotice(
        reset
          ? `测试数据库已重置：共 ${res.tables.length} 张表，写入 ${res.rowsSeeded} 条示例数据`
          : `测试数据库已同步：新建 ${res.tablesCreated} 张表，新增 ${res.columnsAdded} 个字段，补充 ${res.rowsSeeded} 条示例数据`,
      );
      const nextState = await api.getDatabaseState?.(project.id, unlockToken || undefined);
      if (nextState) setDbState(nextState);
      setTables(res.tables);
      setTablesReadOnly(false);
      const nextTable =
        selectedTable && res.tables.some((t) => t.name === selectedTable)
          ? selectedTable
          : res.tables[0]?.name ?? '';
      setSelectedTable(nextTable);
      setRowsPage(null);
      const connectedAt = new Date().toISOString();
      setConnState('test', {
        status: 'connected',
        serverVersion: '本地 SQLite',
        tableCount: res.tables.length,
        connectedAt,
      });
      writeStoredLastTarget(project.id, 'test');
      autoConnectedKeyRef.current = `${project.id}:test:${unlockToken}`;
      if (typeof api.saveDatabaseConfig === 'function') {
        void api
          .saveDatabaseConfig(
            project.id,
            { activeTarget: 'test', lastConnectedTarget: 'test', lastConnectedAt: connectedAt },
            unlockToken || undefined,
          )
          .then((saved) => {
            setDbState(saved);
            onDatabaseStateChanged?.(saved);
          })
          .catch(() => {});
      }
    } catch (cause) {
      if (handlePossibleLockError(cause)) return;
      setError(cause instanceof Error ? cause.message : '生成测试数据库失败');
    } finally {
      setBusyAction('');
    }
  };

  const isReadOnly =
    target === 'production' && Boolean(rowsPage?.readOnly ?? tablesReadOnly ?? dbState?.production.readOnly);

  const openCreateEditor = () => {
    const cols =
      (rowsPage?.table === selectedTable ? rowsPage.columns : undefined) ??
      tables.find((t) => t.name === selectedTable)?.columns ??
      [];
    const values: Record<string, string> = {};
    const nulls: Record<string, boolean> = {};
    for (const col of cols) {
      values[col.name] = '';
      nulls[col.name] = false;
    }
    setEditor({ mode: 'create', values, nulls });
  };

  const openEditEditor = (row: Record<string, unknown>) => {
    if (!rowsPage) return;
    const values: Record<string, string> = {};
    const nulls: Record<string, boolean> = {};
    for (const col of rowsPage.columns) {
      const v = row[col.name];
      if (v === null || v === undefined) {
        values[col.name] = '';
        nulls[col.name] = true;
      } else {
        values[col.name] = formatCellValue(v);
        nulls[col.name] = false;
      }
    }
    setEditor({
      mode: 'edit',
      originalRow: row,
      match: buildMatchFromRow(row, rowsPage.primaryKeys, rowsPage.syntheticKey),
      values,
      nulls,
    });
  };

  const parseEditorFieldValue = (
    col: StudioDatabaseColumnInfo,
    raw: string,
    isNull: boolean,
  ): unknown => {
    if (isNull) return null;
    const fieldDef = schemaByTableName
      .get(selectedTable)
      ?.fields.find((f) => f.name === col.name);
    if (fieldDef?.type === 'boolean' || isBooleanSqlType(col.type)) {
      const useInt = target === 'test' || dbState?.production.engine !== 'postgres';
      if (raw === 'true' || raw === '1') return useInt ? 1 : true;
      if (raw === 'false' || raw === '0') return useInt ? 0 : false;
      return raw === '' ? null : raw;
    }
    if (fieldDef?.type === 'number' || isNumericSqlType(col.type)) {
      if (raw.trim() === '') return col.nullable ? null : 0;
      const num = Number(raw);
      return Number.isFinite(num) ? num : raw;
    }
    return raw;
  };

  const handleSubmitEditor = () => {
    if (!editor || !selectedTable) return;
    const cols =
      (rowsPage?.table === selectedTable ? rowsPage.columns : undefined) ??
      tables.find((t) => t.name === selectedTable)?.columns ??
      [];
    const payload: Record<string, unknown> = {};
    for (const col of cols) {
      const raw = editor.values[col.name] ?? '';
      const isNull = Boolean(editor.nulls[col.name]);
      if (editor.mode === 'create') {
        if (col.primaryKey && raw.trim() === '' && !isNull) continue;
        if (raw === '' && !isNull && col.defaultValue !== null) continue;
        payload[col.name] = parseEditorFieldValue(col, raw, isNull);
      } else {
        const orig = editor.originalRow?.[col.name];
        const nextVal = parseEditorFieldValue(col, raw, isNull);
        const origNorm = orig === undefined ? null : orig;
        if (String(origNorm) !== String(nextVal) || (origNorm === null) !== (nextVal === null)) {
          payload[col.name] = nextVal;
        }
      }
    }

    if (editor.mode === 'edit' && Object.keys(payload).length === 0) {
      setEditor(null);
      return;
    }

    const mode = editor.mode;
    const match = editor.match ?? {};
    const summary =
      mode === 'create'
        ? `向表 ${selectedTable} 新增 1 条记录：${JSON.stringify(payload).slice(0, 200)}`
        : `修改表 ${selectedTable} 记录（${JSON.stringify(match)}）：${JSON.stringify(payload).slice(0, 200)}`;
    setEditor(null);

    void openTwoStepConfirm(mode === 'create' ? 'create' : 'update', selectedTable, summary, async (confirm) => {
      if (mode === 'create') {
        const res = await api.insertDatabaseRow?.(
          project.id,
          selectedTable,
          { target, values: payload },
          { unlockToken: unlockToken || undefined, confirm },
        );
        if (res?.row) {
          setRowsPage((prev) =>
            prev && prev.table === selectedTable
              ? { ...prev, rows: [res.row, ...prev.rows], total: prev.total + 1 }
              : prev,
          );
          setTables((prev) =>
            prev.map((t) => (t.name === selectedTable ? { ...t, rowCount: t.rowCount + 1 } : t)),
          );
        }
        setNotice(`已通过二次验证，在 ${selectedTable} 新增 1 条记录`);
      } else {
        await api.updateDatabaseRow?.(
          project.id,
          selectedTable,
          { target, match, values: payload },
          { unlockToken: unlockToken || undefined, confirm },
        );
        setRowsPage((prev) =>
          prev && prev.table === selectedTable
            ? {
                ...prev,
                rows: prev.rows.map((r) => (matchesRow(r, match) ? { ...r, ...payload } : r)),
              }
            : prev,
        );
        setNotice(`已通过二次验证，更新 ${selectedTable} 中的记录`);
      }
    });
  };

  const handleConfirmDelete = () => {
    if (!deletingRow || !selectedTable) return;
    const targetDelete = deletingRow;
    setDeletingRow(null);
    void openTwoStepConfirm(
      'delete',
      selectedTable,
      `从表 ${selectedTable} 删除记录：${targetDelete.preview}`,
      async (confirm) => {
        await api.deleteDatabaseRow?.(
          project.id,
          selectedTable,
          { target, match: targetDelete.match },
          { unlockToken: unlockToken || undefined, confirm },
        );
        setRowsPage((prev) =>
          prev && prev.table === selectedTable
            ? {
                ...prev,
                rows: prev.rows.filter((r) => !matchesRow(r, targetDelete.match)),
                total: Math.max(0, prev.total - 1),
              }
            : prev,
        );
        setTables((prev) =>
          prev.map((t) => (t.name === selectedTable ? { ...t, rowCount: Math.max(0, t.rowCount - 1) } : t)),
        );
        setNotice(`已通过二次验证，从 ${selectedTable} 删除 1 条记录`);
      },
    );
  };

  const handleRunSql = () => {
    const trimmed = sqlText.trim();
    if (!trimmed || typeof api.executeDatabaseQuery !== 'function') return;
    void openTwoStepConfirm('query', '', `执行 SQL：${trimmed.slice(0, 260)}`, async (confirm) => {
      setSqlError('');
      setSqlResult(null);
      try {
        const res = await api.executeDatabaseQuery!(
          project.id,
          {
            target,
            sql: trimmed,
            ...(target === 'production' && sqlConfirmWrite ? { confirmWrite: true } : {}),
          },
          { unlockToken: unlockToken || undefined, confirm },
        );
        setSqlResult(res);
        if (res.isWrite) {
          void loadTables(target);
        }
      } catch (cause) {
        if (handlePossibleLockError(cause)) return;
        setSqlError(cause instanceof Error ? cause.message : 'SQL 执行失败');
      }
    });
  };

  const totalPages = rowsPage ? Math.max(1, Math.ceil(rowsPage.total / rowsPage.pageSize)) : 1;
  const matchedSchemaTable = schemaByTableName.get(selectedTable);
  const currentEditorColumns =
    (rowsPage?.table === selectedTable ? rowsPage.columns : undefined) ??
    tables.find((t) => t.name === selectedTable)?.columns ??
    [];
  const engineBadgeText =
    dbState?.production.engine === 'ssh_sqlite'
      ? 'SSH SQLite'
      : dbState?.production.engine === 'sqlite'
        ? 'SQLite'
        : 'PostgreSQL';

  // ── 锁定门禁页面 ──────────────────────────────────────────────────────────
  if (isLocked) {
    return (
      <div className="st-da__body st-db" data-testid="studio-database-locked">
        <div className="st-db__lock-screen">
          <div className="st-db__lock-card">
            <span className="st-badge st-badge--warn" style={{ alignSelf: 'flex-start' }}>
              已开启密码保护
            </span>
            <h4>数据库访问已锁定</h4>
            <p className="st-muted-xs">
              预览连接信息、查看或操作「临时测试库 / 生产库」前，请先输入访问密码解锁。所有增删改查仍需二次验证。
            </p>
            <form
              className="st-db__lock-form"
              onSubmit={(e) => {
                e.preventDefault();
                void handleUnlock();
              }}
            >
              <input
                type="password"
                className="st-input st-input--xs"
                data-testid="studio-db-unlock-input"
                placeholder="输入数据库访问密码…"
                value={unlockPasswordInput}
                onChange={(e) => setUnlockPasswordInput(e.target.value)}
                autoFocus
              />
              {unlockError && <div className="st-db__inline-msg is-error">{unlockError}</div>}
              <button
                type="submit"
                className="st-btn st-btn--primary st-btn--xs"
                data-testid="studio-db-unlock-btn"
                disabled={!unlockPasswordInput || busyAction === 'unlock'}
              >
                {busyAction === 'unlock' ? '验证中…' : '解锁数据库'}
              </button>
            </form>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="st-da__body st-db" data-testid="studio-database-panel">
      {/* 顶部环境切换条 + 密码管理 */}
      <div className="st-db__topbar">
        <div className="st-seg" role="group" aria-label="选择数据库环境">
          <button
            type="button"
            data-testid="studio-db-env-test"
            className={target === 'test' ? 'is-active' : ''}
            onClick={() => void handleSwitchTarget('test')}
          >
            临时测试数据库
          </button>
          <button
            type="button"
            data-testid="studio-db-env-production"
            className={target === 'production' ? 'is-active' : ''}
            onClick={() => void handleSwitchTarget('production')}
          >
            生产数据库
          </button>
        </div>

        <div className="st-db__env-badges">
          {target === 'test' ? (
            <span className="st-db__env-badge is-test">测试库 · 本地 SQLite</span>
          ) : (
            <>
              <span className="st-db__env-badge is-prod">生产库 · {engineBadgeText}</span>
              {isReadOnly && <span className="st-badge st-badge--warn">只读保护</span>}
            </>
          )}
          <span className="st-badge st-badge--muted" title="所有增删改查和 SQL 操作均需二次验证码确认">
            增删改查二次验证
          </span>
          <button
            type="button"
            className="st-btn st-btn--xs"
            data-testid="studio-db-password-btn"
            onClick={() => {
              setPwMode('set');
              setPwCurrent('');
              setPwNew('');
              setPwConfirm('');
              setPwError('');
              setShowPasswordModal(true);
            }}
          >
            {dbState?.accessGuard?.enabled ? '密码管理' : '设置访问密码'}
          </button>
          {dbState?.accessGuard?.enabled && (
            <button
              type="button"
              className="st-btn st-btn--ghost st-btn--xs"
              data-testid="studio-db-lock-btn"
              disabled={busyAction === 'lock'}
              onClick={() => void handleLockNow()}
            >
              立即锁定
            </button>
          )}
        </div>
      </div>

      {(notice || error) && (
        <div className={`st-da__banner ${error ? 'is-error' : 'is-ok'}`}>
          <span>{error || notice}</span>
        </div>
      )}

      {/* ── A. 临时测试数据库控制卡 ── */}
      {target === 'test' && (() => {
        const testConn = connByTarget.test;
        const connLabel =
          testConn.status === 'connected'
            ? '已连接'
            : testConn.status === 'connecting'
              ? '连接中…'
              : testConn.status === 'error'
                ? '连接失败'
                : '未连接';
        return (
          <div className="st-db__card" data-testid="studio-db-test-card">
            <div className="st-db__card-main">
              <div className="st-db__card-title-row">
                <strong>临时测试数据库（隔离沙箱）</strong>
                <span
                  className={`st-db__conn-pill is-${testConn.status}`}
                  data-testid="studio-db-conn-status"
                >
                  {connLabel}
                </span>
                {testConn.status === 'connected' && testConn.tableCount !== undefined && (
                  <span className="st-db__conn-meta">
                    {testConn.serverVersion || '本地 SQLite'} · {testConn.tableCount} 张表
                    {testConn.latencyMs !== undefined ? ` · ${testConn.latencyMs}ms` : ''}
                  </span>
                )}
              </div>
              <p className="st-muted-xs">
                {loadingState
                  ? '正在检测测试数据库状态…'
                  : dbState?.testDb.exists
                    ? `已就绪 · ${dbState.testDb.tableCount} 张表 · ${formatBytes(dbState.testDb.sizeBytes)} · 文件位于 .daxe/studio-test.db`
                    : '尚未生成。点击右侧按钮将根据「数据表管理」配置自动建表并填充示例测试数据。'}
              </p>
              <p className="st-muted-xs" data-testid="studio-db-preview-linkage">
                预览数据源：当前使用本地测试数据库（与生产数据隔离）
              </p>
              {testConn.status === 'error' && testConn.message && (
                <p className="st-db__conn-err">{testConn.message}</p>
              )}
            </div>
            <div className="st-db__card-actions">
              {dbState?.testDb.exists && (
                <>
                  <button
                    type="button"
                    className={`st-btn st-btn--xs${testConn.status === 'connected' ? '' : ' st-btn--primary'}`}
                    data-testid="studio-db-connect-btn"
                    disabled={busyAction !== '' || testConn.status === 'connecting'}
                    onClick={() => void connectDatabase('test', { persist: true })}
                  >
                    {testConn.status === 'connecting'
                      ? '连接中…'
                      : testConn.status === 'connected'
                        ? '重新连接'
                        : '连接'}
                  </button>
                  <button
                    type="button"
                    className={`st-btn st-btn--xs${testConn.status === 'connected' ? ' st-btn--primary' : ''}`}
                    data-testid="studio-db-backup-btn"
                    disabled={busyAction !== ''}
                    onClick={() => void handleCreateBackup('test')}
                  >
                    {busyAction === 'backup' ? '备份中…' : '备份数据库'}
                  </button>
                </>
              )}
              <button
                type="button"
                className={`st-btn st-btn--xs${dbState?.testDb.exists ? '' : ' st-btn--primary'}`}
                data-testid="studio-db-init-test"
                disabled={busyAction !== ''}
                onClick={() => void handleInitTestDb(false)}
              >
                {busyAction === 'init-test'
                  ? '生成中…'
                  : dbState?.testDb.exists
                    ? '同步表结构'
                    : '生成测试数据库'}
              </button>
              {dbState?.testDb.exists && (
                <button
                  type="button"
                  className="st-btn st-btn--ghost st-btn--xs"
                  data-testid="studio-db-reset-test"
                  disabled={busyAction !== ''}
                  onClick={() => setConfirmResetTest(true)}
                >
                  重置测试数据
                </button>
              )}
            </div>
          </div>
        );
      })()}

      {/* ── B. 生产数据库连接配置卡 ── */}
      {target === 'production' && (() => {
        const prodConn = connByTarget.production;
        const connLabel =
          prodConn.status === 'connected'
            ? '已连接'
            : prodConn.status === 'connecting'
              ? '连接中…'
              : prodConn.status === 'error'
                ? '连接失败'
                : '未连接';
        return (
          <div className="st-db__card st-db__card--prod" data-testid="studio-db-prod-card">
            <div className="st-db__card-head">
              <div className="st-db__card-main">
                <div className="st-db__card-title-row">
                  <strong>{dbState?.production.label || '生产数据库连接'}</strong>
                  <span
                    className={`st-db__conn-pill is-${prodConn.status}`}
                    data-testid="studio-db-conn-status"
                  >
                    {connLabel}
                  </span>
                  {prodConn.status === 'connected' && prodConn.tableCount !== undefined && (
                    <span className="st-db__conn-meta">
                      {prodConn.serverVersion || engineBadgeText} · {prodConn.tableCount} 张表
                      {prodConn.latencyMs !== undefined ? ` · ${prodConn.latencyMs}ms` : ''}
                    </span>
                  )}
                </div>
                <p className="st-muted-xs">
                  {dbState?.production.configured
                    ? dbState.production.engine === 'ssh_sqlite'
                      ? `SSH SQLite：${dbState.production.sshUsername}@${dbState.production.sshHost}:${dbState.production.sshPort} → ${dbState.production.sqlitePath}`
                      : dbState.production.engine === 'sqlite'
                        ? `SQLite 文件：${dbState.production.sqlitePath}`
                        : dbState.production.hasConnectionUrl
                          ? `连接串：${dbState.production.maskedConnectionUrl}`
                          : `PostgreSQL：${dbState.production.host}:${dbState.production.port}/${dbState.production.database}（${dbState.production.schema}）`
                    : '尚未配置连接。支持远程 SSH SQLite、PostgreSQL 或本地 SQLite 文件。'}
                </p>
                {dbState?.production.configured && (
                  <p className="st-muted-xs" data-testid="studio-db-preview-linkage">
                    {dbState.previewDataSource?.target === 'production' && dbState.previewDataSource.apiTarget
                      ? `预览数据源：已联动生产接口（${dbState.previewDataSource.apiTarget}）`
                      : dbState.previewDataSource?.target === 'production' &&
                          dbState.previewDataSource.effectiveMode === 'production_direct_db'
                        ? dbState.production.engine === 'ssh_sqlite'
                          ? '提示：请填写「预览接口地址」或配置部署公网地址，以便预览页拉取线上数据。'
                          : '预览数据源：已联动生产直连库'
                        : '预览数据源：尚未生效，请点击「连接」或保存配置切换到生产环境。'}
                  </p>
                )}
                {prodConn.status === 'error' && prodConn.message && (
                  <p className="st-db__conn-err">{prodConn.message}</p>
                )}
              </div>
              <div className="st-db__card-actions">
                {dbState?.production.configured && (
                  <>
                    <button
                      type="button"
                      className={`st-btn st-btn--xs${prodConn.status === 'connected' ? '' : ' st-btn--primary'}`}
                      data-testid="studio-db-connect-btn"
                      disabled={busyAction !== '' || prodConn.status === 'connecting'}
                      onClick={() => void connectDatabase('production', { persist: true })}
                    >
                      {prodConn.status === 'connecting'
                        ? '连接中…'
                        : prodConn.status === 'connected'
                          ? '重新连接'
                          : '连接'}
                    </button>
                    <button
                      type="button"
                      className={`st-btn st-btn--xs${prodConn.status === 'connected' ? ' st-btn--primary' : ''}`}
                      data-testid="studio-db-backup-btn"
                      disabled={busyAction !== ''}
                      onClick={() => void handleCreateBackup('production')}
                    >
                      {busyAction === 'backup' ? '备份中…' : '备份数据库'}
                    </button>
                    <button
                      type="button"
                      className="st-btn st-btn--xs"
                      onClick={() => setShowProdForm((v) => !v)}
                    >
                      {showProdForm ? '收起配置' : '连接设置'}
                    </button>
                  </>
                )}
              </div>
            </div>

          {showProdForm && (
            <div className="st-db__form">
              <div className="st-db__form-grid">
                <label className="st-da__field-group">
                  <span>数据库类型</span>
                  <select
                    className="st-input st-input--xs"
                    value={prodEngine}
                    onChange={(e) => setProdEngine(e.target.value as StudioProductionDbEngine)}
                  >
                    <option value="ssh_sqlite">远程 SQLite（SSH 通道 · admin.daxe.online）</option>
                    <option value="postgres">PostgreSQL（线上直连）</option>
                    <option value="sqlite">SQLite（本地/挂载数据库文件）</option>
                  </select>
                </label>

                <label className="st-da__field-group">
                  <span>连接名称</span>
                  <input
                    type="text"
                    className="st-input st-input--xs"
                    value={prodLabel}
                    placeholder="如：admin.daxe.online 生产库"
                    onChange={(e) => setProdLabel(e.target.value)}
                  />
                </label>

                {prodEngine === 'ssh_sqlite' ? (
                  <>
                    <label className="st-da__field-group">
                      <span>SSH 主机</span>
                      <input
                        type="text"
                        className="st-input st-input--xs mono"
                        value={prodSshHost}
                        placeholder="43.142.98.233"
                        onChange={(e) => setProdSshHost(e.target.value)}
                      />
                    </label>
                    <label className="st-da__field-group">
                      <span>SSH 端口</span>
                      <input
                        type="number"
                        className="st-input st-input--xs mono"
                        value={prodSshPort}
                        placeholder="22"
                        onChange={(e) => setProdSshPort(e.target.value)}
                      />
                    </label>
                    <label className="st-da__field-group">
                      <span>SSH 用户名</span>
                      <input
                        type="text"
                        className="st-input st-input--xs mono"
                        value={prodSshUser}
                        placeholder="root"
                        onChange={(e) => setProdSshUser(e.target.value)}
                      />
                    </label>
                    <label className="st-da__field-group">
                      <span>SSH 私钥路径</span>
                      <input
                        type="text"
                        className="st-input st-input--xs mono"
                        value={prodSshKeyPath}
                        placeholder="D:/dshWorkSpace/.ssh/daxe_deploy"
                        onChange={(e) => setProdSshKeyPath(e.target.value)}
                      />
                    </label>
                    <label className="st-da__field-group st-da__field-group--wide">
                      <span>远端 SQLite 文件路径</span>
                      <input
                        type="text"
                        className="st-input st-input--xs mono"
                        value={prodSqlitePath}
                        placeholder="/opt/daxe/data/daex.db"
                        onChange={(e) => setProdSqlitePath(e.target.value)}
                      />
                    </label>
                  </>
                ) : prodEngine === 'postgres' ? (
                  <>
                    <label className="st-da__field-group st-da__field-group--wide">
                      <span>
                        连接字符串 URL（选填，优先于下方主机/密码字段）
                        {dbState?.production.hasConnectionUrl && !prodClearUrl && (
                          <button
                            type="button"
                            className="st-db__inline-link"
                            onClick={() => setProdClearUrl(true)}
                          >
                            清除已存 URL
                          </button>
                        )}
                      </span>
                      <input
                        type="password"
                        className="st-input st-input--xs mono"
                        value={prodUrl}
                        placeholder={
                          dbState?.production.hasConnectionUrl && !prodClearUrl
                            ? '已保存（留空保留原连接串，输入可覆盖）'
                            : 'postgresql://user:password@host:5432/dbname'
                        }
                        onChange={(e) => {
                          setProdUrl(e.target.value);
                          if (prodClearUrl) setProdClearUrl(false);
                        }}
                      />
                    </label>
                    <label className="st-da__field-group">
                      <span>主机地址</span>
                      <input
                        type="text"
                        className="st-input st-input--xs mono"
                        value={prodHost}
                        placeholder="db.example.com"
                        onChange={(e) => setProdHost(e.target.value)}
                      />
                    </label>
                    <label className="st-da__field-group">
                      <span>端口</span>
                      <input
                        type="number"
                        className="st-input st-input--xs mono"
                        value={prodPort}
                        placeholder="5432"
                        onChange={(e) => setProdPort(e.target.value)}
                      />
                    </label>
                    <label className="st-da__field-group">
                      <span>数据库名</span>
                      <input
                        type="text"
                        className="st-input st-input--xs mono"
                        value={prodDatabase}
                        placeholder="postgres"
                        onChange={(e) => setProdDatabase(e.target.value)}
                      />
                    </label>
                    <label className="st-da__field-group">
                      <span>用户名</span>
                      <input
                        type="text"
                        className="st-input st-input--xs mono"
                        value={prodUsername}
                        placeholder="postgres"
                        onChange={(e) => setProdUsername(e.target.value)}
                      />
                    </label>
                    <label className="st-da__field-group">
                      <span>
                        密码
                        {dbState?.production.hasPassword && !prodClearPassword && (
                          <button
                            type="button"
                            className="st-db__inline-link"
                            onClick={() => setProdClearPassword(true)}
                          >
                            清除
                          </button>
                        )}
                      </span>
                      <input
                        type="password"
                        className="st-input st-input--xs"
                        value={prodPassword}
                        placeholder={
                          dbState?.production.hasPassword && !prodClearPassword
                            ? '已保存（留空不变）'
                            : '输入数据库密码'
                        }
                        onChange={(e) => {
                          setProdPassword(e.target.value);
                          if (prodClearPassword) setProdClearPassword(false);
                        }}
                      />
                    </label>
                    <label className="st-da__field-group">
                      <span>Schema</span>
                      <input
                        type="text"
                        className="st-input st-input--xs mono"
                        value={prodSchema}
                        placeholder="public"
                        onChange={(e) => setProdSchema(e.target.value)}
                      />
                    </label>
                  </>
                ) : (
                  <label className="st-da__field-group st-da__field-group--wide">
                    <span>SQLite 数据库文件路径（绝对路径或相对于项目根目录）</span>
                    <input
                      type="text"
                      className="st-input st-input--xs mono"
                      value={prodSqlitePath}
                      placeholder="如：./data/production.db 或 D:\data\app.db"
                      onChange={(e) => setProdSqlitePath(e.target.value)}
                    />
                  </label>
                )}

                <label className="st-da__field-group st-da__field-group--wide">
                  <span>预览接口地址（选填，留空自动复用部署公网地址）</span>
                  <input
                    type="text"
                    className="st-input st-input--xs mono"
                    data-testid="studio-db-prod-api-url"
                    value={prodApiUrl}
                    placeholder="https://admin.daxe.online"
                    onChange={(e) => setProdApiUrl(e.target.value)}
                  />
                </label>
              </div>

              <div className="st-db__form-flags">
                {prodEngine === 'postgres' && (
                  <label className="st-da__check">
                    <input
                      type="checkbox"
                      checked={prodSsl}
                      onChange={(e) => setProdSsl(e.target.checked)}
                    />
                    <span>启用 SSL 加密连接</span>
                  </label>
                )}
                <label className="st-da__check">
                  <input
                    type="checkbox"
                    checked={prodReadOnly}
                    onChange={(e) => setProdReadOnly(e.target.checked)}
                  />
                  <span>只读保护模式（禁止增删改，防止误操作生产数据）</span>
                </label>
              </div>

              {testConnResult && (
                <div className={`st-db__inline-msg ${testConnResult.ok ? 'is-ok' : 'is-error'}`}>
                  {testConnResult.message}
                </div>
              )}

              <div className="st-db__form-actions">
                <button
                  type="button"
                  className="st-btn st-btn--ghost st-btn--xs"
                  onClick={() => void handleReuseDeploySsh()}
                >
                  复用部署 SSH 配置
                </button>
                <button
                  type="button"
                  className="st-btn st-btn--xs"
                  data-testid="studio-db-test-conn"
                  disabled={busyAction !== ''}
                  onClick={() => void handleTestProductionConnection()}
                >
                  {busyAction === 'test-conn' ? '测试中…' : '测试连接'}
                </button>
                <button
                  type="button"
                  className="st-btn st-btn--primary st-btn--xs"
                  data-testid="studio-db-save-prod"
                  disabled={busyAction !== ''}
                  onClick={() => void handleSaveProductionConfig()}
                >
                  {busyAction === 'save-prod' ? '保存中…' : '保存并连接'}
                </button>
              </div>
            </div>
          )}
        </div>
        );
      })()}

      {/* ── B2. 数据库备份记录（可折叠） ── */}
      {(backups.length > 0 || showBackups) && (
        <div className="st-db__card st-db__backups-card" data-testid="studio-db-backups">
          <div className="st-db__card-head">
            <div className="st-db__card-main">
              <strong>数据库备份记录（{backups.length}）</strong>
              <span className="st-muted-xs">快照保存在本机 .daxe/backups/ 目录（已自动忽略 Git 提交）</span>
            </div>
            <div className="st-db__card-actions">
              <button
                type="button"
                className="st-btn st-btn--ghost st-btn--xs"
                disabled={loadingBackups}
                onClick={() => void loadBackups()}
              >
                {loadingBackups ? '刷新中…' : '刷新'}
              </button>
              <button
                type="button"
                className="st-btn st-btn--ghost st-btn--xs"
                onClick={() => setShowBackups((v) => !v)}
              >
                {showBackups ? '收起' : '展开'}
              </button>
            </div>
          </div>
          {showBackups && (
            <div className="st-db__backup-list">
              {backups.length === 0 ? (
                <div className="st-muted-xs">暂无备份记录，点击上方「备份数据库」即可生成快照。</div>
              ) : (
                backups.map((item) => (
                  <div key={item.id} className="st-db__backup-row" data-testid={`studio-db-backup-${item.id}`}>
                    <div className="st-db__backup-meta">
                      <span className={`st-db__env-badge ${item.target === 'production' ? 'is-prod' : 'is-test'}`}>
                        {item.target === 'production' ? '生产库' : '测试库'}
                      </span>
                      <code className="st-db__backup-name mono" title={item.filePath}>
                        {item.fileName}
                      </code>
                      <span className="st-muted-xs">
                        {new Date(item.createdAt).toLocaleString()} · {formatBytes(item.sizeBytes)}
                        {item.tableCount !== null ? ` · ${item.tableCount} 张表` : ''}
                        {item.note ? ` · ${item.note}` : ''}
                      </span>
                    </div>
                    <div className="st-db__card-actions">
                      <button
                        type="button"
                        className="st-btn st-btn--xs"
                        disabled={busyAction !== ''}
                        onClick={() => void handleDownloadBackup(item)}
                      >
                        {busyAction === `dl:${item.id}` ? '下载中…' : '下载'}
                      </button>
                      {deletingBackupId === item.id ? (
                        <>
                          <button
                            type="button"
                            className="st-btn st-btn--xs st-db__btn-danger-solid"
                            disabled={busyAction !== ''}
                            onClick={() => void handleDeleteBackup(item)}
                          >
                            {busyAction === `del:${item.id}` ? '删除中…' : '确认删除'}
                          </button>
                          <button
                            type="button"
                            className="st-btn st-btn--ghost st-btn--xs"
                            disabled={busyAction !== ''}
                            onClick={() => setDeletingBackupId(null)}
                          >
                            取消
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="st-btn st-btn--ghost st-btn--xs st-db__btn-danger"
                          disabled={busyAction !== ''}
                          onClick={() => setDeletingBackupId(item.id)}
                        >
                          删除
                        </button>
                      )}
                    </div>
                  </div>
                ))
              )}
            </div>
          )}
        </div>
      )}

      {/* ── C. 数据表浏览与增删改查 ── */}
      {(target === 'test' ? dbState?.testDb.exists : dbState?.production.configured) && (
        <div className="st-db__explorer">
          <div className="st-db__toolbar">
            <input
              type="search"
              className="st-input st-input--xs st-db__table-filter"
              placeholder={`筛选表名 (${tables.length})…`}
              value={tableFilter}
              onChange={(e) => setTableFilter(e.target.value)}
            />
            <label className="st-da__table-picker">
              <span>数据表</span>
              <select
                className="st-input st-input--xs"
                data-testid="studio-db-table-select"
                value={selectedTable}
                disabled={loadingTables || filteredTables.length === 0}
                onChange={(e) => {
                  setSelectedTable(e.target.value);
                  setRowsPage(null);
                  setPage(1);
                }}
              >
                {filteredTables.length === 0 ? (
                  <option value="">{loadingTables ? '加载中…' : '无匹配数据表'}</option>
                ) : (
                  filteredTables.map((tbl) => {
                    const label = schemaByTableName.get(tbl.name)?.label;
                    return (
                      <option key={tbl.name} value={tbl.name}>
                        {label ? `${label}（${tbl.name} · ${tbl.rowCount} 行）` : `${tbl.name}（${tbl.rowCount} 行）`}
                      </option>
                    );
                  })
                )}
              </select>
            </label>

            <form
              className="st-db__search-form"
              onSubmit={(e) => {
                e.preventDefault();
                requestLoadRows(selectedTable, 1, pageSize, searchInput);
              }}
            >
              <input
                type="search"
                className="st-input st-input--xs"
                placeholder="搜索行关键词…"
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
              />
              <button type="submit" className="st-btn st-btn--xs" disabled={!selectedTable}>
                查询
              </button>
            </form>

            <div className="st-db__toolbar-actions">
              <button
                type="button"
                className="st-btn st-btn--xs"
                disabled={loadingTables}
                onClick={() => void loadTables(target)}
              >
                刷新表
              </button>
              <button
                type="button"
                className="st-btn st-btn--xs"
                data-testid="studio-db-toggle-sql"
                onClick={() => setShowSql((v) => !v)}
              >
                {showSql ? '收起 SQL' : 'SQL 查询'}
              </button>
              <button
                type="button"
                className="st-btn st-btn--primary st-btn--xs"
                data-testid="studio-db-add-row"
                disabled={!selectedTable || isReadOnly}
                title={isReadOnly ? '只读保护模式已开启' : '向当前表新增一条记录（需二次验证）'}
                onClick={openCreateEditor}
              >
                + 新增记录
              </button>
            </div>
          </div>

          {/* 折叠 SQL 查询控制台 */}
          {showSql && (
            <div className="st-db__sql-box" data-testid="studio-db-sql-box">
              <textarea
                className="st-input st-db__sql-input mono"
                rows={4}
                placeholder={
                  selectedTable
                    ? `SELECT * FROM ${selectedTable} LIMIT 20;`
                    : '输入 SQL 查询语句…'
                }
                value={sqlText}
                onChange={(e) => setSqlText(e.target.value)}
              />
              <div className="st-db__sql-bar">
                {target === 'production' && !isReadOnly ? (
                  <label className="st-da__check">
                    <input
                      type="checkbox"
                      checked={sqlConfirmWrite}
                      onChange={(e) => setSqlConfirmWrite(e.target.checked)}
                    />
                    <span className="st-db__warn-text">确认对生产数据库执行写入/变更 SQL</span>
                  </label>
                ) : (
                  <span className="st-muted-xs">
                    {isReadOnly ? '只读模式：仅允许执行 SELECT 查询' : '执行 SQL 前需要输入二次验证码'}
                  </span>
                )}
                <button
                  type="button"
                  className="st-btn st-btn--primary st-btn--xs"
                  data-testid="studio-db-run-sql"
                  disabled={!sqlText.trim() || busyAction === 'prepare-confirm'}
                  onClick={handleRunSql}
                >
                  执行 SQL（二次验证）
                </button>
              </div>
              {sqlError && <div className="st-db__inline-msg is-error">{sqlError}</div>}
              {sqlResult && (
                <div className="st-db__sql-result">
                  <div className="st-muted-xs">
                    {sqlResult.isWrite
                      ? `执行成功 · 影响 ${sqlResult.changes ?? 0} 行 · 耗时 ${sqlResult.durationMs}ms`
                      : `返回 ${sqlResult.rowCount} 行 · 耗时 ${sqlResult.durationMs}ms`}
                  </div>
                  {sqlResult.columns.length > 0 && (
                    <div className="st-db__table-wrap">
                      <table className="st-db__table">
                        <thead>
                          <tr>
                            {sqlResult.columns.map((col) => (
                              <th key={col}>{col}</th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {sqlResult.rows.map((row, idx) => (
                            <tr key={idx}>
                              {sqlResult.columns.map((col) => {
                                const text = formatCellValue(row[col]);
                                return (
                                  <td key={col} className={row[col] === null ? 'is-null' : ''} title={text}>
                                    {text}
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
            </div>
          )}

          {/* 数据网格（默认不自动读取行数据，需点击二次验证查询） */}
          <div className="st-db__table-wrap" data-testid="studio-db-table-wrap">
            {loadingRows ? (
              <div className="st-db__empty">正在读取表数据…</div>
            ) : !rowsPage || rowsPage.table !== selectedTable ? (
              <div className="st-db__query-gate">
                <span>
                  {selectedTable
                    ? `已选择数据表「${selectedTable}」。为保障数据安全，查看数据需要完成二次验证。`
                    : '请先选择一张数据表。'}
                </span>
                {selectedTable && (
                  <button
                    type="button"
                    className="st-btn st-btn--primary st-btn--xs"
                    data-testid="studio-db-query-gate-btn"
                    onClick={() => requestLoadRows(selectedTable, 1, pageSize, searchInput)}
                  >
                    查询数据（二次验证）
                  </button>
                )}
              </div>
            ) : (
              <table className="st-db__table">
                <thead>
                  <tr>
                    {rowsPage.columns.map((col) => {
                      const label = matchedSchemaTable?.fields.find((f) => f.name === col.name)?.label;
                      return (
                        <th key={col.name} title={`${col.name} (${col.type})`}>
                          <div className="st-db__th">
                            <span>{col.name}</span>
                            {col.primaryKey && <span className="st-db__pk">PK</span>}
                          </div>
                          {label && <div className="st-db__th-sub">{label}</div>}
                        </th>
                      );
                    })}
                    <th className="st-db__actions-col">操作</th>
                  </tr>
                </thead>
                <tbody>
                  {rowsPage.rows.length === 0 ? (
                    <tr>
                      <td colSpan={rowsPage.columns.length + 1} className="st-db__empty-cell">
                        暂无数据记录
                      </td>
                    </tr>
                  ) : (
                    rowsPage.rows.map((row, idx) => {
                      const rowMatch = buildMatchFromRow(row, rowsPage.primaryKeys, rowsPage.syntheticKey);
                      const rowKey = JSON.stringify(rowMatch) + ':' + idx;
                      return (
                        <tr key={rowKey}>
                          {rowsPage.columns.map((col) => {
                            const val = row[col.name];
                            const text = formatCellValue(val);
                            return (
                              <td
                                key={col.name}
                                className={val === null || val === undefined ? 'is-null' : ''}
                                title={text}
                              >
                                {text}
                              </td>
                            );
                          })}
                          <td className="st-db__actions-col">
                            <button
                              type="button"
                              className="st-btn st-btn--ghost st-btn--xs"
                              disabled={isReadOnly}
                              onClick={() => openEditEditor(row)}
                            >
                              编辑
                            </button>
                            <button
                              type="button"
                              className="st-btn st-btn--ghost st-btn--xs st-db__btn-danger"
                              disabled={isReadOnly}
                              onClick={() =>
                                setDeletingRow({
                                  match: rowMatch,
                                  preview: Object.entries(rowMatch)
                                    .map(([k, v]) => `${k}=${formatCellValue(v)}`)
                                    .join(', '),
                                })
                              }
                            >
                              删除
                            </button>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            )}
          </div>

          {/* 分页条 */}
          {rowsPage && rowsPage.table === selectedTable && (
            <div className="st-db__pagination">
              <span className="st-muted-xs">
                共 {rowsPage.total} 条 · 第 {rowsPage.page} / {totalPages} 页
              </span>
              <div className="st-db__page-controls">
                <select
                  className="st-input st-input--xs"
                  aria-label="每页条数"
                  value={pageSize}
                  onChange={(e) => {
                    const nextSize = Number(e.target.value);
                    requestLoadRows(selectedTable, 1, nextSize, searchApplied);
                  }}
                >
                  <option value={25}>25 条/页</option>
                  <option value={50}>50 条/页</option>
                  <option value={100}>100 条/页</option>
                </select>
                <button
                  type="button"
                  className="st-btn st-btn--xs"
                  disabled={page <= 1 || loadingRows}
                  onClick={() => requestLoadRows(selectedTable, Math.max(1, page - 1), pageSize, searchApplied)}
                >
                  上一页
                </button>
                <button
                  type="button"
                  className="st-btn st-btn--xs"
                  disabled={page >= totalPages || loadingRows}
                  onClick={() => requestLoadRows(selectedTable, Math.min(totalPages, page + 1), pageSize, searchApplied)}
                >
                  下一页
                </button>
                <button
                  type="button"
                  className="st-btn st-btn--ghost st-btn--xs"
                  disabled={loadingRows}
                  onClick={() => requestLoadRows(selectedTable, page, pageSize, searchApplied)}
                >
                  重新查询
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* ── 密码设置/修改/移除弹窗 ── */}
      {showPasswordModal && (
        <div className="st-db__modal-backdrop" role="dialog" aria-modal="true" aria-label="数据库访问密码管理">
          <div className="st-db__modal st-db__modal--sm">
            <div className="st-db__modal-head">
              <strong>{dbState?.accessGuard?.enabled ? '管理数据库访问密码' : '设置数据库访问密码'}</strong>
              <button
                type="button"
                className="st-btn st-btn--ghost st-btn--xs"
                onClick={() => setShowPasswordModal(false)}
              >
                关闭
              </button>
            </div>
            <div className="st-db__modal-body">
              {dbState?.accessGuard?.enabled && (
                <div className="st-seg" role="group" aria-label="密码操作">
                  <button
                    type="button"
                    className={pwMode === 'set' ? 'is-active' : ''}
                    onClick={() => {
                      setPwMode('set');
                      setPwError('');
                    }}
                  >
                    修改密码
                  </button>
                  <button
                    type="button"
                    className={pwMode === 'remove' ? 'is-active' : ''}
                    onClick={() => {
                      setPwMode('remove');
                      setPwError('');
                    }}
                  >
                    关闭密码保护
                  </button>
                </div>
              )}
              {dbState?.accessGuard?.enabled && (
                <label className="st-da__field-group">
                  <span>当前密码</span>
                  <input
                    type="password"
                    className="st-input st-input--xs"
                    value={pwCurrent}
                    onChange={(e) => setPwCurrent(e.target.value)}
                  />
                </label>
              )}
              {pwMode === 'set' && (
                <>
                  <label className="st-da__field-group">
                    <span>新访问密码（至少 4 位）</span>
                    <input
                      type="password"
                      className="st-input st-input--xs"
                      value={pwNew}
                      onChange={(e) => setPwNew(e.target.value)}
                    />
                  </label>
                  <label className="st-da__field-group">
                    <span>确认新密码</span>
                    <input
                      type="password"
                      className="st-input st-input--xs"
                      value={pwConfirm}
                      onChange={(e) => setPwConfirm(e.target.value)}
                    />
                  </label>
                </>
              )}
              {pwError && <div className="st-db__inline-msg is-error">{pwError}</div>}
            </div>
            <div className="st-db__modal-foot">
              <button type="button" className="st-btn st-btn--xs" onClick={() => setShowPasswordModal(false)}>
                取消
              </button>
              <button
                type="button"
                className="st-btn st-btn--primary st-btn--xs"
                data-testid="studio-db-save-password"
                disabled={busyAction === 'save-pw'}
                onClick={() => void handleSaveAccessPassword()}
              >
                {busyAction === 'save-pw' ? '保存中…' : pwMode === 'set' ? '保存密码' : '确认关闭保护'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── 二次验证弹窗（所有增删改查/SQL 必经） ── */}
      {confirmDialog && (
        <div className="st-db__modal-backdrop" role="dialog" aria-modal="true" aria-label="二次验证确认">
          <div className="st-db__modal st-db__modal--sm" data-testid="studio-db-2fa-modal">
            <div className="st-db__modal-head">
              <strong>二次验证 · {ACTION_LABELS[confirmDialog.challenge.action]}</strong>
              <span className={`st-db__env-badge ${confirmDialog.challenge.target === 'production' ? 'is-prod' : 'is-test'}`}>
                {confirmDialog.challenge.target === 'production' ? '生产库' : '测试库'}
              </span>
            </div>
            <div className="st-db__modal-body">
              {confirmDialog.challenge.target === 'production' && (
                <div className="st-db__inline-msg is-error">
                  你正在操作生产数据库，请仔细核对下方操作摘要后输入验证码确认。
                </div>
              )}
              <div className="st-db__confirm-summary">
                <div><strong>操作类型：</strong>{ACTION_LABELS[confirmDialog.challenge.action]}</div>
                {confirmDialog.challenge.table && (
                  <div><strong>目标表：</strong><code>{confirmDialog.challenge.table}</code></div>
                )}
                {confirmDialog.challenge.summary && (
                  <div><strong>摘要：</strong>{confirmDialog.challenge.summary}</div>
                )}
              </div>
              <div className="st-db__confirm-code">
                <span className="st-muted-xs">本次单次验证码</span>
                <span className="st-db__confirm-code-val" data-testid="studio-db-2fa-code">
                  {confirmDialog.challenge.code}
                </span>
              </div>
              <input
                type="text"
                inputMode="numeric"
                maxLength={6}
                className="st-input st-input--xs mono"
                data-testid="studio-db-2fa-input"
                placeholder="请输入上方 4 位数字验证码…"
                value={confirmDialog.codeInput}
                onChange={(e) =>
                  setConfirmDialog((prev) =>
                    prev ? { ...prev, codeInput: e.target.value, error: '' } : null,
                  )
                }
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !confirmDialog.submitting) {
                    e.preventDefault();
                    void handleSubmitConfirmDialog();
                  }
                }}
                autoFocus
              />
              {confirmDialog.error && <div className="st-db__inline-msg is-error">{confirmDialog.error}</div>}
            </div>
            <div className="st-db__modal-foot">
              <button
                type="button"
                className="st-btn st-btn--xs"
                disabled={confirmDialog.submitting}
                onClick={() => setConfirmDialog(null)}
              >
                取消
              </button>
              <button
                type="button"
                className={`st-btn st-btn--xs ${confirmDialog.challenge.action === 'delete' || confirmDialog.challenge.target === 'production' ? 'st-db__btn-danger-solid' : 'st-btn--primary'}`}
                data-testid="studio-db-2fa-submit"
                disabled={confirmDialog.submitting || confirmDialog.codeInput.trim().length < 4}
                onClick={() => void handleSubmitConfirmDialog()}
              >
                {confirmDialog.submitting ? '执行中…' : '确认执行'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── 新增 / 编辑记录弹窗 ── */}
      {editor && (
        <div className="st-db__modal-backdrop" role="dialog" aria-modal="true" aria-label={editor.mode === 'create' ? '新增记录' : '编辑记录'}>
          <div className="st-db__modal">
            <div className="st-db__modal-head">
              <strong>
                {editor.mode === 'create' ? '新增记录' : '编辑记录'} · {selectedTable}
              </strong>
              <button
                type="button"
                className="st-btn st-btn--ghost st-btn--xs"
                onClick={() => setEditor(null)}
              >
                关闭
              </button>
            </div>
            {target === 'production' && (
              <div className="st-db__inline-msg is-error">
                注意：正在修改生产数据库，提交后将进入二次验证确认。
              </div>
            )}
            <div className="st-db__modal-body">
              {currentEditorColumns.map((col) => {
                const fieldDef = matchedSchemaTable?.fields.find((f) => f.name === col.name);
                const isNull = Boolean(editor.nulls[col.name]);
                const val = editor.values[col.name] ?? '';
                const updateVal = (nextVal: string) =>
                  setEditor((prev) =>
                    prev
                      ? {
                          ...prev,
                          values: { ...prev.values, [col.name]: nextVal },
                          nulls: { ...prev.nulls, [col.name]: false },
                        }
                      : null,
                  );

                return (
                  <div key={col.name} className="st-db__modal-field">
                    <div className="st-db__modal-field-head">
                      <label>
                        <strong>{col.name}</strong>
                        {fieldDef?.label && <span className="st-muted-xs"> · {fieldDef.label}</span>}
                        {col.primaryKey && <span className="st-db__pk">PK</span>}
                        <span className="st-muted-xs mono"> ({col.type})</span>
                      </label>
                      {col.nullable && (
                        <label className="st-da__check">
                          <input
                            type="checkbox"
                            checked={isNull}
                            onChange={(e) =>
                              setEditor((prev) =>
                                prev
                                  ? { ...prev, nulls: { ...prev.nulls, [col.name]: e.target.checked } }
                                  : null,
                              )
                            }
                          />
                          <span>NULL</span>
                        </label>
                      )}
                    </div>
                    {fieldDef?.type === 'enum' && fieldDef.options?.length ? (
                      <select
                        className="st-input st-input--xs"
                        disabled={isNull}
                        value={val}
                        onChange={(e) => updateVal(e.target.value)}
                      >
                        <option value="">请选择…</option>
                        {fieldDef.options.map((opt) => (
                          <option key={opt} value={opt}>
                            {opt}
                          </option>
                        ))}
                      </select>
                    ) : fieldDef?.type === 'boolean' || isBooleanSqlType(col.type) ? (
                      <select
                        className="st-input st-input--xs"
                        disabled={isNull}
                        value={val === 'true' ? '1' : val === 'false' ? '0' : val}
                        onChange={(e) => updateVal(e.target.value)}
                      >
                        <option value="">请选择…</option>
                        <option value="1">是 (true / 1)</option>
                        <option value="0">否 (false / 0)</option>
                      </select>
                    ) : fieldDef?.type === 'longtext' ? (
                      <textarea
                        className="st-input"
                        rows={3}
                        disabled={isNull}
                        value={val}
                        onChange={(e) => updateVal(e.target.value)}
                      />
                    ) : (
                      <input
                        type={fieldDef?.type === 'number' || isNumericSqlType(col.type) ? 'number' : 'text'}
                        step="any"
                        className="st-input st-input--xs"
                        disabled={isNull || (editor.mode === 'edit' && col.primaryKey)}
                        placeholder={editor.mode === 'create' && col.primaryKey ? '留空将自动生成' : ''}
                        value={val}
                        onChange={(e) => updateVal(e.target.value)}
                      />
                    )}
                  </div>
                );
              })}
            </div>
            <div className="st-db__modal-foot">
              <button type="button" className="st-btn st-btn--xs" onClick={() => setEditor(null)}>
                取消
              </button>
              <button
                type="button"
                className="st-btn st-btn--primary st-btn--xs"
                data-testid="studio-db-save-row"
                onClick={handleSubmitEditor}
              >
                {editor.mode === 'create' ? '下一步：二次验证' : '下一步：二次验证'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── 删除确认弹窗（第一步确认后进入第二步验证码） ── */}
      {deletingRow && (
        <div className="st-db__modal-backdrop" role="dialog" aria-modal="true" aria-label="确认删除记录">
          <div className="st-db__modal st-db__modal--sm">
            <div className="st-db__modal-head">
              <strong>确认删除记录</strong>
            </div>
            <div className="st-db__modal-body">
              <p className={target === 'production' ? 'st-db__warn-text' : ''}>
                {target === 'production'
                  ? '即将从生产数据库永久删除该记录，下一步需输入二次验证码确认！'
                  : '即将从测试数据库删除以下记录：'}
              </p>
              <code className="st-db__code-chip">{deletingRow.preview}</code>
            </div>
            <div className="st-db__modal-foot">
              <button type="button" className="st-btn st-btn--xs" onClick={() => setDeletingRow(null)}>
                取消
              </button>
              <button
                type="button"
                className="st-btn st-btn--xs st-db__btn-danger-solid"
                data-testid="studio-db-confirm-delete"
                onClick={handleConfirmDelete}
              >
                下一步：二次验证
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── 重置测试数据库确认弹窗 ── */}
      {confirmResetTest && (
        <div className="st-db__modal-backdrop" role="dialog" aria-modal="true" aria-label="重置测试数据库">
          <div className="st-db__modal st-db__modal--sm">
            <div className="st-db__modal-head">
              <strong>重置测试数据库</strong>
            </div>
            <div className="st-db__modal-body">
              <p>将清空临时测试数据库（`.daxe/studio-test.db`）内的全部数据，并按最新表结构重新生成示例数据。</p>
            </div>
            <div className="st-db__modal-foot">
              <button type="button" className="st-btn st-btn--xs" onClick={() => setConfirmResetTest(false)}>
                取消
              </button>
              <button
                type="button"
                className="st-btn st-btn--xs st-db__btn-danger-solid"
                disabled={busyAction === 'reset-test'}
                onClick={() => void handleInitTestDb(true)}
              >
                {busyAction === 'reset-test' ? '重置中…' : '确认重置'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
