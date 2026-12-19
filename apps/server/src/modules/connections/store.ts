import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import type { DbHandle } from '../../db/client.ts';
import { modelConnections, type ModelConnectionRow } from '../../db/schema.ts';

export type ConnectionScope = 'personal' | 'team';
/** TAN-11053：ollama/lmstudio 走 OpenAI 兼容协议，独立协议名用于端点默认值与能力说明。 */
export type ConnectionProtocol =
  | 'openai-compatible'
  | 'anthropic'
  | 'google'
  | 'dashscope'
  | 'ollama'
  | 'lmstudio';
export type ConnectionProbeStatus = 'untested' | 'ok' | 'error';

export interface ConnectionProbeView {
  status: ConnectionProbeStatus;
  latencyMs: number | null;
  model: string | null;
  error: string | null;
  probedAt: string | null;
}

/** 不含凭据的连接记录；明文/密文只存在于 vault。 */
export interface ConnectionRecord {
  id: string;
  name: string;
  scope: ConnectionScope;
  ownerKey: string;
  teamId: string | null;
  protocol: ConnectionProtocol;
  baseUrl: string;
  /** 非空时该连接的回环地址属于此设备，必须经设备隧道访问。 */
  deviceId: string | null;
  credentialRef: string;
  modelAliases: Record<string, string>;
  probe: ConnectionProbeView;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
  version: number;
}

export interface ConnectionInsert {
  id: string;
  name: string;
  scope: ConnectionScope;
  ownerKey: string;
  teamId: string | null;
  protocol: ConnectionProtocol;
  baseUrl: string;
  deviceId?: string | null;
  credentialRef: string;
  modelAliases: Record<string, string>;
  createdAt: string;
  updatedAt: string;
}

export interface ConnectionPatch {
  name?: string;
  baseUrl?: string;
  protocol?: ConnectionProtocol;
  deviceId?: string | null;
  modelAliases?: Record<string, string>;
  enabled?: boolean;
}

function parseAliases(raw: string): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value === 'string') out[key] = value;
    }
    return out;
  } catch {
    return {};
  }
}

export function toConnectionRecord(row: ModelConnectionRow): ConnectionRecord {
  return {
    id: row.id,
    name: row.name,
    scope: row.scope as ConnectionScope,
    ownerKey: row.ownerKey,
    teamId: row.teamId ?? null,
    protocol: row.protocol as ConnectionProtocol,
    baseUrl: row.baseUrl,
    deviceId: row.deviceId ?? null,
    credentialRef: row.credentialRef,
    modelAliases: parseAliases(row.modelAliases),
    probe: {
      status: row.probeStatus as ConnectionProbeStatus,
      latencyMs: row.probeLatencyMs ?? null,
      model: row.probeModel ?? null,
      error: row.probeError ?? null,
      probedAt: row.probedAt ?? null,
    },
    enabled: row.enabled,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    version: row.version,
  };
}

export class ModelConnectionStore {
  private readonly handle: DbHandle;

  constructor(handle: DbHandle) {
    this.handle = handle;
  }

  list(ownerKeys: readonly string[]): ConnectionRecord[] {
    if (ownerKeys.length === 0) return [];
    return this.handle.db
      .select()
      .from(modelConnections)
      .where(inArray(modelConnections.ownerKey, [...ownerKeys]))
      .orderBy(desc(modelConnections.createdAt))
      .all()
      .map(toConnectionRecord);
  }

  findById(id: string): ConnectionRecord | undefined {
    const row = this.handle.db
      .select()
      .from(modelConnections)
      .where(eq(modelConnections.id, id))
      .get();
    return row ? toConnectionRecord(row) : undefined;
  }

  get(ownerKey: string, id: string): ConnectionRecord | undefined {
    const row = this.handle.db
      .select()
      .from(modelConnections)
      .where(and(eq(modelConnections.ownerKey, ownerKey), eq(modelConnections.id, id)))
      .get();
    return row ? toConnectionRecord(row) : undefined;
  }

  insert(input: ConnectionInsert): ConnectionRecord {
    this.handle.db
      .insert(modelConnections)
      .values({
        ...input,
        scope: input.scope,
        modelAliases: JSON.stringify(input.modelAliases),
        probeStatus: 'untested',
        enabled: true,
        version: 1,
      })
      .run();
    return this.findById(input.id) as ConnectionRecord;
  }

  patch(ownerKey: string, id: string, patch: ConnectionPatch, now: string): ConnectionRecord {
    const { modelAliases, ...rest } = patch;
    this.handle.db
      .update(modelConnections)
      .set({
        ...rest,
        ...(modelAliases ? { modelAliases: JSON.stringify(modelAliases) } : {}),
        updatedAt: now,
        version: sql`${modelConnections.version} + 1`,
      })
      .where(and(eq(modelConnections.ownerKey, ownerKey), eq(modelConnections.id, id)))
      .run();
    return this.get(ownerKey, id) as ConnectionRecord;
  }

  setProbe(
    ownerKey: string,
    id: string,
    probe: ConnectionProbeView,
    now: string,
  ): ConnectionRecord {
    this.handle.db
      .update(modelConnections)
      .set({
        probeStatus: probe.status,
        probeLatencyMs: probe.latencyMs,
        probeModel: probe.model,
        probeError: probe.error,
        probedAt: now,
        updatedAt: now,
        version: sql`${modelConnections.version} + 1`,
      })
      .where(and(eq(modelConnections.ownerKey, ownerKey), eq(modelConnections.id, id)))
      .run();
    return this.get(ownerKey, id) as ConnectionRecord;
  }

  remove(ownerKey: string, id: string): void {
    this.handle.db
      .delete(modelConnections)
      .where(and(eq(modelConnections.ownerKey, ownerKey), eq(modelConnections.id, id)))
      .run();
  }
}
