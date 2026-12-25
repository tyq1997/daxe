/**
 * TAN-11213：账号 Profile / 接力策略 REST API。
 *
 * 路由列表（全部在团队作用域鉴权；本地单租户模式由 app 的 authorizeTeam 放行）：
 *   GET    /api/account-profiles
 *   POST   /api/account-profiles
 *   GET    /api/account-profiles/:id
 *   PATCH  /api/account-profiles/:id
 *   DELETE /api/account-profiles/:id
 *   POST   /api/account-profiles/:id/enable | /disable
 *   POST   /api/account-profiles/:id/reset              手动解除冷却/熔断
 *   GET    /api/account-profiles/:id/directory          只读校验 profileDir 边界
 *   POST   /api/account-profiles/:id/directory/init     初始化目录（Codex CODEX_HOME / sessions 映射）
 *   GET    /api/relay-policies
 *   POST   /api/relay-policies
 *   GET    /api/relay-policies/:id
 *   PATCH  /api/relay-policies/:id
 *   DELETE /api/relay-policies/:id
 *   POST   /api/relay-policies/:id/enable | /disable
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { resolveBinPath } from '@daex/adapters';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import {
  AccountProfileStateSchema,
  AccountProviderSchema,
  BillingTypeSchema,
  CreateAccountProfileSchema,
  CreateRelayPolicySchema,
  SessionShareModeSchema,
} from '@daex/core';
import type { DbHandle } from '../../db/client.ts';
import { AppError, appError } from '../../http/errors.ts';
import { redactSecrets } from '../secrets/crypto.ts';
import type { RelayPolicyView } from './account-relay.ts';
import { AccountProfileService, RelayPolicyService } from './account-relay.ts';
import { AccountRelayError } from './account-relay-errors.ts';
import { clearProfileUsageCache, probeProfileUsage, profileKey, profilePlatform, type ProfileUsageSnapshot } from './account-usage.ts';
import { activateAntigravityAccount, snapshotCurrentAntigravityAccount } from './antigravity-vault.ts';

import type { SecretVault } from '../secrets/vault.ts';

export interface AccountRelayRoutesDeps {
  vault?: () => SecretVault;
  db: () => DbHandle;
  /** Profile 目录根：运行时解析，所有 profileDir 必须严格位于其内。 */
  profilesRoot: () => string;
  /** 桌面端同设备请求：账号池与接力策略按设备保持，切换账号不丢失、不拦截。 */
  isDesktopRequest?: (request: FastifyRequest) => boolean;
  /** team.read 查看；settings.update 新建/修改/删除/启停/重置/目录初始化。 */
  authorizeTeam?: (
    request: FastifyRequest,
    teamId: string,
    permission: 'team.read' | 'settings.update',
  ) => void;
  /** 当前 JWT 可见团队；本地单租户模式返回 undefined。 */
  visibleTeamIds?: (request: FastifyRequest) => string[] | undefined;
}

const IdParamsSchema = z.object({ id: z.string().trim().min(1).max(128) });
const IdSchema = z.string().trim().min(1).max(128);

const BooleanQuerySchema = z
  .enum(['true', 'false', '1', '0'])
  .transform((value) => value === 'true' || value === '1');

const ProfileListQuerySchema = z
  .strictObject({
    teamId: IdSchema.optional(),
    agentId: IdSchema.optional(),
    provider: AccountProviderSchema.optional(),
    state: AccountProfileStateSchema.optional(),
    billingType: BillingTypeSchema.optional(),
    sessionShareMode: SessionShareModeSchema.optional(),
    enabled: BooleanQuerySchema.optional(),
  })
  .default({});

const PolicyListQuerySchema = z
  .strictObject({
    teamId: IdSchema.optional(),
    projectId: IdSchema.optional(),
    enabled: BooleanQuerySchema.optional(),
  })
  .default({});

const RelayEventQuerySchema = z
  .strictObject({
    teamId: IdSchema.optional(),
    issueId: IdSchema.optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
  })
  .default({});

const EmptyBodySchema = z.object({}).strict();

function headerTeam(request: FastifyRequest): string | undefined {
  const value = request.headers['x-daex-team'];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** 请求头团队与显式团队必须一致，避免「选了 A 队却读写 B 队」的跨范围请求。 */
function scopedTeam(request: FastifyRequest, requested?: string | null): string | undefined {
  const header = headerTeam(request);
  const explicit = requested?.trim() || undefined;
  if (explicit && header && explicit !== header) {
    throw appError('FORBIDDEN', '团队范围不一致');
  }
  return explicit ?? header;
}

function sendError(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof AccountRelayError) {
    return reply.status(error.status).send({
      error: { code: error.code, message: redactSecrets(error.message).slice(0, 500) },
    });
  }
  if (error instanceof AppError) {
    return reply.status(error.statusCode).send({
      error: { code: error.code, message: redactSecrets(error.message).slice(0, 500) },
    });
  }
  if (error instanceof z.ZodError) {
    const message = error.issues
      .map((issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`)
      .join('; ');
    return reply.status(400).send({
      error: { code: 'VALIDATION_ERROR', message: redactSecrets(message).slice(0, 1500) },
    });
  }
  // 兜底：未知异常也走脱敏，绝不把带凭据的原始 message 回传给客户端。
  const message = error instanceof Error ? error.message : '账号接力服务异常';
  return reply.status(500).send({
    error: { code: 'INTERNAL', message: redactSecrets(message).slice(0, 500) },
  });
}

function projectTeamId(handle: DbHandle, projectId: string): string | null {
  try {
    const project = handle.sqlite
      .prepare('SELECT team_id AS teamId FROM projects WHERE id = ?')
      .get(projectId) as { teamId: string | null } | undefined;
    if (project?.teamId) return project.teamId;
    const primary = handle.sqlite
      .prepare(
        'SELECT team_id AS teamId FROM project_teams WHERE project_id = ? ORDER BY is_primary DESC, team_id ASC LIMIT 1',
      )
      .get(projectId) as { teamId: string } | undefined;
    return primary?.teamId ?? null;
  } catch {
    return null;
  }
}

export function registerAccountRelayRoutes(
  app: FastifyInstance,
  deps: AccountRelayRoutesDeps,
): void {
  const profiles = (): AccountProfileService =>
    new AccountProfileService(deps.db(), { profilesRoot: deps.profilesRoot() });
  const policies = (): RelayPolicyService => new RelayPolicyService(deps.db());

  const isDesktop = (request: FastifyRequest): boolean =>
    Boolean(deps.isDesktopRequest?.(request));

  const authorize = (
    request: FastifyRequest,
    teamId: string,
    permission: 'team.read' | 'settings.update',
  ): void => {
    if (isDesktop(request)) return;
    const header = headerTeam(request);
    if (header && header !== teamId) throw appError('NOT_FOUND', '资源不存在');
    deps.authorizeTeam?.(request, teamId, permission);
  };

  const authorizePolicy = (
    request: FastifyRequest,
    policy: RelayPolicyView,
    permission: 'team.read' | 'settings.update',
  ): void => {
    if (isDesktop(request)) return;
    const teamId =
      policy.teamId ?? (policy.projectId ? projectTeamId(deps.db(), policy.projectId) : null);
    if (teamId) {
      authorize(request, teamId, permission);
      return;
    }
    // 无归属团队的旧数据：仅本地单租户模式可见。
    if (deps.visibleTeamIds?.(request) !== undefined) throw appError('NOT_FOUND', '资源不存在');
  };

  // ---------------- Account Profiles ----------------

  app.get('/api/account-profiles', (request, reply) => {
    try {
      const desktop = isDesktop(request);
      const query = ProfileListQuerySchema.parse(request.query ?? {});
      const teamId = desktop ? undefined : scopedTeam(request, query.teamId);
      if (teamId) authorize(request, teamId, 'team.read');
      const visible = desktop ? undefined : deps.visibleTeamIds?.(request);
      let items = profiles().list({
        agentId: query.agentId,
        provider: query.provider,
        state: query.state,
        billingType: query.billingType,
        sessionShareMode: query.sessionShareMode,
        enabled: query.enabled,
        ...(teamId ? { teamId } : {}),
      });
      if (!teamId && visible) items = items.filter((item) => visible.includes(item.teamId));
      return reply.send({ items });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post('/api/account-profiles', (request, reply) => {
    try {
      const desktop = isDesktop(request);
      const rawBody =
        request.body && typeof request.body === 'object' && !Array.isArray(request.body)
          ? { ...(request.body as Record<string, unknown>) }
          : {};
      if (desktop && (typeof rawBody['teamId'] !== 'string' || !rawBody['teamId'].trim())) {
        const agentId = typeof rawBody['agentId'] === 'string' ? rawBody['agentId'].trim() : '';
        const agentTeam = agentId
          ? ((deps.db().sqlite
              .prepare('SELECT team_id AS teamId FROM agents WHERE id = ?')
              .get(agentId) as { teamId: string | null } | undefined)?.teamId ?? null)
          : null;
        rawBody['teamId'] = agentTeam || headerTeam(request) || 'device-local';
      }
      const input = CreateAccountProfileSchema.parse(rawBody);
      if (!desktop) {
        const teamId = scopedTeam(request, input.teamId);
        if (!teamId) throw appError('VALIDATION_ERROR', 'teamId 不能为空');
        authorize(request, teamId, 'settings.update');
      }
      const created = profiles().create(input, { allowCrossTeamAgent: desktop });
      return reply.status(201).send(created);
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.get('/api/account-profiles/usage', async (request, reply) => {
    try {
      const desktop = isDesktop(request);
      const rawQuery = (request.query ?? {}) as Record<string, unknown>;
      const forceRefresh = rawQuery['refresh'] === '1' || rawQuery['refresh'] === 'true';
      const teamId = desktop
        ? undefined
        : scopedTeam(request, typeof rawQuery['teamId'] === 'string' ? rawQuery['teamId'] : undefined);
      const agentId = typeof rawQuery['agentId'] === 'string' && rawQuery['agentId'].trim()
        ? rawQuery['agentId'].trim()
        : undefined;
      if (teamId) authorize(request, teamId, 'team.read');
      const visible = desktop ? undefined : deps.visibleTeamIds?.(request);
      let items = profiles().list({
        ...(agentId ? { agentId } : {}),
        ...(teamId ? { teamId } : {}),
      });
      if (!teamId && visible) items = items.filter((item) => visible.includes(item.teamId));
      const agentStmt = deps.db().sqlite.prepare('SELECT adapter_type AS adapterType FROM agents WHERE id = ?');
      const entries = await Promise.all(
        items.map(async (profile): Promise<[string, ProfileUsageSnapshot]> => {
          const row = agentStmt.get(profile.agentId) as { adapterType?: string } | undefined;
          if (profile.billingType === 'api_key' && !profileKey(deps.vault, profile.id)) {
            return [profile.id, { loggedIn: false, checkedAt: new Date().toISOString(), note: '请先填写 API Key' }];
          }
          const usage = await probeProfileUsage(deps.profilesRoot(), profile, row?.adapterType, { forceRefresh });
          return [profile.id, usage];
        }),
      );
      return reply.send({ items: Object.fromEntries(entries) });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.get('/api/account-profiles/:id', (request, reply) => {
    try {
      const { id } = IdParamsSchema.parse(request.params);
      const profile = profiles().get(id);
      authorize(request, profile.teamId, 'team.read');
      return reply.send(profile);
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.patch('/api/account-profiles/:id', (request, reply) => {
    try {
      const desktop = isDesktop(request);
      const { id } = IdParamsSchema.parse(request.params);
      const existing = profiles().get(id);
      authorize(request, existing.teamId, 'settings.update');
      const updated = profiles().update(id, request.body ?? {}, { allowCrossTeamAgent: desktop });
      if (
        updated.profileDir !== existing.profileDir ||
        updated.billingType !== existing.billingType ||
        updated.provider !== existing.provider
      ) {
        clearProfileUsageCache(id, deps.profilesRoot());
      }
      return reply.send(updated);
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.delete('/api/account-profiles/:id', (request, reply) => {
    try {
      const { id } = IdParamsSchema.parse(request.params);
      const existing = profiles().get(id);
      authorize(request, existing.teamId, 'settings.update');
      profiles().remove(id);
      clearProfileUsageCache(id, deps.profilesRoot());
      return reply.send({ ok: true, id });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post('/api/account-profiles/:id/enable', (request, reply) => {
    try {
      const { id } = IdParamsSchema.parse(request.params);
      const existing = profiles().get(id);
      authorize(request, existing.teamId, 'settings.update');
      return reply.send(profiles().setEnabled(id, { enabled: true }));
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post('/api/account-profiles/:id/disable', (request, reply) => {
    try {
      const { id } = IdParamsSchema.parse(request.params);
      const existing = profiles().get(id);
      authorize(request, existing.teamId, 'settings.update');
      return reply.send(profiles().setEnabled(id, { enabled: false }));
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post('/api/account-profiles/:id/reset', (request, reply) => {
    try {
      const { id } = IdParamsSchema.parse(request.params);
      const existing = profiles().get(id);
      authorize(request, existing.teamId, 'settings.update');
      const body = request.body === undefined || request.body === null ? {} : request.body;
      const reset = profiles().resetState(id, body);
      clearProfileUsageCache(id, deps.profilesRoot());
      return reply.send(reset);
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.get('/api/account-profiles/:id/directory', (request, reply) => {
    try {
      const { id } = IdParamsSchema.parse(request.params);
      const existing = profiles().get(id);
      authorize(request, existing.teamId, 'team.read');
      return reply.send({
        id,
        profileDir: existing.profileDir,
        ...profiles().validateDirectory(id),
      });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  const activeLoginProcesses = new Map<string, ChildProcess>();

  app.post('/api/account-profiles/:id/login', async (request, reply) => {
    try {
      const { id } = IdParamsSchema.parse(request.params);
      const existing = profiles().get(id);
      authorize(request, existing.teamId, 'settings.update');
      if (existing.billingType === 'api_key') {
        return reply.send({
          ok: false,
          launched: false,
          message: 'API Key 账号无需网页登录，请点击「编辑」直接填写密钥。',
        });
      }
      const init = profiles().initDirectory(id);
      const resolvedDir = init.profileDir;
      const agentRow = deps.db().sqlite
        .prepare('SELECT adapter_type AS adapterType FROM agents WHERE id = ?')
        .get(existing.agentId) as { adapterType?: string } | undefined;
      const platform = profilePlatform(existing.provider, agentRow?.adapterType);

      let cmd = 'codex';
      let args: string[] = ['login'];
      let envKey = 'CODEX_HOME';
      let envValue = resolvedDir;
      if (platform === 'antigravity' || platform === 'anti-gravity') {
        cmd = 'agy';
        args = ['login'];
        envKey = 'ANTIGRAVITY_CONFIG_DIR';
        envValue = join(resolvedDir, '.gemini', 'antigravity-cli');
      } else if (platform === 'claude') {
        cmd = 'claude';
        args = ['login'];
        envKey = 'CLAUDE_CONFIG_DIR';
      } else if (platform === 'gemini') {
        cmd = 'gemini';
        args = [];
        envKey = 'GEMINI_CLI_HOME';
      } else if (platform === 'workbuddy') {
        cmd = 'workbuddy';
        args = ['login'];
        envKey = 'WORKBUDDY_HOME';
      } else if (platform === 'trae') {
        cmd = 'traecli';
        args = ['login'];
        envKey = 'HOME';
      }

      const resolvedCmd = resolveBinPath(cmd, process.env);
      const isWin = process.platform === 'win32';
      const quotedCmd = /[\\\s/]/.test(resolvedCmd) ? `& '${resolvedCmd.replace(/'/g, "''")}'` : resolvedCmd;
      const cliCall = args.length ? `${isWin ? quotedCmd : resolvedCmd} ${args.join(' ')}` : (isWin ? quotedCmd : resolvedCmd);
      const fallbackCommand = isWin
        ? `$env:${envKey}='${envValue.replace(/'/g, "''")}'; ${cliCall}`
        : `${envKey}='${envValue.replace(/'/g, "'\\''")}' ${cliCall}`;

      const prev = activeLoginProcesses.get(id);
      if (prev && !prev.killed) {
        try { prev.kill(); } catch { /* ignore */ }
      }

      let authUrl: string | null = null;
      let userCode: string | null = null;
      let spawnError: string | null = null;
      let exitedEarly = false;

      const useShell = isWin && /\.(cmd|bat)$/i.test(resolvedCmd);
      const isAntigravity = platform === 'antigravity' || platform === 'anti-gravity';
      const childEnv: NodeJS.ProcessEnv = isAntigravity
        ? { ...process.env }
        : { ...process.env, [envKey]: envValue };
      const child = spawn(resolvedCmd, args, {
        cwd: resolvedDir,
        env: childEnv,
        shell: useShell,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      activeLoginProcesses.set(id, child);
      const cleanupTimer = setTimeout(() => {
        if (activeLoginProcesses.get(id) === child) activeLoginProcesses.delete(id);
        if (!child.killed) {
          try { child.kill(); } catch { /* ignore */ }
        }
      }, 10 * 60_000);
      cleanupTimer.unref?.();

      const inspectChunk = (chunk: Buffer | string) => {
        const text = String(chunk);
        if (!authUrl) {
          const urls = text.match(/https?:\/\/[^\s"'<>)\]]+/gi) ?? [];
          for (const rawUrl of urls) {
            const cleaned = rawUrl.replace(/[.,;]+$/, '');
            // 跳过本地 OAuth 回调监听地址（如 codex login 的 http://localhost:1455），避免误开 Not Found 页面。
            if (/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(:\d+)?(\/|$)/i.test(cleaned)) {
              continue;
            }
            authUrl = cleaned;
            break;
          }
        }
        if (!userCode) {
          const codeMatch = text.match(/\b([A-Z0-9]{4}-[A-Z0-9]{4,5})\b/);
          if (codeMatch) userCode = codeMatch[1]!;
        }
      };
      child.stdout?.on('data', inspectChunk);
      child.stderr?.on('data', inspectChunk);
      child.on('error', (err) => {
        spawnError = err.message;
        exitedEarly = true;
      });
      child.on('exit', (code) => {
        clearTimeout(cleanupTimer);
        if (activeLoginProcesses.get(id) === child) activeLoginProcesses.delete(id);
        exitedEarly = true;
        if (isAntigravity && code === 0) {
          void snapshotCurrentAntigravityAccount(resolvedDir)
            .then(() => clearProfileUsageCache(undefined, deps.profilesRoot()))
            .catch(() => {});
        } else if (code === 0) {
          clearProfileUsageCache(id, deps.profilesRoot());
        }
      });

      await new Promise<void>((resolveWait) => {
        const deadline = setTimeout(resolveWait, 2_500);
        const poll = setInterval(() => {
          if (authUrl || spawnError || exitedEarly) {
            clearTimeout(deadline);
            clearInterval(poll);
            resolveWait();
          }
        }, 120);
        deadline.unref?.();
        poll.unref?.();
      });

      if (spawnError) {
        return reply.send({
          ok: false,
          launched: false,
          resolvedDir,
          command: fallbackCommand,
          message: `未找到本机 ${cmd} 命令（${spawnError}），请先安装 CLI 或复制下方终端命令手动登录。`,
        });
      }

      return reply.send({
        ok: true,
        launched: true,
        resolvedDir,
        command: fallbackCommand,
        authUrl,
        userCode,
        message: authUrl
          ? '已启动本地 OAuth 登录，请点击下方按钮在浏览器完成登录（登录态将自动写入隔离目录）。'
          : '已在本机拉起网页登录，如浏览器未自动弹出，请稍候或使用下方终端命令完成登录。',
      });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post('/api/account-profiles/:id/antigravity/save', async (request, reply) => {
    try {
      const { id } = IdParamsSchema.parse(request.params);
      const existing = profiles().get(id);
      authorize(request, existing.teamId, 'settings.update');
      const init = profiles().initDirectory(id);
      const meta = await snapshotCurrentAntigravityAccount(init.profileDir);
      clearProfileUsageCache(undefined, deps.profilesRoot());
      return reply.send({ ok: true, ...meta });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post('/api/account-profiles/:id/antigravity/activate', async (request, reply) => {
    try {
      const { id } = IdParamsSchema.parse(request.params);
      const existing = profiles().get(id);
      authorize(request, existing.teamId, 'settings.update');
      const init = profiles().initDirectory(id);
      const meta = await activateAntigravityAccount(init.profileDir);
      clearProfileUsageCache(undefined, deps.profilesRoot());
      return reply.send({ ok: true, ...meta });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post('/api/account-profiles/:id/directory/init', (request, reply) => {
    try {
      const { id } = IdParamsSchema.parse(request.params);
      const existing = profiles().get(id);
      authorize(request, existing.teamId, 'settings.update');
      EmptyBodySchema.parse(request.body ?? {});
      return reply.send(profiles().initDirectory(id));
    } catch (error) {
      return sendError(reply, error);
    }
  });

  // ---------------- Account Relay Events ----------------
  //
  // TAN-11217：接力事件读取。事实来源是 automation_patrol_log 中 action 以
  // 「账号接力」开头的条目，detail 为脱敏 JSON（字段约定见
  // apps/web/src/features/accounts/relay-events.ts）。这里只做只读投影与脱敏，
  // 不引入任何凭据字段；尚未产生接力事件时返回空数组。
  app.get('/api/account-relay-events', (request, reply) => {
    try {
      const desktop = isDesktop(request);
      const query = RelayEventQuerySchema.parse(request.query ?? {});
      const teamId = desktop ? query.teamId : scopedTeam(request, query.teamId);
      if (teamId) authorize(request, teamId, 'team.read');
      const clauses = ["l.action LIKE '账号接力%'"];
      const params: Array<string | number> = [];
      if (teamId) {
        clauses.push('l.team_id = ?');
        params.push(teamId);
      }
      if (query.issueId) {
        clauses.push('l.issue_id = ?');
        params.push(query.issueId);
      }
      const limit = query.limit ?? 50;
      const rows = deps.db().sqlite
        .prepare(
          `SELECT l.id, l.team_id AS teamId, l.patrol_id AS patrolId, l.issue_id AS issueId,
                  i.identifier AS issueIdentifier, l.action, l.detail, l.created_at AS createdAt
             FROM automation_patrol_log l
             LEFT JOIN issues i ON i.id = l.issue_id
            WHERE ${clauses.join(' AND ')}
            ORDER BY l.id DESC
            LIMIT ?`,
        )
        .all(...params, limit) as Array<{
        id: number;
        teamId: string;
        patrolId: string | null;
        issueId: string | null;
        issueIdentifier: string | null;
        action: string;
        detail: string;
        createdAt: string;
      }>;
      const visible = desktop ? undefined : deps.visibleTeamIds?.(request);
      const items = (teamId || !visible ? rows : rows.filter((row) => visible.includes(row.teamId))).map(
        (row) => ({ ...row, detail: redactSecrets(row.detail).slice(0, 8000) }),
      );
      return reply.send({ items });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  // ---------------- Relay Policies ----------------

  app.get('/api/relay-policies', (request, reply) => {
    try {
      const desktop = isDesktop(request);
      const query = PolicyListQuerySchema.parse(request.query ?? {});
      const teamId = desktop ? undefined : scopedTeam(request, query.teamId);
      if (teamId) authorize(request, teamId, 'team.read');
      const visible = desktop ? undefined : deps.visibleTeamIds?.(request);
      let items = policies().list({
        ...(teamId ? { teamId } : {}),
        ...(query.projectId ? { projectId: query.projectId } : {}),
        ...(query.enabled !== undefined ? { enabled: query.enabled } : {}),
      });
      if (!teamId && visible) {
        items = items.filter((item) => item.teamId !== null && visible.includes(item.teamId));
      }
      return reply.send({ items });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post('/api/relay-policies', (request, reply) => {
    try {
      const desktop = isDesktop(request);
      const input = CreateRelayPolicySchema.parse(request.body ?? {});
      const requestedTeam = desktop ? (input.teamId?.trim() || headerTeam(request)) : scopedTeam(request, input.teamId);
      let teamId = requestedTeam;
      if (!teamId && input.projectId) {
        teamId = projectTeamId(deps.db(), input.projectId) ?? undefined;
      }
      // 非本地模式必须能定位到一个可鉴权的团队；桌面/本地模式允许设备级或纯项目策略。
      if (!desktop && !teamId && deps.visibleTeamIds?.(request) !== undefined) {
        throw appError('VALIDATION_ERROR', '接力策略必须绑定团队（提供 teamId 或属于团队的项目）');
      }
      if (!desktop && (requestedTeam || teamId))
        authorize(request, teamId ?? requestedTeam ?? '', 'settings.update');
      const created = policies().create(
        { ...input, ...(teamId ? { teamId } : {}) },
        { allowCrossTeamCandidates: desktop },
      );
      return reply.status(201).send(created);
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.get('/api/relay-policies/:id', (request, reply) => {
    try {
      const { id } = IdParamsSchema.parse(request.params);
      const policy = policies().get(id);
      authorizePolicy(request, policy, 'team.read');
      return reply.send(policy);
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.patch('/api/relay-policies/:id', (request, reply) => {
    try {
      const desktop = isDesktop(request);
      const { id } = IdParamsSchema.parse(request.params);
      const existing = policies().get(id);
      authorizePolicy(request, existing, 'settings.update');
      return reply.send(
        policies().update(id, request.body ?? {}, { allowCrossTeamCandidates: desktop }),
      );
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.delete('/api/relay-policies/:id', (request, reply) => {
    try {
      const { id } = IdParamsSchema.parse(request.params);
      const existing = policies().get(id);
      authorizePolicy(request, existing, 'settings.update');
      policies().remove(id);
      return reply.send({ ok: true, id });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post('/api/relay-policies/:id/enable', (request, reply) => {
    try {
      const { id } = IdParamsSchema.parse(request.params);
      const existing = policies().get(id);
      authorizePolicy(request, existing, 'settings.update');
      return reply.send(policies().setEnabled(id, { enabled: true }));
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post('/api/relay-policies/:id/disable', (request, reply) => {
    try {
      const { id } = IdParamsSchema.parse(request.params);
      const existing = policies().get(id);
      authorizePolicy(request, existing, 'settings.update');
      return reply.send(policies().setEnabled(id, { enabled: false }));
    } catch (error) {
      return sendError(reply, error);
    }
  });
}
