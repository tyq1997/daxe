/**
 * 账号服务（M7-1）：注册/登录/刷新/吊销/重置密码/设备会话。
 *
 * 安全约定：
 * - 密码只存 Argon2id；
 * - access token 15min，refresh token 30d（JWT HS256 + DB 内 sha256 绑定，可吊销）；
 * - refresh 轮换：每次刷新旧 token 立即失效；
 * - 连续失败 5 次锁定 15 分钟；成功后清零；
 * - 重置密码/吊销设备会撤销相关会话。
 */

import { createHash, createHmac, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import type { DbHandle } from '../../db/client.ts';
import { sendRegistrationWelcomeNotification } from '../notifications/store.ts';
import { isRole, type Role } from '../teams/roles.ts';
import type { Mailer } from './mailer.ts';
import { recordUserDailyActivity, toShanghaiDayKeyFromIso, shanghaiDayKey } from './activity.ts';
import { hashPassword, verifyPassword } from './password.ts';
import { signToken, TokenError, verifyToken } from './tokens.ts';

export type AuthErrorCode =
  | 'INVALID_ARGUMENT'
  | 'EMAIL_TAKEN'
  | 'INVALID_CREDENTIALS'
  | 'ACCOUNT_LOCKED'
  | 'UNAUTHORIZED'
  | 'TOKEN_EXPIRED'
  | 'TOKEN_INVALID'
  | 'ACCOUNT_DISABLED'
  | 'TEAM_REQUIRED'
  | 'EMAIL_NOT_VERIFIED'
  | 'EMAIL_VERIFICATION_INVALID'
  | 'RATE_LIMITED'
  | 'RESET_INVALID';

export class AuthError extends Error {
  readonly code: AuthErrorCode;
  readonly status: number;
  readonly details?: unknown;

  constructor(code: AuthErrorCode, message: string, status = 400, details?: unknown) {
    super(message);
    this.name = 'AuthError';
    this.code = code;
    this.status = status;
    this.details = details;
  }
}

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  /** 平台角色：user/admin（后台管理准入）。 */
  role: 'user' | 'admin';
  emailVerified: boolean;
  createdAt: string;
  lastLoginAt: string | null;
}

/** 展示用平台；只从 User-Agent 推导，不参与任何授权判断。 */
export type SessionPlatform = 'android' | 'ios' | 'desktop' | 'unknown';

/** 当前账号可访问的团队：由服务端 membership 计算，客户端不能提交或覆盖 role。 */
export interface TeamSummary {
  id: string;
  name: string;
  role: Role;
}

export interface SessionView {
  id: string;
  deviceId: string | null;
  userAgent: string | null;
  ip: string | null;
  createdAt: string;
  lastSeenAt: string;
  expiresAt: string;
  revokedAt: string | null;
  current?: boolean;
  platform: SessionPlatform;
}

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
  tokenType: 'Bearer';
  expiresIn: number;
}

export interface LoginContext {
  deviceId?: string | null;
  userAgent?: string | null;
  ip?: string | null;
}

export interface AuthOptions {
  secret?: string;
  /** 轮换期仍可验签的旧密钥（签发只用 secret）。 */
  previousSecrets?: string[];
  accessTtlSec?: number;
  refreshTtlSec?: number;
  resetTtlSec?: number;
  maxFailedAttempts?: number;
  lockMs?: number;
  now?: () => number;
}

interface UserRow {
  id: string;
  email: string;
  name: string;
  password_hash: string;
  email_verified: number;
  failed_attempts: number;
  locked_until: string | null;
  last_login_at: string | null;
  disabled_at: string | null;
  central_account_id: string | null;
  role: string;
  created_at: string;
  updated_at: string;
}

interface SessionRow {
  id: string;
  user_id: string;
  device_id: string | null;
  user_agent: string | null;
  ip: string | null;
  refresh_hash: string;
  created_at: string;
  last_seen_at: string;
  expires_at: string;
  revoked_at: string | null;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MIN_PASSWORD = 8;
const ACTIVITY_TOUCH_INTERVAL_MS = 60_000;

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/**
 * 会话展示平台。Android 的 OkHttp UA 不带 "Android"，但带 "okhttp"；
 * 桌面 Electron、Windows/macOS/X11 浏览器统一归为 desktop。未知 UA 返回 unknown。
 */
export function detectSessionPlatform(userAgent: string | null | undefined): SessionPlatform {
  const ua = (userAgent ?? '').toLowerCase();
  if (!ua) return 'unknown';
  if (ua.includes('android') || ua.includes('okhttp') || ua.includes('daxe-android')) return 'android';
  if (ua.includes('iphone') || ua.includes('ipad') || ua.includes('ipod') || ua.includes('daxe-ios')) return 'ios';
  if (
    ua.includes('electron') ||
    ua.includes('daxe-desktop') ||
    ua.includes('windows nt') ||
    ua.includes('macintosh') ||
    ua.includes('x11') ||
    ua.includes('linux')
  ) {
    return 'desktop';
  }
  return 'unknown';
}

export class AuthService {
  private readonly handle: DbHandle;
  private readonly secret: string;
  /** 验签候选：当前密钥 + 轮换期旧密钥。 */
  private readonly secrets: string[];
  private readonly accessTtlSec: number;
  private readonly refreshTtlSec: number;
  private readonly resetTtlSec: number;
  private readonly maxFailedAttempts: number;
  private readonly lockMs: number;
  private readonly now: () => number;

  constructor(handle: DbHandle, options: AuthOptions = {}) {
    this.handle = handle;
    this.secret = options.secret ?? process.env['DAEX_AUTH_SECRET'] ?? '';
    this.secrets = [this.secret, ...(options.previousSecrets ?? [])].filter(Boolean);
    this.accessTtlSec = options.accessTtlSec ?? 15 * 60;
    this.refreshTtlSec = options.refreshTtlSec ?? 90 * 24 * 3600;
    this.resetTtlSec = options.resetTtlSec ?? 30 * 60;
    this.maxFailedAttempts = options.maxFailedAttempts ?? 5;
    this.lockMs = options.lockMs ?? 15 * 60_000;
    this.now = options.now ?? (() => Date.now());
    if (!this.secret) throw new AuthError('INVALID_ARGUMENT', '缺少 DAEX_AUTH_SECRET', 500);
  }

  /** 注册：邮箱唯一（大小写不敏感），密码 Argon2id。 */
  async register(input: {
    email: string;
    name: string;
    password: string;
    context?: LoginContext;
  }): Promise<{ user: AuthUser; verificationRequired: true }> {
    const email = normalizeEmail(input.email);
    const name = input.name.trim();
    if (!EMAIL_RE.test(email)) throw new AuthError('INVALID_ARGUMENT', '邮箱格式不正确');
    if (!name) throw new AuthError('INVALID_ARGUMENT', '名称不能为空');
    this.assertPassword(input.password);
    if (this.findByEmail(email)) throw new AuthError('EMAIL_TAKEN', '邮箱已注册', 409);

    const now = this.now();
    const userId = randomUUID();
    const passwordHash = await hashPassword(input.password);
    this.handle.sqlite
      .prepare(
        `INSERT INTO users (id, email, name, password_hash, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(userId, email, name, passwordHash, iso(now), iso(now));
    sendRegistrationWelcomeNotification(this.handle, userId, name);

    return { user: this.toUser(this.requireUser(userId)), verificationRequired: true };
  }

  private registrationCodeHash(email: string, challengeId: string, code: string): string {
    return createHmac('sha256', this.secret)
      .update(JSON.stringify(['registration', email, challengeId, code]))
      .digest('hex');
  }

  private registrationCandidate(email: string): UserRow | undefined {
    const row = this.findByEmail(email);
    if (row && (row.email_verified || row.disabled_at || row.role !== 'user')) {
      throw new AuthError('EMAIL_TAKEN', '邮箱已注册', 409);
    }
    return row;
  }

  async requestRegistrationCode(rawEmail: string, mailer: Mailer): Promise<void> {
    const email = normalizeEmail(rawEmail);
    if (!EMAIL_RE.test(email)) throw new AuthError('INVALID_ARGUMENT', '邮箱格式不正确');
    const now = this.now();
    const expiresAt = now + 10 * 60_000;
    const challengeId = randomUUID();
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const { sqlite } = this.handle;
    sqlite.transaction(() => {
      this.registrationCandidate(email);
      sqlite.prepare('DELETE FROM registration_codes WHERE expires_at <= ?').run(now);
      const result = sqlite.prepare(`
        INSERT INTO registration_codes (email, challenge_id, code_hash, expires_at, resend_at)
        VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(email) DO UPDATE SET challenge_id = excluded.challenge_id,
          code_hash = excluded.code_hash, expires_at = excluded.expires_at,
          resend_at = excluded.resend_at, attempts = 0
        WHERE registration_codes.resend_at <= ?
      `).run(email, challengeId, this.registrationCodeHash(email, challengeId, code), expiresAt, now + 60_000, now);
      if (!result.changes) throw new AuthError('RATE_LIMITED', '请等待一分钟后重新发送验证码', 429);
    }).immediate();
    try {
      await mailer.sendEmailVerification({ to: email, name: 'daxe 用户', token: code, expiresAt: iso(expiresAt) });
    } catch (error) {
      sqlite.prepare('DELETE FROM registration_codes WHERE email = ? AND challenge_id = ?').run(email, challengeId);
      throw error;
    }
  }

  async completeRegistration(input: { email: string; name: string; password: string; code: string }): Promise<AuthUser> {
    const email = normalizeEmail(input.email);
    const name = input.name.trim();
    if (!EMAIL_RE.test(email) || !name) throw new AuthError('INVALID_ARGUMENT', '请填写有效邮箱和姓名');
    this.assertPassword(input.password);
    const { sqlite } = this.handle;
    const challenge = sqlite.transaction(() => {
      this.registrationCandidate(email);
      const row = sqlite.prepare('SELECT challenge_id, code_hash, expires_at, attempts FROM registration_codes WHERE email = ?')
        .get(email) as { challenge_id: string; code_hash: string; expires_at: number; attempts: number } | undefined;
      if (!row || row.expires_at <= this.now() || row.attempts >= 5) return undefined;
      const expected = Buffer.from(this.registrationCodeHash(email, row.challenge_id, input.code), 'hex');
      if (!timingSafeEqual(Buffer.from(row.code_hash, 'hex'), expected)) {
        sqlite.prepare('UPDATE registration_codes SET attempts = attempts + 1 WHERE email = ?').run(email);
        return undefined;
      }
      return row.challenge_id;
    }).immediate();
    const invalidCode = () => new AuthError('EMAIL_VERIFICATION_INVALID', '验证码无效或已过期，请确认后重试或重新发送', 400);
    if (!challenge) throw invalidCode();

    const passwordHash = await hashPassword(input.password);
    return sqlite.transaction(() => {
      const existing = this.registrationCandidate(email);
      const now = this.now();
      const consumed = sqlite.prepare('DELETE FROM registration_codes WHERE email = ? AND challenge_id = ? AND expires_at > ? AND attempts < 5')
        .run(email, challenge, now);
      if (!consumed.changes) throw invalidCode();
      const userId = existing?.id ?? randomUUID();
      if (existing) {
        // An unfinished legacy registration cannot retain its old password or verification code.
        sqlite.prepare(`UPDATE users SET name = ?, password_hash = ?, email_verified = 1,
          failed_attempts = 0, locked_until = NULL, updated_at = ? WHERE id = ?`)
          .run(name, passwordHash, iso(now), userId);
        sqlite.prepare('DELETE FROM email_verifications WHERE user_id = ?').run(userId);
        sqlite.prepare('DELETE FROM password_resets WHERE user_id = ?').run(userId);
        this.revokeOtherSessions(userId);
      } else {
        sqlite.prepare(`INSERT INTO users (id, email, name, password_hash, email_verified, created_at, updated_at)
          VALUES (?, ?, ?, ?, 1, ?, ?)`).run(userId, email, name, passwordHash, iso(now), iso(now));
      }
      sendRegistrationWelcomeNotification(this.handle, userId, name);
      return this.toUser(this.requireUser(userId));
    }).immediate();
  }

  /** 本机业务库的影子身份：只在中央认证成功后同步，密码仍以 Argon2id 哈希保存。 */
  async syncCentralIdentity(input: {
    centralId?: string;
    newRegistration?: boolean;
    email: string;
    name: string;
    password: string;
    emailVerified: boolean;
    role?: 'user' | 'admin';
  }): Promise<AuthUser> {
    const email = normalizeEmail(input.email);
    const name = input.name.trim();
    if (!EMAIL_RE.test(email) || !name) {
      throw new AuthError('INVALID_ARGUMENT', '线上账号资料无效', 400);
    }
    this.assertPassword(input.password);
    const passwordHash = await hashPassword(input.password);
    const now = iso(this.now());
    const db = this.handle.sqlite;
    return db.transaction(() => {
      const byEmail = this.findByEmail(email);
      const byCentral = input.centralId
        ? db.prepare('SELECT * FROM users WHERE central_account_id = ?').get(input.centralId) as UserRow | undefined
        : undefined;
      // 首次登录绑定旧版本的本地账号。中央重新注册的账号拥有独立的工作区。
      const reuseEmail = byEmail && (!input.centralId ||
        (!byEmail.central_account_id && !input.newRegistration && !byCentral));
      const account = byCentral ?? (reuseEmail ? byEmail : undefined);
      if (byEmail && byEmail.id !== account?.id) {
        this.revokeOtherSessions(byEmail.id);
        db.prepare('UPDATE users SET email = ?, disabled_at = COALESCE(disabled_at, ?), updated_at = ? WHERE id = ?')
          .run(`retired+${randomUUID()}@account.invalid`, now, now, byEmail.id);
      }
      if (account) {
        db.prepare(`UPDATE users SET email = ?, name = ?, password_hash = ?, email_verified = ?,
          role = COALESCE(?, role),
          central_account_id = COALESCE(?, central_account_id), failed_attempts = 0,
          locked_until = NULL, updated_at = ? WHERE id = ?`)
          .run(
            email,
            name,
            passwordHash,
            input.emailVerified ? 1 : 0,
            input.role ?? null,
            input.centralId ?? null,
            now,
            account.id,
          );
        return this.toUser(this.requireUser(account.id));
      }
      const id = randomUUID();
      const role = input.role === 'admin' ? 'admin' : 'user';
      db.prepare(`INSERT INTO users (id, email, name, password_hash, email_verified, role, central_account_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, email, name, passwordHash, input.emailVerified ? 1 : 0, role, input.centralId ?? null, now, now);
      if (input.newRegistration) {
        sendRegistrationWelcomeNotification(this.handle, id, name);
      }
      return this.toUser(this.requireUser(id));
    }).immediate();
  }

  onboarding(userId: string): unknown {
    const row = this.handle.sqlite.prepare('SELECT onboarding_state FROM users WHERE id = ?')
      .get(userId) as { onboarding_state: string | null };
    return row.onboarding_state ? JSON.parse(row.onboarding_state) : null;
  }

  saveOnboarding(userId: string, state: { step: number; skipped: boolean; completed: boolean; updatedAt: string }): void {
    if ((state.step > 0 || state.skipped || state.completed) &&
        !this.handle.sqlite.prepare('SELECT 1 FROM memberships WHERE user_id = ? LIMIT 1').get(userId)) {
      throw new AuthError('TEAM_REQUIRED', '请先创建团队，再继续引导', 409);
    }
    this.handle.sqlite.prepare(`UPDATE users SET onboarding_state = ? WHERE id = ?
      AND (onboarding_state IS NULL OR json_extract(onboarding_state, '$.updatedAt') <= ?)`)
      .run(JSON.stringify(state), userId, state.updatedAt);
  }

  /** 登录：锁定检查 + 失败计数；成功后清零并记录 last_login。 */
  async login(input: {
    email: string;
    password: string;
    context?: LoginContext;
  }): Promise<{ user: AuthUser; tokens: TokenPair; teams: TeamSummary[] }> {
    const email = normalizeEmail(input.email);
    const row = this.findByEmail(email);
    // 统一错误信息，避免邮箱枚举
    if (!row) {
      await verifyPassword(input.password, '$argon2id$v=19$m=19456,t=2,p=1$aaaaaaaaaaaaaaaa$bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');
      throw new AuthError('INVALID_CREDENTIALS', '邮箱或密码错误', 401);
    }
    if (row.disabled_at) throw new AuthError('ACCOUNT_DISABLED', '账号已被管理员禁用', 403);
    const now = this.now();
    if (row.locked_until && Date.parse(row.locked_until) > now) {
      throw new AuthError('ACCOUNT_LOCKED', '账号已锁定，请稍后再试', 423, {
        lockedUntil: row.locked_until,
      });
    }

    const ok = await verifyPassword(input.password, row.password_hash);
    if (!ok) {
      const failed = row.failed_attempts + 1;
      const lockedUntil =
        failed >= this.maxFailedAttempts ? iso(now + this.lockMs) : row.locked_until;
      this.handle.sqlite
        .prepare(
          `UPDATE users SET failed_attempts = ?, locked_until = ?, updated_at = ? WHERE id = ?`,
        )
        .run(lockedUntil ? 0 : failed, lockedUntil, iso(now), row.id);
      if (lockedUntil) {
        throw new AuthError('ACCOUNT_LOCKED', '连续失败次数过多，账号已锁定 15 分钟', 423, {
          lockedUntil,
        });
      }
      throw new AuthError('INVALID_CREDENTIALS', '邮箱或密码错误', 401, {
        remainingAttempts: this.maxFailedAttempts - failed,
      });
    }

    if (row.email_verified !== 1) {
      throw new AuthError('EMAIL_NOT_VERIFIED', '请先验证邮箱，再登录', 403);
    }

    this.handle.sqlite
      .prepare(
        `UPDATE users SET failed_attempts = 0, locked_until = NULL, last_login_at = ?, updated_at = ? WHERE id = ?`,
      )
      .run(iso(now), iso(now), row.id);
    recordUserDailyActivity(this.handle.sqlite, row.id, now, 'login');
    const user = this.requireUser(row.id);
    const tokens = this.createSession(user, input.context ?? {});
    return { user: this.toUser(user), tokens, teams: this.listTeams(user.id) };
  }

  /** 当前用户可访问的团队。登录/刷新/me 共用，避免客户端自行拼接团队列表。 */
  listTeams(userId: string): TeamSummary[] {
    const rows = this.handle.sqlite
      .prepare(
        `SELECT t.id, t.name, m.role
           FROM memberships m JOIN teams t ON t.id = m.team_id
          WHERE m.user_id = ?
          ORDER BY m.created_at, t.id
          LIMIT 200`,
      )
      .all(userId) as Array<{ id: string; name: string; role: string }>;
    return rows.map((row) => ({
      id: row.id,
      name: row.name,
      role: isRole(row.role) ? row.role : 'viewer',
    }));
  }

  /** 刷新：校验 refresh JWT + DB hash；轮换 refresh，旧 token 立即失效。 */
  refresh(refreshToken: string, context: LoginContext = {}): {
    user: AuthUser;
    tokens: TokenPair;
    teams: TeamSummary[];
  } {
    let payload;
    try {
      payload = verifyToken(refreshToken, this.secrets, 'refresh', this.now());
    } catch (error) {
      throw this.tokenError(error);
    }
    const session = this.handle.sqlite
      .prepare('SELECT * FROM sessions WHERE id = ?')
      .get(payload.sid) as SessionRow | undefined;
    if (!session || session.revoked_at) throw new AuthError('UNAUTHORIZED', '会话已失效', 401);
    // 防伪造：token 的 sub 必须就是会话所属用户，不能拿别人的 sid + 任意 sub。
    if (session.user_id !== payload.sub) {
      throw new AuthError('TOKEN_INVALID', 'token 与会话用户不匹配', 401);
    }
    if (Date.parse(session.expires_at) <= this.now()) {
      throw new AuthError('TOKEN_EXPIRED', '会话已过期', 401);
    }
    if (session.refresh_hash !== sha256(refreshToken)) {
      throw new AuthError('TOKEN_INVALID', 'refresh token 已失效（可能已被轮换）', 401);
    }
    const user = this.requireUser(session.user_id);
    const tokens = this.issueTokens(user.id, session.id);
    const now = this.now();
    const nowIso = iso(now);
    this.handle.sqlite
      .prepare(
        `UPDATE sessions SET refresh_hash = ?, last_seen_at = ?, expires_at = ?, user_agent = coalesce(?, user_agent), ip = coalesce(?, ip) WHERE id = ?`,
      )
      .run(
        sha256(tokens.refreshToken),
        nowIso,
        iso(now + this.refreshTtlSec * 1000),
        context.userAgent ?? null,
        context.ip ?? null,
        session.id,
      );
    this.handle.sqlite
      .prepare(
        `UPDATE users SET last_login_at = ?, updated_at = ? WHERE id = ? AND (last_login_at IS NULL OR last_login_at < ?)`,
      )
      .run(nowIso, nowIso, user.id, nowIso);
    if (!user.last_login_at || user.last_login_at < nowIso) {
      user.last_login_at = nowIso;
    }
    recordUserDailyActivity(this.handle.sqlite, user.id, now, 'session');
    return { user: this.toUser(user), tokens, teams: this.listTeams(user.id) };
  }

  listAdminMessages(email: string): Array<{ id: string; title: string; body: string; createdAt: string }> {
    const normalized = email.trim().toLowerCase();
    if (!normalized) return [];
    const sqlite = this.handle.sqlite;
    sqlite.exec(`CREATE TABLE IF NOT EXISTS admin_messages (
      id TEXT PRIMARY KEY,
      target TEXT NOT NULL,
      recipient_user_id TEXT,
      recipient_email TEXT,
      recipient_name TEXT,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      sent_by TEXT NOT NULL,
      sent_count INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    )`);
    return sqlite
      .prepare(
        `SELECT id, title, body, created_at AS createdAt
         FROM admin_messages
         WHERE target = 'all' OR lower(coalesce(recipient_email, '')) = ?
         ORDER BY created_at DESC LIMIT 50`,
      )
      .all(normalized) as Array<{ id: string; title: string; body: string; createdAt: string }>;
  }

  /** 登出：吊销当前 refresh 对应会话（幂等）。 */
  logout(refreshToken: string): { revoked: boolean } {
    const hash = sha256(refreshToken);
    const session = this.handle.sqlite
      .prepare('SELECT * FROM sessions WHERE refresh_hash = ?')
      .get(hash) as SessionRow | undefined;
    if (!session) return { revoked: false };
    this.handle.sqlite
      .prepare('UPDATE sessions SET revoked_at = ? WHERE id = ?')
      .run(iso(this.now()), session.id);
    return { revoked: true };
  }

  /** 当前用户；access token 必须有效且会话未吊销。 */
  me(accessToken: string): { user: AuthUser; sessionId: string } {
    let payload;
    try {
      payload = verifyToken(accessToken, this.secrets, 'access', this.now());
    } catch (error) {
      throw this.tokenError(error);
    }
    const session = this.handle.sqlite
      .prepare('SELECT * FROM sessions WHERE id = ?')
      .get(payload.sid) as SessionRow | undefined;
    if (!session || session.revoked_at) throw new AuthError('UNAUTHORIZED', '会话已失效', 401);
    if (session.user_id !== payload.sub) {
      throw new AuthError('TOKEN_INVALID', 'token 与会话用户不匹配', 401);
    }
    const user = this.requireUser(payload.sub);
    const now = this.now();
    const nowIso = iso(now);
    try {
      let touched = false;
      const lastSeenMs = session.last_seen_at ? Date.parse(session.last_seen_at) : Number.NaN;
      if (Number.isNaN(lastSeenMs) || now - lastSeenMs >= ACTIVITY_TOUCH_INTERVAL_MS) {
        this.handle.sqlite
          .prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ?')
          .run(nowIso, session.id);
        touched = true;
      }
      const lastLoginMs = user.last_login_at ? Date.parse(user.last_login_at) : Number.NaN;
      const prevDayKey = toShanghaiDayKeyFromIso(user.last_login_at);
      const todayKey = shanghaiDayKey(new Date(now));
      if (Number.isNaN(lastLoginMs) || now - lastLoginMs >= ACTIVITY_TOUCH_INTERVAL_MS) {
        this.handle.sqlite
          .prepare('UPDATE users SET last_login_at = ?, updated_at = ? WHERE id = ?')
          .run(nowIso, nowIso, user.id);
        user.last_login_at = nowIso;
        touched = true;
      }
      if (touched || prevDayKey !== todayKey) {
        recordUserDailyActivity(this.handle.sqlite, user.id, now, 'session');
      }
    } catch {
      // 只读库或并发忙时不阻断鉴权读取
    }
    return { user: this.toUser(user), sessionId: session.id };
  }

  /** `/api/auth/me` 的完整身份：团队由服务端 membership 推导，内部鉴权不走这次额外查询。 */
  meWithTeams(accessToken: string): { user: AuthUser; sessionId: string; teams: TeamSummary[] } {
    const identity = this.me(accessToken);
    return { ...identity, teams: this.listTeams(identity.user.id) };
  }

  listSessions(userId: string, currentSessionId?: string): SessionView[] {
    const rows = this.handle.sqlite
      .prepare('SELECT * FROM sessions WHERE user_id = ? ORDER BY last_seen_at DESC')
      .all(userId) as SessionRow[];
    return rows.map((row) => ({
      id: row.id,
      deviceId: row.device_id,
      userAgent: row.user_agent,
      ip: row.ip,
      createdAt: row.created_at,
      lastSeenAt: row.last_seen_at,
      expiresAt: row.expires_at,
      revokedAt: row.revoked_at,
      platform: detectSessionPlatform(row.user_agent),
      ...(currentSessionId ? { current: row.id === currentSessionId } : {}),
    }));
  }

  /** 吊销指定设备（必须属于该用户），同时让已签发的 access token 立即失效。 */
  revokeSession(userId: string, sessionId: string): void {
    const result = this.handle.sqlite
      .prepare('UPDATE sessions SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL')
      .run(iso(this.now()), sessionId, userId);
    if (result.changes === 0) throw new AuthError('UNAUTHORIZED', '会话不存在或已吊销', 404);
  }

  revokeOtherSessions(userId: string, keepSessionId?: string): number {
    const result = keepSessionId
      ? this.handle.sqlite
          .prepare(
            'UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND id != ? AND revoked_at IS NULL',
          )
          .run(iso(this.now()), userId, keepSessionId)
      : this.handle.sqlite
          .prepare('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL')
          .run(iso(this.now()), userId);
    return result.changes;
  }

  /** 请求重置：永远返回成功（防邮箱枚举），token 只通过 mailer 发出。 */
  async requestPasswordReset(email: string, mailer: Mailer): Promise<{ sent: boolean }> {
    const row = this.findByEmail(normalizeEmail(email));
    if (!row) return { sent: false };
    const token = randomBytes(32).toString('hex');
    const now = this.now();
    const expiresAt = iso(now + this.resetTtlSec * 1000);
    this.handle.sqlite
      .prepare(
        `INSERT INTO password_resets (id, user_id, token_hash, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(randomUUID(), row.id, sha256(token), expiresAt, iso(now));
    await mailer.sendPasswordReset({
      to: row.email,
      name: row.name,
      token,
      expiresAt,
    });
    return { sent: true };
  }

  /** 申请邮箱验证：不暴露邮箱是否存在，六位验证码只经邮件发送并以哈希保存。 */
  async requestEmailVerification(email: string, mailer: Mailer): Promise<{ sent: boolean }> {
    const row = this.findByEmail(normalizeEmail(email));
    if (!row || row.email_verified === 1 || row.disabled_at) return { sent: false };
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const now = this.now();
    const expiresAt = iso(now + 10 * 60 * 1000);
    this.handle.sqlite
      .prepare('DELETE FROM email_verifications WHERE user_id = ?')
      .run(row.id);
    this.handle.sqlite
      .prepare(
        `INSERT INTO email_verifications (id, user_id, token_hash, expires_at, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(randomUUID(), row.id, sha256(code), expiresAt, iso(now));
    await mailer.sendEmailVerification({ to: row.email, name: row.name, token: code, expiresAt });
    return { sent: true };
  }

  /** 验证邮箱：一次性验证码，成功后立刻移除记录。 */
  verifyEmail(email: string, code: string): { userId: string } {
    const row = this.handle.sqlite
      .prepare(`SELECT ev.id, ev.user_id, ev.expires_at FROM email_verifications ev
        JOIN users u ON u.id = ev.user_id WHERE u.email = ? AND ev.token_hash = ?`)
      .get(normalizeEmail(email), sha256(code)) as { id: string; user_id: string; expires_at: string } | undefined;
    if (!row || Date.parse(row.expires_at) <= this.now()) {
      throw new AuthError('EMAIL_VERIFICATION_INVALID', '验证码无效或已过期', 400);
    }
    this.handle.sqlite
      .prepare('UPDATE users SET email_verified = 1, updated_at = ? WHERE id = ?')
      .run(iso(this.now()), row.user_id);
    this.handle.sqlite.prepare('DELETE FROM email_verifications WHERE id = ?').run(row.id);
    return { userId: row.user_id };
  }

  /** 重置密码：token 一次性；成功后吊销该用户所有会话。 */
  async resetPassword(token: string, newPassword: string): Promise<{ userId: string }> {
    this.assertPassword(newPassword);
    const row = this.handle.sqlite
      .prepare('SELECT * FROM password_resets WHERE token_hash = ?')
      .get(sha256(token)) as
      | { id: string; user_id: string; expires_at: string; used_at: string | null }
      | undefined;
    if (!row || row.used_at) throw new AuthError('RESET_INVALID', '重置链接无效或已使用', 400);
    if (Date.parse(row.expires_at) <= this.now()) {
      throw new AuthError('RESET_INVALID', '重置链接已过期', 400);
    }
    const passwordHash = await hashPassword(newPassword);
    const now = this.now();
    this.handle.sqlite
      .prepare('UPDATE users SET password_hash = ?, failed_attempts = 0, locked_until = NULL, updated_at = ? WHERE id = ?')
      .run(passwordHash, iso(now), row.user_id);
    this.handle.sqlite
      .prepare('UPDATE password_resets SET used_at = ? WHERE id = ?')
      .run(iso(now), row.id);
    this.revokeOtherSessions(row.user_id);
    return { userId: row.user_id };
  }

  // ---------------------------------------------------------------- internals

  private assertPassword(password: string): void {
    if (typeof password !== 'string' || password.length < MIN_PASSWORD) {
      throw new AuthError('INVALID_ARGUMENT', `密码至少 ${MIN_PASSWORD} 位`);
    }
    if (!/[A-Za-z]/.test(password) || !/[0-9]/.test(password)) {
      throw new AuthError('INVALID_ARGUMENT', '密码需同时包含字母和数字');
    }
  }

  private findByEmail(email: string): UserRow | undefined {
    return this.handle.sqlite.prepare('SELECT * FROM users WHERE email = ?').get(email) as
      | UserRow
      | undefined;
  }

  private requireUser(id: string): UserRow {
    const row = this.handle.sqlite.prepare('SELECT * FROM users WHERE id = ?').get(id) as
      | UserRow
      | undefined;
    if (!row) throw new AuthError('UNAUTHORIZED', '用户不存在', 401);
    if (row.disabled_at) throw new AuthError('ACCOUNT_DISABLED', '账号已被管理员禁用', 403);
    return row;
  }

  private toUser(row: UserRow): AuthUser {
    return {
      id: row.id,
      email: row.email,
      name: row.name,
      role: row.role === 'admin' ? 'admin' : 'user',
      emailVerified: row.email_verified === 1,
      createdAt: row.created_at,
      lastLoginAt: row.last_login_at,
    };
  }

  private tokenError(error: unknown): AuthError {
    if (error instanceof TokenError) {
      const expired = /过期/.test(error.message);
      return new AuthError(expired ? 'TOKEN_EXPIRED' : 'TOKEN_INVALID', error.message, 401);
    }
    return new AuthError('TOKEN_INVALID', 'token 无效', 401);
  }

  private issueTokens(userId: string, sessionId: string): TokenPair {
    return {
      accessToken: signToken(
        { userId, sessionId, type: 'access', ttlSeconds: this.accessTtlSec },
        this.secret,
        this.now(),
      ),
      refreshToken: signToken(
        { userId, sessionId, type: 'refresh', ttlSeconds: this.refreshTtlSec },
        this.secret,
        this.now(),
      ),
      tokenType: 'Bearer',
      expiresIn: this.accessTtlSec,
    };
  }

  private createSession(user: UserRow, context: LoginContext): TokenPair {
    const sessionId = randomUUID();
    const now = this.now();
    // 先生成 refresh 才能入库 hash；issueTokens 需要 sessionId。
    const tokens = this.issueTokens(user.id, sessionId);
    this.handle.sqlite
      .prepare(
        `INSERT INTO sessions (id, user_id, device_id, user_agent, ip, refresh_hash, created_at, last_seen_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        sessionId,
        user.id,
        context.deviceId ?? null,
        context.userAgent ?? null,
        context.ip ?? null,
        sha256(tokens.refreshToken),
        iso(now),
        iso(now),
        iso(now + this.refreshTtlSec * 1000),
      );
    return tokens;
  }
}
