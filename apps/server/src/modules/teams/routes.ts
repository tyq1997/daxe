import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { ROLES } from './roles.ts';
import { TeamError, type TeamsService } from './service.ts';
import type { TeamHierarchyService } from './hierarchy.ts';

const InviteSchema = z
  .object({ email: z.string().trim().min(3).max(320), role: z.enum(ROLES).optional() })
  .strict();
const AcceptSchema = z.object({ token: z.string().trim().min(10).max(200) }).strict();
const RoleSchema = z.object({ role: z.enum(ROLES) }).strict();
const TransferSchema = z.object({ userId: z.string().trim().min(1).max(128) }).strict();
const SettingsSchema = z.object({ triageEnabled: z.boolean() }).strict();
const RenameTeamSchema = z.object({ name: z.string().trim().min(1).max(120) }).strict();
const CreateTeamSchema = z
  .object({ name: z.string().trim().min(1).max(120), key: z.string().trim().min(2).max(10) })
  .strict();
/** TAN-11005：父团队可置空（null = 升为根团队）；继承开关缺省时沿用当前值。 */
const ParentSchema = z
  .object({
    parentTeamId: z.string().trim().min(1).max(128).nullable(),
    inheritStates: z.boolean().optional(),
    inheritCycles: z.boolean().optional(),
    inheritLabels: z.boolean().optional(),
  })
  .strict();
const InheritanceSchema = z
  .object({
    inheritStates: z.boolean().optional(),
    inheritCycles: z.boolean().optional(),
    inheritLabels: z.boolean().optional(),
  })
  .strict();

/**
 * 当前操作者（TAN-9889 返工）：**只信任 M7-1 access token**。
 *
 * - 从 Authorization: Bearer <access token> 取；
 * - 交给 AuthService.me() 校验签名/会话/归属，返回真实 user id；
 * - 明确忽略 x-daex-user（客户端可伪造），防止冒充 owner 操作他人团队。
 */
function bearerRaw(request: FastifyRequest): string {
  const header = request.headers.authorization;
  const value = Array.isArray(header) ? header[0] : header;
  const match = /^Bearer\s+(.+)$/i.exec(String(value ?? '').trim());
  return match?.[1] ?? '';
}

function bearerOf(request: FastifyRequest): string {
  const token = bearerRaw(request);
  if (!token) throw new TeamError('UNAUTHORIZED', '需要登录', 401);
  return token;
}

/**
 * 宽松取 token：无 Bearer 时返回空串，交给 authenticate 决定（本地模式回退 local-user）。
 * 仅用于团队列表与创建，支持桌面本地模式免登录使用。
 */
function bearerOfLoose(request: FastifyRequest): string {
  return bearerRaw(request);
}

function fail(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof TeamError) {
    return reply.status(error.status).send({ error: { code: error.code, message: error.message } });
  }
  if (error instanceof z.ZodError) {
    return reply.status(400).send({
      error: {
        code: 'VALIDATION_ERROR',
        message: error.issues.map((issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`).join('; '),
      },
    });
  }
  return reply.status(400).send({ error: { code: 'VALIDATION_ERROR', message: (error as Error).message } });
}

/** 团队、成员、角色与邀请（TAN-9889 / M7-2）。 */
export function registerTeamRoutes(
  app: FastifyInstance,
  deps: {
    service: () => TeamsService;
    /** TAN-11005：团队层级与设置继承。 */
    hierarchy?: () => TeamHierarchyService;
    authenticate: (accessToken: string, request?: FastifyRequest) => string;
    /** 邀请邮件（可选；未注入时仅日志）。 */
    mailer?: () => { sendTeamInvite?: (mail: { to: string; teamName: string; role: string; invitedBy: string; token: string; expiresAt: string }) => Promise<void> } | undefined;
    /** 生产环境不在响应里返回 token（只走邮件）。 */
    isProduction?: () => boolean;
  },
): void {
  app.post('/api/teams', async (request, reply) => {
    try {
      const input = CreateTeamSchema.parse(request.body ?? {});
      const actorId = deps.authenticate(bearerOfLoose(request), request);
      return reply.status(201).send(deps.service().createTeam(actorId, input));
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get('/api/teams', async (request, reply) => {
    try {
      const actorId = deps.authenticate(bearerOfLoose(request), request);
      return reply.send({ items: deps.service().listTeams(actorId) });
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.patch('/api/teams/:id', async (request, reply) => {
    try {
      const { id } = request.params as { id: string };
      const actorId = deps.authenticate(bearerOfLoose(request), request);
      const { name } = RenameTeamSchema.parse(request.body ?? {});
      return reply.send(deps.service().renameTeam(id, actorId, name));
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.delete('/api/teams/:id', async (request, reply) => {
    try {
      const { id } = request.params as { id: string };
      const actorId = deps.authenticate(bearerOfLoose(request), request);
      return reply.send(deps.service().deleteTeam(id, actorId));
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get('/api/teams/:id/members', async (request, reply) => {
    try {
      const teamId = (request.params as { id: string }).id;
      return reply.send({ items: deps.service().listMembers(teamId, deps.authenticate(bearerOf(request))) });
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post('/api/teams/:id/invites', async (request, reply) => {
    try {
      const teamId = (request.params as { id: string }).id;
      const input = InviteSchema.parse(request.body ?? {});
      const actorId = deps.authenticate(bearerOf(request));
      const result = deps.service().createInvite(teamId, actorId, input);
      const mailer = deps.mailer?.();
      if (mailer?.sendTeamInvite) {
        await mailer.sendTeamInvite({
          to: result.invite.email,
          teamName: teamId,
          role: result.invite.role,
          invitedBy: actorId,
          token: result.token,
          expiresAt: result.invite.expiresAt,
        });
      }
      // 生产：token 只通过邮件发送，绝不在 API 响应里返回给调用方；
      // 非生产保留 token 便于本地/自动化测试。
      const body = deps.isProduction?.()
        ? { invite: result.invite }
        : result;
      return reply.status(201).send(body);
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get('/api/teams/:id/invites', async (request, reply) => {
    try {
      const teamId = (request.params as { id: string }).id;
      return reply.send({ items: deps.service().listInvites(teamId, deps.authenticate(bearerOf(request))) });
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post('/api/teams/:id/invites/:inviteId/revoke', async (request, reply) => {
    try {
      const { id, inviteId } = request.params as { id: string; inviteId: string };
      return reply.send({ invite: deps.service().revokeInvite(id, deps.authenticate(bearerOf(request)), inviteId) });
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post('/api/teams/invites/accept', async (request, reply) => {
    try {
      const { token } = AcceptSchema.parse(request.body ?? {});
      return reply.send(deps.service().acceptInvite(token, deps.authenticate(bearerOf(request))));
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.delete('/api/teams/:id/members/:userId', async (request, reply) => {
    try {
      const { id, userId } = request.params as { id: string; userId: string };
      return reply.send(deps.service().removeMember(id, deps.authenticate(bearerOf(request)), userId));
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.patch('/api/teams/:id/members/:userId', async (request, reply) => {
    try {
      const { id, userId } = request.params as { id: string; userId: string };
      const { role } = RoleSchema.parse(request.body ?? {});
      return reply.send({ member: deps.service().updateRole(id, deps.authenticate(bearerOf(request)), userId, role) });
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.post('/api/teams/:id/transfer-owner', async (request, reply) => {
    try {
      const teamId = (request.params as { id: string }).id;
      const { userId } = TransferSchema.parse(request.body ?? {});
      return reply.send(deps.service().transferOwnership(teamId, deps.authenticate(bearerOf(request)), userId));
    } catch (error) {
      return fail(reply, error);
    }
  });

  /** TAN-11021：团队分诊开关（settings.update：owner/admin）。 */
  app.patch('/api/teams/:id/settings', async (request, reply) => {
    try {
      const teamId = (request.params as { id: string }).id;
      const input = SettingsSchema.parse(request.body ?? {});
      return reply.send(
        deps.service().updateSettings(teamId, deps.authenticate(bearerOf(request)), input),
      );
    } catch (error) {
      return fail(reply, error);
    }
  });

  app.get('/api/teams/:id/audit', async (request, reply) => {
    try {
      const teamId = (request.params as { id: string }).id;
      const limit = Number((request.query as { limit?: string }).limit ?? 50);
      return reply.send({ items: deps.service().recentAudit(teamId, deps.authenticate(bearerOf(request)), limit) });
    } catch (error) {
      return fail(reply, error);
    }
  });

  // ---- TAN-11005：子团队 / 父团队 / 设置继承 ----

  /** 层级视图：父子、祖先链、子团队、按领域的设置来源、可挂靠候选。 */
  app.get('/api/teams/:id/hierarchy', async (request, reply) => {
    try {
      const teamId = (request.params as { id: string }).id;
      const actorId = deps.authenticate(bearerOf(request));
      const hierarchy = deps.hierarchy?.();
      if (!hierarchy) throw new TeamError('NOT_FOUND', '团队层级服务未启用', 501);
      return reply.send(hierarchy.get(teamId, actorId));
    } catch (error) {
      return fail(reply, error);
    }
  });

  /** 设置/清除父团队：settings.update + 父团队成员 + 不成环 + 不超深。 */
  app.put('/api/teams/:id/parent', async (request, reply) => {
    try {
      const teamId = (request.params as { id: string }).id;
      const input = ParentSchema.parse(request.body ?? {});
      const actorId = deps.authenticate(bearerOf(request));
      const hierarchy = deps.hierarchy?.();
      if (!hierarchy) throw new TeamError('NOT_FOUND', '团队层级服务未启用', 501);
      return reply.send(hierarchy.setParent(teamId, actorId, input));
    } catch (error) {
      return fail(reply, error);
    }
  });

  /** 只改继承开关（不动层级）。 */
  app.patch('/api/teams/:id/inheritance', async (request, reply) => {
    try {
      const teamId = (request.params as { id: string }).id;
      const input = InheritanceSchema.parse(request.body ?? {});
      const actorId = deps.authenticate(bearerOf(request));
      const hierarchy = deps.hierarchy?.();
      if (!hierarchy) throw new TeamError('NOT_FOUND', '团队层级服务未启用', 501);
      return reply.send(hierarchy.setInheritance(teamId, actorId, input));
    } catch (error) {
      return fail(reply, error);
    }
  });
}