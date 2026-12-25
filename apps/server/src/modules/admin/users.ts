/**
 * TAN-10097 后台管理：用户管理（列表/搜索/角色/禁用/重置密码/删除）。
 *
 * 鉴权：只允许 platform role=admin 的登录用户（真实 JWT）；x-daex-token 静态 token 无后台权限。
 * 业务：不涉及课程/团队业务，仅平台账号治理。
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { randomBytes, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { DbHandle } from '../../db/client.ts';
import type { AuthService } from '../auth/service.ts';
import { hashPassword } from '../auth/password.ts';
import { shanghaiDayKey, shanghaiDayStartUtcMs, toShanghaiDayKeyFromIso } from '../auth/activity.ts';
import { writeAudit } from '../../lib/audit.ts';
import { createNotification } from '../notifications/store.ts';
import { redactSecrets } from '../secrets/crypto.ts';

const Feedback = z.object({
  title: z.string().trim().min(1).max(160),
  description: z.string().trim().min(1).max(6000),
}).strict();
const FeedbackStatus = z.enum(['open', 'reviewing', 'resolved']);

export interface AdminUserRoutesDeps {
  forwardFeedback?: (request: FastifyRequest, body: z.infer<typeof Feedback>) => Promise<Response | null>;
  db: () => DbHandle;
  auth: () => AuthService;
  /** 启动管理员邮箱（DAEX_ADMIN_EMAILS）；命中则自动提升为 admin，避免静态 token 后门。 */
  adminEmails?: () => string[];
}

interface UserRow {
  id: string;
  email: string;
  name: string;
  role: string;
  disabled_at: string | null;
  disabled_reason: string | null;
  email_verified: number;
  last_login_at: string | null;
  created_at: string;
}

const ListQuery = z
  .object({
    q: z.string().trim().max(200).optional(),
    role: z.enum(['user', 'admin']).optional(),
    status: z.enum(['active', 'disabled']).optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
    offset: z.coerce.number().int().min(0).optional(),
  })
  .strict();

const PatchBody = z
  .object({
    role: z.enum(['user', 'admin']).optional(),
    disabled: z.boolean().optional(),
    reason: z.string().trim().max(500).optional(),
  })
  .strict();

function bearer(request: FastifyRequest): string {
  const header = request.headers.authorization;
  if (typeof header === 'string' && header.toLowerCase().startsWith('bearer ')) {
    return header.slice(7).trim();
  }
  const staticToken = request.headers['x-daex-token'];
  return typeof staticToken === 'string' ? staticToken.trim() : '';
}

function view(row: UserRow): Record<string, unknown> {
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    role: row.role === 'admin' ? 'admin' : 'user',
    status: row.disabled_at ? 'disabled' : 'active',
    disabledAt: row.disabled_at,
    disabledReason: row.disabled_reason,
    emailVerified: row.email_verified === 1,
    lastLoginAt: row.last_login_at,
    createdAt: row.created_at,
  };
}

interface Actor {
  id: string;
  admin: boolean;
}

const ONLINE_SESSION_WINDOW_MS = 15 * 60 * 1000;
const ONLINE_DEVICE_WINDOW_MS = 5 * 60 * 1000;

export function registerAdminUserRoutes(app: FastifyInstance, deps: AdminUserRoutesDeps): void {
  const authorize = async (request: FastifyRequest, reply: FastifyReply): Promise<Actor | null> => {
    const token = bearer(request);
    if (!token) {
      await reply.status(401).send({ error: { code: 'UNAUTHORIZED', message: '需要登录' } });
      return null;
    }
    try {
      // 只接受用户 JWT（Authorization: Bearer）；dashboard 静态 x-daex-token 不再拥有后台权限。
      const { user } = deps.auth().me(token);
      const row = deps.db().sqlite.prepare('SELECT email, role, disabled_at FROM users WHERE id = ?').get(user.id) as
        | { email: string; role: string; disabled_at: string | null }
        | undefined;
      if (!row || row.disabled_at) {
        await reply.status(403).send({ error: { code: 'FORBIDDEN', message: '账号不可用' } });
        return null;
      }
      if (row.role !== 'admin') {
        // 启动管理员邮箱引导：仅在邮箱显式配置时提升，仍要求真实用户 JWT。
        const bootstrap = new Set((deps.adminEmails?.() ?? []).map((item) => item.trim().toLowerCase()).filter(Boolean));
        if (!bootstrap.has(row.email.toLowerCase())) {
          await reply.status(403).send({ error: { code: 'FORBIDDEN', message: '需要管理员权限' } });
          return null;
        }
        deps
          .db()
          .sqlite.prepare('UPDATE users SET role = ?, updated_at = ? WHERE id = ?')
          .run('admin', new Date().toISOString(), user.id);
      }
      return { id: user.id, admin: true };
    } catch {
      await reply.status(401).send({ error: { code: 'UNAUTHORIZED', message: '登录已失效' } });
      return null;
    }
  };

  app.post('/api/feedback', { bodyLimit: 32_768 }, async (request, reply) => {
    const parsed = Feedback.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: { code: 'VALIDATION_ERROR', message: '请填写标题和问题描述' } });
    const body = { title: redactSecrets(parsed.data.title), description: redactSecrets(parsed.data.description) };
    const login = () => reply.code(401).send({ error: { code: 'UNAUTHORIZED', message: '请先登录 Daxe 账号再提交反馈' } });
    const limited = () => reply.code(429).send({ error: { code: 'RATE_LIMITED', message: '提交过于频繁，请稍后再试' } });
    if (deps.forwardFeedback) {
      try {
        const response = await deps.forwardFeedback(request, body);
        if (!response || response.status === 401) return login();
        if (response.status === 429) return limited();
        if (response.status === 201) {
          const receipt = z.object({ id: z.string().uuid() }).parse(await response.json());
          return reply.code(201).send(receipt);
        }
      } catch (error) {
        if ((error as { code?: string })?.code === 'REAUTH_REQUIRED') return login();
      }
      return reply.code(502).send({ error: { code: 'UNAVAILABLE', message: '反馈服务暂时不可用，请稍后重试' } });
    }
    const token = bearer(request);
    if (!token) return login();
    let userId: string;
    try { userId = deps.auth().me(token).user.id; } catch { return login(); }
    const db = deps.db().sqlite;
    const recent = db.prepare('SELECT count(*) AS n FROM bug_feedback WHERE user_id=? AND created_at>=?')
      .get(userId, new Date(Date.now() - 3600_000).toISOString()) as { n: number };
    if (recent.n >= 10) return limited();
    const id = randomUUID();
    const now = new Date().toISOString();
    db.prepare('INSERT INTO bug_feedback(id,user_id,title,description,created_at,updated_at) VALUES(?,?,?,?,?,?)')
      .run(id, userId, body.title, body.description, now, now);
    return reply.code(201).send({ id });
  });

  app.get('/api/admin/feedback', async (request, reply) => {
    if (!await authorize(request, reply)) return;
    const query = z.object({ status: FeedbackStatus.optional(), offset: z.coerce.number().int().nonnegative().default(0) })
      .safeParse(request.query);
    if (!query.success) return reply.code(400).send();
    const { status, offset } = query.data;
    const items = deps.db().sqlite.prepare(`SELECT f.id, f.title, f.description, f.status, f.created_at AS createdAt,
      f.updated_at AS updatedAt, u.email FROM bug_feedback f LEFT JOIN users u ON u.id=f.user_id
      WHERE (? IS NULL OR f.status=?) ORDER BY f.created_at DESC, f.id LIMIT 31 OFFSET ?`)
      .all(status ?? null, status ?? null, offset);
    return reply.header('cache-control', 'no-store').send({ items: items.slice(0, 30), more: items.length > 30 });
  });

  app.patch('/api/admin/feedback/:id', async (request, reply) => {
    if (!await authorize(request, reply)) return;
    const params = z.object({ id: z.string().uuid() }).safeParse(request.params);
    const body = z.object({ status: FeedbackStatus }).strict().safeParse(request.body);
    if (!params.success || !body.success) return reply.code(400).send();
    const changed = deps.db().sqlite.prepare('UPDATE bug_feedback SET status=?,updated_at=? WHERE id=?')
      .run(body.data.status, new Date().toISOString(), params.data.id);
    if (!changed.changes) return reply.code(404).send();
    return { id: params.data.id, status: body.data.status };
  });

  app.get('/api/admin/stats', async (request, reply) => {
    const actor = await authorize(request, reply);
    if (!actor) return;
    const sqlite = deps.db().sqlite;
    const now = new Date();
    const nowMs = now.getTime();
    const nowIso = now.toISOString();
    const todayKey = shanghaiDayKey(now);
    const todayStartMs = shanghaiDayStartUtcMs(todayKey);
    const dayKeys: string[] = [];
    for (let i = 6; i >= 0; i -= 1) {
      dayKeys.push(shanghaiDayKey(new Date(todayStartMs - i * 86_400_000)));
    }
    const earliestDayStartIso = new Date(shanghaiDayStartUtcMs(dayKeys[0]!)).toISOString();
    const sessionOnlineCutoffIso = new Date(nowMs - ONLINE_SESSION_WINDOW_MS).toISOString();
    const deviceOnlineCutoffIso = new Date(nowMs - ONLINE_DEVICE_WINDOW_MS).toISOString();

    const userCounts = sqlite
      .prepare(
        `SELECT
           COUNT(*) AS total,
           COALESCE(SUM(CASE WHEN disabled_at IS NULL THEN 1 ELSE 0 END), 0) AS active,
           COALESCE(SUM(CASE WHEN role = 'admin' THEN 1 ELSE 0 END), 0) AS admins
         FROM users`,
      )
      .get() as { total: number; active: number; admins: number };

    const newUsersRows = sqlite
      .prepare('SELECT created_at FROM users WHERE created_at >= ?')
      .all(new Date(todayStartMs).toISOString()) as Array<{ created_at: string }>;
    const newToday = newUsersRows.filter((row) => toShanghaiDayKeyFromIso(row.created_at) === todayKey).length;

    const onlineSessionRows = sqlite
      .prepare(
        `SELECT s.user_id AS userId, COUNT(*) AS sessionCount, MAX(s.last_seen_at) AS lastSeenAt
         FROM sessions s
         JOIN users u ON u.id = s.user_id
         WHERE u.disabled_at IS NULL
           AND u.role != 'admin'
           AND s.revoked_at IS NULL
           AND s.expires_at > ?
           AND s.last_seen_at >= ?
         GROUP BY s.user_id`,
      )
      .all(nowIso, sessionOnlineCutoffIso) as Array<{
      userId: string;
      sessionCount: number;
      lastSeenAt: string | null;
    }>;
    const onlineSessionMap = new Map(onlineSessionRows.map((row) => [row.userId, row]));
    const onlineSessionUsers = new Set(onlineSessionMap.keys());

    const onlineDeviceMap = new Map<string, { deviceCount: number; lastSeenAt: string | null }>();
    const onlineDeviceUsers = new Set<string>();
    try {
      const deviceRows = sqlite
        .prepare(
          `SELECT d.owner_id AS userId, COUNT(*) AS deviceCount, MAX(d.last_seen_at) AS lastSeenAt
           FROM devices d
           JOIN users u ON u.id = d.owner_id
           WHERE u.disabled_at IS NULL
             AND u.role != 'admin'
             AND d.revoked_at IS NULL
             AND d.status = 'online'
             AND d.last_seen_at >= ?
           GROUP BY d.owner_id`,
        )
        .all(deviceOnlineCutoffIso) as Array<{
        userId: string;
        deviceCount: number;
        lastSeenAt: string | null;
      }>;
      for (const row of deviceRows) {
        if (row.userId) {
          onlineDeviceUsers.add(row.userId);
          onlineDeviceMap.set(row.userId, { deviceCount: row.deviceCount, lastSeenAt: row.lastSeenAt });
        }
      }
    } catch {
      // devices 表在极老库或精简测试库中可能不存在，忽略即可。
    }

    const onlineAllUsers = new Set<string>([...onlineSessionUsers, ...onlineDeviceUsers]);
    const onlineIds = Array.from(onlineAllUsers);
    const onlineUserList: Array<{
      id: string;
      name: string;
      email: string;
      role: 'user' | 'admin';
      sessionActive: boolean;
      deviceOnline: boolean;
      sessionCount: number;
      deviceCount: number;
      lastActiveAt: string | null;
    }> = [];
    if (onlineIds.length > 0) {
      const placeholders = onlineIds.map(() => '?').join(',');
      const userRows = sqlite
        .prepare(
          `SELECT id, email, name, role, last_login_at
           FROM users
           WHERE id IN (${placeholders}) AND disabled_at IS NULL AND role != 'admin'`,
        )
        .all(...onlineIds) as Array<{
        id: string;
        email: string;
        name: string;
        role: string;
        last_login_at: string | null;
      }>;
      for (const row of userRows) {
        const sess = onlineSessionMap.get(row.id);
        const dev = onlineDeviceMap.get(row.id);
        const candidates = [sess?.lastSeenAt, dev?.lastSeenAt, row.last_login_at].filter(
          (ts): ts is string => Boolean(ts),
        );
        candidates.sort((a, b) => Date.parse(b) - Date.parse(a));
        onlineUserList.push({
          id: row.id,
          name: row.name,
          email: row.email,
          role: row.role === 'admin' ? 'admin' : 'user',
          sessionActive: Boolean(sess),
          deviceOnline: Boolean(dev),
          sessionCount: sess?.sessionCount ?? 0,
          deviceCount: dev?.deviceCount ?? 0,
          lastActiveAt: candidates[0] ?? null,
        });
      }
      onlineUserList.sort((a, b) => (Date.parse(b.lastActiveAt ?? '') || 0) - (Date.parse(a.lastActiveAt ?? '') || 0));
    }

    const dayUserSets = new Map<string, Set<string>>();
    for (const key of dayKeys) dayUserSets.set(key, new Set<string>());
    const wauUsers = new Set<string>();

    const recordActivity = (userId: string, iso: string | null | undefined): void => {
      const dayKey = toShanghaiDayKeyFromIso(iso);
      if (!dayKey) return;
      const bucket = dayUserSets.get(dayKey);
      if (bucket) {
        bucket.add(userId);
        wauUsers.add(userId);
      }
    };

    try {
      const activityRows = sqlite
        .prepare(
          `SELECT a.user_id AS userId, a.day_key AS dayKey
           FROM user_daily_activity a
           JOIN users u ON u.id = a.user_id
           WHERE u.disabled_at IS NULL
             AND u.role != 'admin'
             AND a.day_key >= ?
             AND a.day_key <= ?`,
        )
        .all(dayKeys[0]!, todayKey) as Array<{ userId: string; dayKey: string }>;
      for (const row of activityRows) {
        const bucket = dayUserSets.get(row.dayKey);
        if (bucket) {
          bucket.add(row.userId);
          wauUsers.add(row.userId);
        }
      }
    } catch {
      // user_daily_activity 在极老库或未迁移测试库中可能不存在，下方兜底补齐
    }

    const loginRows = sqlite
      .prepare(
        `SELECT id AS userId, last_login_at AS ts
         FROM users
         WHERE disabled_at IS NULL
           AND role != 'admin'
           AND last_login_at IS NOT NULL
           AND last_login_at >= ?`,
      )
      .all(earliestDayStartIso) as Array<{ userId: string; ts: string }>;
    for (const row of loginRows) recordActivity(row.userId, row.ts);

    const sessionRows = sqlite
      .prepare(
        `SELECT s.user_id AS userId, s.last_seen_at AS ts
         FROM sessions s
         JOIN users u ON u.id = s.user_id
         WHERE u.disabled_at IS NULL
           AND u.role != 'admin'
           AND s.last_seen_at IS NOT NULL
           AND s.last_seen_at >= ?`,
      )
      .all(earliestDayStartIso) as Array<{ userId: string; ts: string }>;
    for (const row of sessionRows) recordActivity(row.userId, row.ts);

    try {
      const deviceActivityRows = sqlite
        .prepare(
          `SELECT d.owner_id AS userId, d.last_seen_at AS ts
           FROM devices d
           JOIN users u ON u.id = d.owner_id
           WHERE u.disabled_at IS NULL
             AND u.role != 'admin'
             AND d.revoked_at IS NULL
             AND d.last_seen_at IS NOT NULL
             AND d.last_seen_at >= ?`,
        )
        .all(earliestDayStartIso) as Array<{ userId: string; ts: string }>;
      for (const row of deviceActivityRows) recordActivity(row.userId, row.ts);
    } catch {
      // devices 表在极老库或精简测试库中可能不存在，忽略即可
    }

    const trend7d = dayKeys.map((date) => ({
      date,
      label: date.slice(5).replace('-', '/'),
      dau: dayUserSets.get(date)?.size ?? 0,
      isToday: date === todayKey,
    }));

    return reply.header('cache-control', 'no-store').send({
      total: userCounts.total,
      active: userCounts.active,
      admins: userCounts.admins,
      newToday,
      onlineUsers: onlineAllUsers.size,
      onlineSessions: onlineSessionUsers.size,
      onlineDevices: onlineDeviceUsers.size,
      onlineWindowMinutes: ONLINE_SESSION_WINDOW_MS / 60_000,
      onlineUserList,
      dau: dayUserSets.get(todayKey)?.size ?? 0,
      wau: wauUsers.size,
      timezone: 'Asia/Shanghai',
      trend7d,
      generatedAt: nowIso,
    });
  });

  app.get('/api/admin/users', async (request, reply) => {
    const actor = await authorize(request, reply);
    if (!actor) return;
    const parsed = ListQuery.safeParse(request.query ?? {});
    if (!parsed.success) {
      return reply
        .status(400)
        .send({ error: { code: 'VALIDATION_ERROR', message: parsed.error.issues.map((item) => item.message).join('; ') } });
    }
    const { q, role, status } = parsed.data;
    const limit = parsed.data.limit ?? 20;
    const offset = parsed.data.offset ?? 0;

    const where: string[] = [];
    const params: unknown[] = [];
    if (q) {
      where.push('(email LIKE ? OR name LIKE ?)');
      params.push(`%${q}%`, `%${q}%`);
    }
    if (role) {
      where.push('role = ?');
      params.push(role);
    }
    if (status === 'active') where.push('disabled_at IS NULL');
    if (status === 'disabled') where.push('disabled_at IS NOT NULL');
    const clause = where.length > 0 ? ` WHERE ${where.join(' AND ')}` : '';

    const total = (
      deps.db().sqlite.prepare(`SELECT COUNT(*) AS n FROM users${clause}`).get(...params) as { n: number }
    ).n;
    const rows = deps
      .db()
      .sqlite.prepare(
        `SELECT id, email, name, role, disabled_at, disabled_reason, email_verified, last_login_at, created_at
         FROM users${clause}
         ORDER BY created_at DESC, id DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as UserRow[];

    if (rows.length > 0) {
      const sqlite = deps.db().sqlite;
      const ids = rows.map((row) => row.id);
      const placeholders = ids.map(() => '?').join(',');
      const pickNewer = (current: string | null, candidate: string | null | undefined): string | null => {
        if (!candidate) return current;
        const candMs = Date.parse(candidate);
        if (Number.isNaN(candMs)) return current;
        if (!current) return candidate;
        const curMs = Date.parse(current);
        return Number.isNaN(curMs) || candMs > curMs ? candidate : current;
      };
      const sessionLatest = new Map<string, string>();
      try {
        const sRows = sqlite
          .prepare(
            `SELECT user_id AS userId, MAX(last_seen_at) AS lastSeenAt
             FROM sessions
             WHERE user_id IN (${placeholders}) AND last_seen_at IS NOT NULL
             GROUP BY user_id`,
          )
          .all(...ids) as Array<{ userId: string; lastSeenAt: string }>;
        for (const sRow of sRows) {
          if (sRow.lastSeenAt) sessionLatest.set(sRow.userId, sRow.lastSeenAt);
        }
      } catch {
        // ignore if sessions table unavailable
      }
      const deviceLatest = new Map<string, string>();
      try {
        const dRows = sqlite
          .prepare(
            `SELECT owner_id AS userId, MAX(last_seen_at) AS lastSeenAt
             FROM devices
             WHERE owner_id IN (${placeholders}) AND revoked_at IS NULL AND last_seen_at IS NOT NULL
             GROUP BY owner_id`,
          )
          .all(...ids) as Array<{ userId: string; lastSeenAt: string }>;
        for (const dRow of dRows) {
          if (dRow.lastSeenAt) deviceLatest.set(dRow.userId, dRow.lastSeenAt);
        }
      } catch {
        // devices 表在精简测试库可能不存在
      }
      for (const row of rows) {
        let best = row.last_login_at;
        best = pickNewer(best, sessionLatest.get(row.id));
        best = pickNewer(best, deviceLatest.get(row.id));
        row.last_login_at = best;
      }
    }

    return reply.send({ items: rows.map(view), total, limit, offset });
  });

  app.patch('/api/admin/users/:id', async (request, reply) => {
    const actor = await authorize(request, reply);
    if (!actor) return;
    const params = z.object({ id: z.string().min(1) }).safeParse(request.params);
    const body = PatchBody.safeParse(request.body ?? {});
    if (!params.success || !body.success) {
      return reply.status(400).send({ error: { code: 'VALIDATION_ERROR', message: '参数不合法' } });
    }
    const id = params.data.id;
    if (body.data.role === undefined && body.data.disabled === undefined) {
      return reply.status(400).send({ error: { code: 'VALIDATION_ERROR', message: 'role 或 disabled 至少一项' } });
    }
    const row = deps
      .db()
      .sqlite.prepare('SELECT id, role, disabled_at, disabled_reason FROM users WHERE id = ?')
      .get(id) as
      | { id: string; role: string; disabled_at: string | null; disabled_reason: string | null }
      | undefined;
    if (!row) return reply.status(404).send({ error: { code: 'NOT_FOUND', message: '用户不存在' } });
    if (actor.id === id) {
      if (body.data.disabled === true || body.data.role === 'user') {
        return reply.status(400).send({ error: { code: 'SELF_FORBIDDEN', message: '不能禁用或降级自己' } });
      }
    }

    const now = new Date().toISOString();
    if (body.data.role !== undefined) {
      deps.db().sqlite.prepare('UPDATE users SET role = ?, updated_at = ? WHERE id = ?').run(body.data.role, now, id);
    }
    if (body.data.disabled !== undefined) {
      deps
        .db()
        .sqlite.prepare('UPDATE users SET disabled_at = ?, disabled_reason = ?, updated_at = ? WHERE id = ?')
        .run(body.data.disabled ? now : null, body.data.disabled ? (body.data.reason ?? null) : null, now, id);
      if (body.data.disabled) {
        deps.db().sqlite.prepare('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').run(now, id);
      }
    }

    const updated = deps
      .db()
      .sqlite.prepare(
        'SELECT id, email, name, role, disabled_at, disabled_reason, email_verified, last_login_at, created_at FROM users WHERE id = ?',
      )
      .get(id) as UserRow;
    writeAudit(deps.db(), {
      teamId: '',
      actorType: 'user',
      actorId: actor.id,
      action: 'admin.user.update',
      resourceType: 'user',
      resourceId: id,
      before: { role: row.role, disabled: row.disabled_at !== null, reason: row.disabled_reason },
      after: { role: updated.role, disabled: updated.disabled_at !== null, reason: updated.disabled_reason },
    });
    return reply.send({ user: view(updated) });
  });

  app.delete('/api/admin/users/:id', async (request, reply) => {
    const actor = await authorize(request, reply);
    if (!actor) return;
    const params = z.object({ id: z.string().min(1) }).safeParse(request.params);
    if (!params.success) {
      return reply.status(400).send({ error: { code: 'VALIDATION_ERROR', message: '参数不合法' } });
    }
    const id = params.data.id;
    if (id === actor.id) {
      return reply.status(400).send({ error: { code: 'SELF_FORBIDDEN', message: '不能删除自己' } });
    }
    const row = deps
      .db()
      .sqlite.prepare(
        'SELECT id, email, name, role, disabled_at, disabled_reason, email_verified, last_login_at, created_at FROM users WHERE id = ?',
      )
      .get(id) as UserRow | undefined;
    if (!row) return reply.status(404).send({ error: { code: 'NOT_FOUND', message: '用户不存在' } });

    const now = new Date().toISOString();
    deps
      .db()
      .sqlite.prepare('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL')
      .run(now, id);
    deps.db().sqlite.prepare('DELETE FROM users WHERE id = ?').run(id);
    writeAudit(deps.db(), {
      teamId: '',
      actorType: 'user',
      actorId: actor.id,
      action: 'admin.user.delete',
      resourceType: 'user',
      resourceId: id,
      before: { email: row.email, name: row.name, role: row.role, disabled: row.disabled_at !== null },
      after: { deleted: true },
    });
    return reply.send({ deleted: true, id });
  });

  app.post('/api/admin/users/:id/reset-password', async (request, reply) => {
    const actor = await authorize(request, reply);
    if (!actor) return;
    const params = z.object({ id: z.string().min(1) }).safeParse(request.params);
    if (!params.success) return reply.status(400).send({ error: { code: 'VALIDATION_ERROR', message: '参数不合法' } });
    const id = params.data.id;
    const row = deps.db().sqlite.prepare('SELECT id, email FROM users WHERE id = ?').get(id) as
      | { id: string; email: string }
      | undefined;
    if (!row) return reply.status(404).send({ error: { code: 'NOT_FOUND', message: '用户不存在' } });

    // 生成一次性临时密码：只在本次响应返回，库内只存 Argon2id 哈希。
    const temporaryPassword = `Daex-${randomBytes(9).toString('base64url')}`;
    const passwordHash = await hashPassword(temporaryPassword);
    const now = new Date().toISOString();
    deps
      .db()
      .sqlite.prepare('UPDATE users SET password_hash = ?, failed_attempts = 0, locked_until = NULL, updated_at = ? WHERE id = ?')
      .run(passwordHash, now, id);
    deps.db().sqlite.prepare('UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').run(now, id);
    writeAudit(deps.db(), {
      teamId: '',
      actorType: 'user',
      actorId: actor.id,
      action: 'admin.user.reset_password',
      resourceType: 'user',
      resourceId: id,
      before: { sessionsRevoked: false, passwordChanged: false },
      after: { sessionsRevoked: true, passwordChanged: true },
    });
    return reply.send({ temporaryPassword, email: row.email });
  });

  app.post('/api/admin/users/messages', async (request, reply) => {
    const actor = await authorize(request, reply);
    if (!actor) return;
    const body = z
      .object({
        target: z.enum(['all', 'user']),
        userId: z.string().trim().min(1).optional(),
        title: z.string().trim().min(1).max(120),
        body: z.string().trim().min(1).max(4000),
      })
      .strict()
      .safeParse(request.body);
    if (!body.success) {
      return reply.status(400).send({ error: { code: 'VALIDATION_ERROR', message: '消息内容或参数不合法' } });
    }
    const { target, userId, title, body: messageBody } = body.data;
    if (target === 'user' && !userId) {
      return reply.status(400).send({ error: { code: 'VALIDATION_ERROR', message: '请指定接收用户' } });
    }
    const sqlite = deps.db().sqlite;
    for (const col of ['title TEXT', 'body TEXT']) {
      try {
        sqlite.exec(`ALTER TABLE inbox_items ADD COLUMN ${col}`);
      } catch {
        // 列已存在时忽略
      }
    }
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
    const recipients = target === 'all'
      ? (sqlite.prepare('SELECT id, email, name FROM users WHERE disabled_at IS NULL').all() as Array<{ id: string; email: string; name: string }>)
      : (sqlite.prepare('SELECT id, email, name FROM users WHERE id = ?').all(userId) as Array<{ id: string; email: string; name: string }>);
    if (target === 'user' && recipients.length === 0) {
      return reply.status(404).send({ error: { code: 'NOT_FOUND', message: '用户不存在' } });
    }
    const now = new Date().toISOString();
    const msgId = `msg-${randomUUID()}`;
    for (const recipient of recipients) {
      createNotification(deps.db(), {
        id: `${msgId}:${recipient.id}`,
        userId: recipient.id,
        teamId: '',
        kind: 'admin',
        sourceKey: `admin:${msgId}`,
        targetType: 'none',
        title,
        body: messageBody,
        createdAt: now,
      });
    }
    const first = target === 'user' ? recipients[0] : undefined;
    sqlite.prepare(
      `INSERT INTO admin_messages (id, target, recipient_user_id, recipient_email, recipient_name, title, body, sent_by, sent_count, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(msgId, target, first?.id ?? null, first?.email ?? null, first?.name ?? null, title, messageBody, actor.id, recipients.length, now);
    writeAudit(deps.db(), {
      teamId: '',
      actorType: 'user',
      actorId: actor.id,
      action: 'admin.user.message',
      resourceType: 'user',
      resourceId: target === 'all' ? 'all' : userId!,
      before: null,
      after: { target, sentCount: recipients.length, title },
    });
    return reply.send({ ok: true, sentCount: recipients.length, id: msgId });
  });

  app.get('/api/admin/messages', async (request, reply) => {
    const actor = await authorize(request, reply);
    if (!actor) return;
    const sqlite = deps.db().sqlite;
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
    const items = sqlite.prepare(
      `SELECT id, target, recipient_user_id AS recipientUserId, recipient_email AS recipientEmail,
              recipient_name AS recipientName, title, body, sent_count AS sentCount, created_at AS createdAt
       FROM admin_messages ORDER BY created_at DESC LIMIT 100`,
    ).all();
    return reply.send({ items });
  });
}
