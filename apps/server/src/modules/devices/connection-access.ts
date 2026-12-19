/**
 * TAN-11053 返修：设备归属、设备隔离与授权。
 *
 * 原则：
 * - 设备身份只能由服务端从可信凭证推导，绝不信任请求体/普通头自称的 deviceId；
 * - 绑定设备的连接只能由该设备发起的请求使用；服务端不会把云 Worker 的
 *   localhost 当成自己（或另一个 Daxe 服务）的 localhost 去请求；
 * - 团队/个人作用域同时校验，避免借别人的设备访问别人的本地模型。
 */

import type { FastifyRequest } from 'fastify';
import { appError } from '../../http/errors.ts';
import type { DbHandle } from '../../db/client.ts';
import { actorIdFromRequest, type AuthzRoutesDeps } from '../authz/routes.ts';
import { resolveRole } from '../authz/policy.ts';
import type { DeviceService, DeviceView } from './service.ts';

export type RequestDeviceSource = 'device-token' | 'worker-key' | 'user-jwt' | 'local-token';

export interface RequestDeviceContext {
  deviceId: string;
  source: RequestDeviceSource;
  ownerId: string | null;
  teamId: string | null;
}

export interface DeviceAccessDeps {
  db: () => DbHandle;
  auth: AuthzRoutesDeps['auth'];
  devices: () => DeviceService;
  localTokenAuthorized?: (request: FastifyRequest) => boolean;
  /** 从 Authorization: Bearer daxe_agent_... 解析 Worker 身份；由 app 注入真实实现。 */
  workerIdentity?: (request: FastifyRequest) => { id: string; teamId: string } | null;
}

function header(request: FastifyRequest, name: string): string | null {
  const value = request.headers[name];
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function jwtActor(request: FastifyRequest, deps: DeviceAccessDeps): string | null {
  try {
    return actorIdFromRequest(request, deps.auth);
  } catch {
    return null;
  }
}

/** 从 Worker 密钥找到其注册设备；注册记录是 agent↔device↔team 的唯一可信映射。 */
function deviceForWorker(request: FastifyRequest, deps: DeviceAccessDeps): RequestDeviceContext | null {
  if (!deps.workerIdentity) return null;
  const identity = deps.workerIdentity(request);
  if (!identity) return null;
  const row = deps
    .db()
    .sqlite.prepare(
      `SELECT device_id AS deviceId FROM agent_worker_registrations
       WHERE agent_id = ? AND team_id = ? AND status = 'active' AND revoked_at IS NULL
       ORDER BY last_heartbeat_at DESC LIMIT 1`,
    )
    .get(identity.id, identity.teamId) as { deviceId: string } | undefined;
  const deviceId =
    row?.deviceId ??
    (
      deps.db().sqlite
        .prepare('SELECT device_id AS deviceId FROM agents WHERE id = ? AND team_id = ?')
        .get(identity.id, identity.teamId) as { deviceId: string | null } | undefined
    )?.deviceId;
  if (!deviceId) return null;
  const device = deps.devices().get(deviceId);
  if (!device || device.status === 'revoked' || device.teamId !== identity.teamId) return null;
  return { deviceId, source: 'worker-key', ownerId: device.ownerId, teamId: device.teamId };
}

/**
 * 解析发起请求的设备。优先级：设备 token > Worker 密钥 > JWT + 设备头 > 本地 token + 设备头。
 * 任何一步校验失败都返回 null（不抛错），由调用方按连接是否绑定设备决定拒绝或放行。
 */
export function resolveRequestDevice(
  request: FastifyRequest,
  deps: DeviceAccessDeps,
): RequestDeviceContext | null {
  const deviceToken = header(request, 'x-daex-device-token');
  if (deviceToken) {
    const device = deps.devices().authenticate(deviceToken);
    if (!device || device.status === 'revoked') return null;
    return {
      deviceId: device.id,
      source: 'device-token',
      ownerId: device.ownerId,
      teamId: device.teamId,
    };
  }

  const worker = deviceForWorker(request, deps);
  if (worker) return worker;

  const requested = header(request, 'x-daex-device-id');
  if (!requested) return null;
  const actor = jwtActor(request, deps);
  if (actor) {
    const team = header(request, 'x-daex-team');
    // 团队设备：必须真实成员；个人设备：必须 owner 命中。绝不按请求体里的 owner 放行。
    const scope = team && resolveRole(deps.db(), team, actor) ? { teamId: team } : { ownerId: actor };
    const device = deps.devices().get(requested, scope);
    if (!device || device.status === 'revoked') return null;
    return { deviceId: device.id, source: 'user-jwt', ownerId: device.ownerId, teamId: device.teamId };
  }

  // 只有已验证的控制台静态凭据可以在没有 JWT 时指定设备。
  if (!deps.localTokenAuthorized?.(request)) return null;
  const device = deps.devices().get(requested);
  if (!device || device.status === 'revoked') return null;
  return { deviceId: device.id, source: 'local-token', ownerId: device.ownerId, teamId: device.teamId };
}

/** 连接请求必须来自其绑定设备；未绑定的连接保持旧行为。 */
export function assertConnectionDevice(
  connection: { deviceId?: string | null; name?: string },
  context: RequestDeviceContext | null,
): void {
  if (!connection.deviceId) return;
  if (!context || context.deviceId !== connection.deviceId) {
    throw appError(
      'FORBIDDEN',
      '该连接绑定了设备，只能由绑定的设备使用；请通过设备凭证发起请求',
    );
  }
}

/** 建立/修改绑定时校验：设备必须在调用者的个人/团队作用域内且未吊销。 */
export function assertDeviceOwnership(
  device: DeviceView,
  params: { actorId: string | null; teamId: string | null; scope: 'personal' | 'team' },
): void {
  if (device.status === 'revoked') throw appError('FORBIDDEN', '设备已吊销，不能绑定模型连接');
  if (params.scope === 'team') {
    if (!params.teamId || device.teamId !== params.teamId) {
      throw appError('FORBIDDEN', '设备不属于该团队，不能绑定团队连接');
    }
    return;
  }
  if (!params.actorId || device.ownerId !== params.actorId) {
    throw appError('FORBIDDEN', '设备不属于当前用户，不能绑定个人连接');
  }
}
