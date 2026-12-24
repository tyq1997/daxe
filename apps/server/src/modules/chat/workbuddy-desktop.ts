import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve, win32 } from 'node:path';
import { createInterface } from 'node:readline';
import { formatToolTraceStep, workBuddyAcpSession, workBuddyCliAuth, type NativeChatMessage, type NativeChatSummary, type NativeChatTraceStep, type NativeChatTurn } from '@daex/adapters';
import type { DbHandle } from '../../db/client.ts';
import { officialWorkBuddyCli } from './workbuddy-cli-login.ts';

const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i;
type Row = { id: string; title: string; cwd: string; updated: number; status: string };
type SourcedRow = Row & { workBuddySource: NonNullable<NativeChatSummary['workBuddySource']> };
interface OfficialCli { node: string; entry: string; env: NodeJS.ProcessEnv }
interface Binding { db: DbHandle; agentId: string; cwd: string }
const activeCliTurns = new Set<string>();
const probeSessions = new Map<string, string>();
const probeInflight = new Map<string, Promise<Awaited<ReturnType<typeof workBuddyAcpSession>>>>();

async function probeWorkBuddyCatalog(cli: OfficialCli, probeCwd: string) {
  mkdirSync(probeCwd, { recursive: true });
  const key = [cli.node, cli.entry, probeCwd].join('\0');
  const inflight = probeInflight.get(key);
  if (inflight) return inflight;
  const job = (async () => {
    const open = async (sessionId?: string) => {
      const opened = await workBuddyAcpSession({
        ...cli, cwd: probeCwd, ...(sessionId ? { sessionId } : {}),
        allowUnavailableModel: true, signal: AbortSignal.timeout(25_000),
      });
      probeSessions.set(key, opened.id);
      return opened;
    };
    const cached = probeSessions.get(key);
    try {
      const opened = await open(cached);
      if (opened.settings.models.length || opened.settings.currentModel) return opened;
      if (!cached) throw new Error('WorkBuddy CLI 未返回可用模型目录');
    } catch (error) {
      if (!cached) throw error;
    }
    probeSessions.delete(key);
    const opened = await open();
    if (!opened.settings.models.length && !opened.settings.currentModel) {
      throw new Error('WorkBuddy CLI 未返回可用模型目录');
    }
    return opened;
  })().finally(() => {
    if (probeInflight.get(key) === job) probeInflight.delete(key);
  });
  probeInflight.set(key, job);
  return job;
}

function transcript(root: string, row: Row) {
  const project = row.cwd.replace(/^[A-Z]/, c => c.toLowerCase()).replace(/[:\\/]+/g, '-');
  if (!uuid.test(row.id) || !win32.isAbsolute(row.cwd)) throw new Error('WorkBuddy 会话路径无效');
  return join(root, 'projects', project, row.id + '.jsonl');
}

export class WorkBuddyDesktopChat {
  readonly mode = 'native' as const;
  readonly settingsScope = 'session' as const;
  readonly supportsNativeMemory = true;
  readonly canResetModel = true;
  readonly canOpenDesktopTask: boolean;
  readonly detail: string;
  readonly prepareNewSession?: () => Promise<{ session: NativeChatSummary; settings: Awaited<ReturnType<typeof workBuddyAcpSession>>['settings'] }>;
  readonly modelCatalog?: () => Promise<Awaited<ReturnType<typeof workBuddyAcpSession>>['settings']>;
  private readonly root: string;
  private readonly userId: string | null;
  private readonly acceptCwd: (cwd: string) => boolean;
  readonly canCreate: boolean;
  private readonly cli: OfficialCli;
  private readonly binding?: Binding;

  constructor(root: string, userId: string | null, acceptCwd: (cwd: string) => boolean, canCreate: boolean, cli: OfficialCli, binding?: Binding) {
    this.root = root;
    this.userId = userId;
    this.acceptCwd = acceptCwd;
    this.canCreate = canCreate;
    this.canOpenDesktopTask = Boolean(userId);
    this.cli = cli;
    this.binding = binding;
    this.detail = userId
      ? '桌面任务可在 Daxe 续聊。CLI 会话保存在 Daxe 的会话列表中。'
      : '使用本机 CLI 收发。桌面任务尚未绑定，请在 WorkBuddy 桌面端发一条消息后刷新。';
    if (canCreate && binding) this.prepareNewSession = () => {
      mkdirSync(binding.cwd, { recursive: true });
      return this.createCliSession(binding.cwd);
    };
    if (binding) this.modelCatalog = async () => {
      if (!this.cliAvailable) throw new Error('WorkBuddy CLI 尚未安装或登录');
      const local = this.cli.env['LOCALAPPDATA'];
      const probeCwd = local
        ? join(local, 'Daxe', 'bridges', 'workbuddy', 'probe')
        : join(tmpdir(), 'daxe-workbuddy-probe');
      return (await probeWorkBuddyCatalog(this.cli, probeCwd)).settings;
    };
  }

  get cliAvailable() { return existsSync(this.cli.entry); }

  async verifyCliLogin(signal: AbortSignal) {
    return this.cliAvailable && await workBuddyCliAuth({ ...this.cli, cwd: this.binding?.cwd && existsSync(this.binding.cwd)
      ? this.binding.cwd : tmpdir() }, undefined, signal) === 'signed-in';
  }

  private async createCliSession(cwd: string, signal?: AbortSignal, patrol = false) {
    const binding = this.binding;
    if (!binding || !this.cliAvailable || !this.acceptCwd(cwd)) throw new Error('WorkBuddy CLI 或新会话目录未授权');
    const created = await workBuddyAcpSession({ ...this.cli, cwd, signal });
    const session: NativeChatSummary = { id: created.id, title: '新 WorkBuddy 会话', cwd,
      updatedAt: new Date().toISOString(), workBuddySource: 'cli' };
    binding.db.sqlite.prepare(`INSERT INTO native_agent_chat(id,agent_id,title,cwd,updated_at,workbuddy_patrol_binding)
      VALUES(?,?,?,?,?,?)`).run(session.id, binding.agentId, session.title, cwd, session.updatedAt, patrol ? binding.cwd : null);
    return { session, settings: { ...created.settings, modelOverride: null } };
  }

  preparePatrolSession(cwd: string, signal: AbortSignal) {
    return this.createCliSession(cwd, signal, true);
  }

  private desktopRows(id?: string): Row[] {
    const path = join(this.root, 'workbuddy.db');
    if (!this.userId || !existsSync(path)) return [];
    const db = new Database(path, { readonly: true, fileMustExist: true });
    try {
      return (db.prepare(`SELECT id, coalesce(nullif(custom_title,''), title, '') AS title, cwd, status,
        max(coalesce(last_activity_at,0), coalesce(updated_at,0), coalesce(created_at,0)) AS updated
        FROM sessions WHERE user_id=? AND deleted_at IS NULL AND status != 'archived'
        AND (? IS NULL OR id=?) ORDER BY updated DESC, id`).all(this.userId, id ?? null, id ?? null) as Row[])
        .filter(row => uuid.test(row.id) && row.cwd && this.acceptCwd(row.cwd) && row.title);
    } finally { db.close(); }
  }

  desktopTaskIds(): string[] { return this.desktopRows().map((row) => row.id); }

  private rows(id?: string): SourcedRow[] {
    const desktop = this.desktopRows(id);
    const binding = this.binding;
    const local = binding ? binding.db.sqlite.prepare(`SELECT id,title,cwd,updated_at AS timestamp FROM native_agent_chat
      WHERE agent_id=? AND (cwd=? OR workbuddy_patrol_binding=?) AND (? IS NULL OR id=?)`)
      .all(binding.agentId, binding.cwd, binding.cwd, id ?? null, id ?? null) as
        { id: string; title: string; cwd: string; timestamp: string }[] : [];
    const known = new Set(desktop.map(row => row.id));
    return [
      ...desktop.map((row): SourcedRow => ({ ...row, workBuddySource: 'desktop' })),
      ...local.filter(row => uuid.test(row.id) && this.acceptCwd(row.cwd) && !known.has(row.id)).map((row): SourcedRow => ({
        ...row, status: 'idle', updated: Date.parse(row.timestamp), workBuddySource: 'cli',
      })),
    ];
  }

  private summary(row: SourcedRow): NativeChatSummary {
    const modified = statSync(transcript(this.root, row), { throwIfNoEntry: false })?.mtimeMs ?? 0;
    return { id: row.id, title: row.title, cwd: row.cwd, workBuddySource: row.workBuddySource,
      updatedAt: new Date(Math.max(row.updated, modified)).toISOString(),
      busy: activeCliTurns.has(row.id) || row.status === 'working' || row.status === 'running' };
  }

  async list() { return this.rows().map(row => this.summary(row)).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)); }

  private row(id: string) {
    const row = this.rows(id)[0];
    if (!row) throw new Error('WorkBuddy 原会话不在当前账号或授权目录中');
    return row;
  }

  private async messages(row: Row, busy = false): Promise<NativeChatMessage[]> {
    const file = transcript(this.root, row);
    if (!existsSync(file)) return [];
    const stream = createReadStream(file, { encoding: 'utf8' });
    const messages: NativeChatMessage[] = [];
    let pendingTrace: NativeChatTraceStep[] = [];
    let pendingTraceTime = new Date(row.updated).toISOString();
    try {
      for await (const line of createInterface({ input: stream, crlfDelay: Infinity })) {
        let event;
        try { event = JSON.parse(line); } catch { continue; }
        if (event?.type !== 'message' || !['user', 'assistant'].includes(event.role) || event.sessionId !== row.id ||
            typeof event.cwd !== 'string' || win32.normalize(event.cwd).toLowerCase() !== win32.normalize(row.cwd).toLowerCase()) continue;
        const ownTrace: NativeChatTraceStep[] = [];
        if (event.role === 'assistant' && Array.isArray(event.content)) {
          for (const part of event.content as Array<Record<string, unknown> | null>) {
            if (!part || typeof part !== 'object') continue;
            if (part['type'] === 'thinking' || part['type'] === 'reasoning') {
              const t = typeof part['thinking'] === 'string' ? part['thinking'] : typeof part['text'] === 'string' ? part['text'] : '';
              if (t.trim()) ownTrace.push({ kind: 'thinking', label: '思考', detail: t.trim().slice(0, 1200), status: 'done' });
            } else if (part['type'] === 'tool_use' || part['type'] === 'tool_call') {
              const name = typeof part['name'] === 'string' ? part['name'] : typeof part['tool'] === 'string' ? part['tool'] : '';
              if (name) {
                ownTrace.push(formatToolTraceStep({
                  id: typeof part['id'] === 'string' ? part['id'] : undefined,
                  toolName: name,
                  args: part['input'] ?? part['arguments'],
                  status: 'done',
                }));
              }
            }
          }
        }
        const text: string = typeof event.content === 'string' ? event.content : Array.isArray(event.content)
          ? event.content.filter((part: { type?: string; text?: string } | null) => part && ['text', 'input_text', 'output_text'].includes(part.type ?? '') && typeof part.text === 'string')
            .map((part: { text: string }) => part.text).join('\n') : '';
        const wrapped = event.role === 'user' && /<user_query>([\s\S]*)<\/user_query>\s*$/.exec(text);
        const rawText = wrapped ? wrapped[1]!.trim() : text;
        if (!rawText) {
          if (event.role === 'assistant' && ownTrace.length > 0) {
            pendingTrace.push(...ownTrace);
            pendingTraceTime = new Date(event.timestamp || row.updated).toISOString();
          }
          continue;
        }
        if (event.role === 'user' && !wrapped && text.includes('<system-reminder>')) continue;
        const content = event.role === 'user' ? rawText.replace(/(?:\r?\n)+\[Daxe-[a-f0-9-]{36}\]\s*$/, '') : rawText;
        const trace = event.role === 'assistant' ? [...pendingTrace, ...ownTrace] : [];
        pendingTrace = [];
        messages.push({ id: String(event.id || row.id + '-' + messages.length), role: event.role, content,
          status: 'done', createdAt: new Date(event.timestamp || row.updated).toISOString(),
          ...(trace.length ? { trace } : {}) });
      }
    } finally { stream.destroy(); }
    if (busy && pendingTrace.length > 0) {
      messages.push({
        id: `${row.id}-live-trace`,
        role: 'assistant',
        content: '',
        status: 'streaming',
        createdAt: pendingTraceTime,
        trace: pendingTrace,
      });
    }
    return messages;
  }

  async read(id: string) {
    const row = this.row(id);
    const session = this.summary(row);
    const messages = await this.messages(row, Boolean(session.busy));
    return { session, messages, busy: Boolean(session.busy) };
  }

  private resumable(id: string) {
    const row = this.row(id);
    if (!existsSync(transcript(this.root, row))) throw new Error('WorkBuddy 尚未保存可续接的原会话记录');
    return row;
  }

  private modelOverride(id: string): string | undefined {
    const row = this.binding?.db.sqlite.prepare(
      'SELECT model FROM workbuddy_session_models WHERE agent_id=? AND account_id=? AND session_id=?'
    ).get(this.binding.agentId, this.userId ?? '', id) as { model: string } | undefined;
    return row?.model;
  }

  async patrolSettings(id: string, model: string, signal: AbortSignal) {
    const row = this.row(id);
    if (this.summary(row).busy) throw new Error('WorkBuddy 正在处理原会话，请等待本轮完成');
    return (await workBuddyAcpSession({ ...this.cli, cwd: row.cwd, sessionId: id, model, signal })).settings;
  }

  async settings(id?: string, model?: string | null) {
    if (!id) {
      if (model !== undefined) throw new Error('请先选择或新建 WorkBuddy 会话');
      if (!this.modelCatalog) throw new Error('请先选择或新建 WorkBuddy 会话');
      return this.modelCatalog();
    }
    const row = this.resumable(id);
    if (model !== undefined && this.summary(row).busy) throw new Error('WorkBuddy 桌面正在处理当前会话');
    const override = model === undefined ? this.modelOverride(id) : model;
    const { settings } = await workBuddyAcpSession({
      ...this.cli, cwd: row.cwd, sessionId: row.id, model: override ?? undefined,
      allowUnavailableModel: model === undefined, signal: AbortSignal.timeout(25_000),
    });
    const binding = this.binding;
    if (binding && model === null) {
      binding.db.sqlite.prepare('DELETE FROM workbuddy_session_models WHERE agent_id=? AND account_id=? AND session_id=?')
        .run(binding.agentId, this.userId ?? '', id);
    } else if (binding && model !== undefined) {
      binding.db.sqlite.prepare(`INSERT INTO workbuddy_session_models(agent_id,account_id,session_id,model)
        VALUES(?,?,?,?) ON CONFLICT(agent_id,account_id,session_id) DO UPDATE SET model=excluded.model`)
        .run(binding.agentId, this.userId ?? '', id, model);
    }
    return { ...settings, modelOverride: override ?? null };
  }

  async send(turn: NativeChatTurn) {
    turn.signal.throwIfAborted();
    if (!turn.sessionId && !this.prepareNewSession) throw new Error('当前授权目录仅允许续接已有 WorkBuddy 会话');
    const id = turn.sessionId ?? (await this.prepareNewSession!()).session.id;
    const row = this.resumable(id);
    if (this.summary(row).busy) throw new Error('WorkBuddy 桌面正在处理原会话，请等待本轮完成');
    turn.onSession(this.summary(row));
    activeCliTurns.add(id);
    try {
      await workBuddyAcpSession({ ...this.cli, cwd: row.cwd, sessionId: row.id,
        model: turn.model ?? this.modelOverride(id), effort: turn.effort, permission: turn.permission ?? 'danger-full-access', turn });
    } finally {
      activeCliTurns.delete(id);
    }
    const binding = this.binding;
    if (binding && row.workBuddySource === 'cli') {
      binding.db.sqlite.prepare("UPDATE native_agent_chat SET title=CASE WHEN title=? THEN ? ELSE title END, updated_at=? WHERE id=? AND agent_id=?")
        .run('新 WorkBuddy 会话', turn.prompt.split('\n\n<project-memory>')[0]!.slice(0, 120), new Date().toISOString(), id, binding.agentId);
    }
  }
}

export function boundWorkBuddyDesktop(db: DbHandle, agentId: string, acceptCwd: (cwd: string) => boolean,
  canCreate: boolean, env: NodeJS.ProcessEnv, allowCliOnly: boolean, preferredCwd?: string | null) {
  if (process.platform !== 'win32' || !env['LOCALAPPDATA']) return null;
  const root = join(homedir(), '.workbuddy');
  let userId: string | null = null;
  try {
    const binding = JSON.parse(readFileSync(join(dirname(db.path), 'workbuddy-desktop.json'), 'utf8'));
    if (binding.agentId === agentId && uuid.test(binding.userId)) userId = binding.userId;
  } catch { /* Desktop history requires an explicit account binding. */ }
  const cli = officialWorkBuddyCli(env);
  const installed = existsSync(cli.entry);
  if (!userId && (!allowCliOnly || !installed)) return null;
  const hiddenCwd = join(dirname(db.path), 'workbuddy-chat', createHash('sha256').update(JSON.stringify([agentId, userId])).digest('hex'));
  const configuredCwd = preferredCwd?.trim() ? resolve(preferredCwd) : null;
  const cwd = configuredCwd && acceptCwd(configuredCwd) ? configuredCwd : hiddenCwd;
  return new WorkBuddyDesktopChat(root, userId, acceptCwd, canCreate && installed && acceptCwd(cwd), cli, { db, agentId, cwd });
}
