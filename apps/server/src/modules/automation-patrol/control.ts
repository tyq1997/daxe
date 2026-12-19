import { randomUUID } from 'node:crypto';
import type { DbHandle } from '../../db/client.ts';
import { appError } from '../../http/errors.ts';
import type { PatrolConfig, Settings } from './contracts.ts';

export const COMMAND_TYPES = ['start', 'pause', 'resume'] as const;
export type CommandType = (typeof COMMAND_TYPES)[number];

export const COMMAND_STATUSES = [
  'submitted',
  'waiting_computer',
  'claimed',
  'applied',
  'superseded',
  'failed',
] as const;
export type CommandStatus = (typeof COMMAND_STATUSES)[number];

export type LeaseState = 'active' | 'released' | 'expired';
export type ControlState = 'unconfigured' | 'paused' | 'waiting_computer' | 'starting' | 'running';

interface CommandRow {
  seq: number;
  team_id: string;
  patrol_id: string;
  command_id: string;
  kind: string;
  status: string;
  actor_id: string;
  base_version: number;
  result_version: number;
  noop: number;
  payload: string;
  detail: string | null;
  lease_id: string | null;
  created_at: string;
  updated_at: string;
  claimed_at: string | null;
  applied_at: string | null;
}

interface LeaseRow {
  team_id: string;
  patrol_id: string;
  lease_id: string;
  device_id: string;
  state: string;
  acquired_at: string;
  heartbeat_at: string;
  expires_at: string;
  released_at: string | null;
  updated_at: string;
}

export type CommandView = {
  commandId: string;
  seq: number;
  type: CommandType;
  status: CommandStatus;
  actorId: string;
  baseVersion: number;
  version: number;
  noop: boolean;
  leaseId?: string;
  detail?: string;
  createdAt: string;
  updatedAt: string;
  claimedAt?: string;
  appliedAt?: string;
};

export type LeaseView = {
  leaseId: string;
  deviceId: string;
  deviceName: string | null;
  state: LeaseState;
  acquiredAt: string;
  heartbeatAt: string;
  expiresAt: string;
  releasedAt?: string;
};

export type ConfigView = {
  id: string;
  teamId: string;
  name: string;
  version: number;
  enabled: boolean;
  nextAt: number;
  intervalMinutes: number | null;
  deviceId: string | null;
  scope: {
    projects: string[] | null;
    milestoneIds: string[] | null;
    issueIds: string[] | null;
  };
  settings: Settings;
};

export type ControlSnapshot = {
  /** TAN-11189：控制面始终以轮巡 id 为准，团队 id 只做权限与审计。 */
  patrolId: string;
  teamId: string;
  version: number;
  state: ControlState;
  waitingForComputer: boolean;
  config: ConfigView | null;
  lease: LeaseView | null;
  commands: CommandView[];
  latestCommand: CommandView | null;
  hasMoreCommands: boolean;
};

export type CommandResult = {
  command: CommandView;
  replayed: boolean;
  noop: boolean;
  changed: boolean;
  snapshot: ControlSnapshot;
};

export interface PatrolControlDeps {
  db: DbHandle;
  now: () => Date;
  config: (teamId: string) => PatrolConfig | null;
  save: (teamId: string, actorId: string, settings: Settings, expectedVersion?: number) => PatrolConfig;
  setEnabled: (teamId: string, actorId: string, enabled: boolean) => {
    settings: Settings;
    changed: boolean;
    version: number;
  };
  record: (teamId: string, action: string, detail: string) => void;
  /** Default 90 seconds; the PC renews with a heartbeat before this expires. */
  leaseTtlMs?: number;
}

const defaultLeaseTtlMs = 90_000;
const minimumLeaseTtlMs = 10_000;
const maximumLeaseTtlMs = 15 * 60_000;
const commandPageSize = 50;

const commandActions: Record<CommandType, string> = {
  start: '\u542f\u52a8\u8f6e\u5de1',
  pause: '\u6682\u505c\u8f6e\u5de1',
  resume: '\u6062\u590d\u8f6e\u5de1',
};

const leaseActions = {
  claimed: '\u9886\u53d6\u6267\u884c\u79df\u7ea6',
  renewed: '\u7eed\u7b7e\u6267\u884c\u79df\u7ea6',
  released: '\u91ca\u653e\u6267\u884c\u79df\u7ea6',
  expired: '\u6267\u884c\u79df\u7ea6\u5df2\u8fc7\u671f',
} as const;

function conflict(message: string, details?: unknown) {
  return appError('CONFLICT', message, details);
}

function positive(value: number | undefined, fallback: number, min: number, max: number) {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

/**
 * AND-20 control plane: versioned config, idempotent start/pause/resume commands and
 * a single active execution lease per patrol team.
 *
 * The command row is the durable queue and the audit record. Config changes are
 * applied before the command is inserted so the PC can always compare
 * `command.version` with the config version it observes.
 */
export class PatrolControl {
  private readonly deps: PatrolControlDeps;
  private readonly leaseTtlMs: number;

  constructor(deps: PatrolControlDeps) {
    this.deps = deps;
    this.leaseTtlMs = positive(deps.leaseTtlMs, defaultLeaseTtlMs, minimumLeaseTtlMs, maximumLeaseTtlMs);
  }

  private get sqlite() {
    return this.deps.db.sqlite;
  }

  private iso(ms = this.deps.now().getTime()) {
    return new Date(ms).toISOString();
  }

  configView(config: PatrolConfig | null): ConfigView | null {
    if (!config) return null;
    return {
      id: config.id,
      teamId: config.teamId,
      name: config.name,
      version: config.version,
      enabled: config.settings.enabled,
      nextAt: config.nextAt,
      intervalMinutes: config.settings.intervalMinutes ?? null,
      deviceId: config.settings.deviceId ?? null,
      scope: {
        projects: config.settings.projects,
        milestoneIds: config.settings.milestoneIds ?? null,
        issueIds: config.settings.issueIds ?? null,
      },
      settings: config.settings,
    };
  }

  private commandView(row: CommandRow): CommandView {
    return {
      commandId: row.command_id,
      seq: row.seq,
      type: row.kind as CommandType,
      status: row.status as CommandStatus,
      actorId: row.actor_id,
      baseVersion: row.base_version,
      version: row.result_version,
      noop: row.noop === 1,
      ...(row.lease_id ? { leaseId: row.lease_id } : {}),
      ...(row.detail ? { detail: row.detail } : {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      ...(row.claimed_at ? { claimedAt: row.claimed_at } : {}),
      ...(row.applied_at ? { appliedAt: row.applied_at } : {}),
    };
  }

  private leaseView(row: LeaseRow): LeaseView {
    const device = this.sqlite.prepare('SELECT name FROM devices WHERE id = ?').get(row.device_id) as
      | { name: string }
      | undefined;
    return {
      leaseId: row.lease_id,
      deviceId: row.device_id,
      deviceName: device?.name ?? null,
      state: row.state as LeaseState,
      acquiredAt: row.acquired_at,
      heartbeatAt: row.heartbeat_at,
      expiresAt: row.expires_at,
      ...(row.released_at ? { releasedAt: row.released_at } : {}),
    };
  }

  private findCommand(patrolId: string, commandId: string): CommandRow | undefined {
    return this.sqlite
      .prepare('SELECT * FROM automation_patrol_commands WHERE patrol_id = ? AND command_id = ?')
      .get(patrolId, commandId) as CommandRow | undefined;
  }

  private latestCommands(patrolId: string, before?: number, limit = commandPageSize) {
    const size = positive(limit, commandPageSize, 1, 100);
    const rows = before === undefined
      ? this.sqlite
          .prepare('SELECT * FROM automation_patrol_commands WHERE patrol_id = ? ORDER BY seq DESC LIMIT ?')
          .all(patrolId, size + 1)
      : this.sqlite
          .prepare('SELECT * FROM automation_patrol_commands WHERE patrol_id = ? AND seq < ? ORDER BY seq DESC LIMIT ?')
          .all(patrolId, before, size + 1);
    const items = (rows as CommandRow[]).slice(0, size).map((row) => this.commandView(row));
    return { items, hasMore: rows.length > size };
  }

  commands(scope: string, before?: number, limit?: number) {
    const config = this.deps.config(scope);
    if (!config) throw appError('NOT_FOUND', 'Patrol config does not exist');
    return this.latestCommands(config.id, before, limit);
  }

  private activeLeaseRow(patrolId: string): LeaseRow | null {
    this.expireLeases(patrolId);
    const row = this.sqlite
      .prepare("SELECT * FROM automation_patrol_leases WHERE patrol_id = ? AND state = 'active'")
      .get(patrolId) as LeaseRow | undefined;
    return row ?? null;
  }

  private activeLease(patrolId: string): LeaseView | null {
    const row = this.activeLeaseRow(patrolId);
    return row ? this.leaseView(row) : null;
  }

  /** AND-21：回传/排障读取当前有效租约，不创建也不续期。 */
  currentLease(scope: string): LeaseView | null {
    const config = this.deps.config(scope);
    return config ? this.activeLease(config.id) : null;
  }

  private expireLeases(patrolId: string) {
    const now = this.deps.now().getTime();
    const rows = this.sqlite
      .prepare("SELECT * FROM automation_patrol_leases WHERE patrol_id = ? AND state = 'active'")
      .all(patrolId) as LeaseRow[];
    for (const row of rows) {
      if (Date.parse(row.expires_at) > now) continue;
      const at = this.iso(now);
      const changed = this.sqlite
        .prepare("UPDATE automation_patrol_leases SET state = 'expired', released_at = ?, updated_at = ? WHERE patrol_id = ? AND lease_id = ? AND state = 'active'")
        .run(at, at, patrolId, row.lease_id).changes;
      if (!changed) continue;
      this.sqlite
        .prepare("UPDATE automation_patrol_commands SET status = 'waiting_computer', lease_id = NULL, updated_at = ? WHERE patrol_id = ? AND lease_id = ? AND status = 'claimed'")
        .run(at, patrolId, row.lease_id);
      this.deps.record(patrolId, leaseActions.expired, `device=${row.device_id} lease=${row.lease_id}`);
    }
  }

  private stateFor(config: PatrolConfig | null, lease: LeaseView | null, commands: CommandView[]): ControlState {
    if (!config) return 'unconfigured';
    if (!config.settings.enabled) return 'paused';
    if (!lease) return 'waiting_computer';
    const waiting = commands.some((command) =>
      (command.type === 'start' || command.type === 'resume') &&
      (command.status === 'submitted' || command.status === 'waiting_computer' || command.status === 'claimed'));
    return waiting ? 'starting' : 'running';
  }

  snapshot(scope: string, limit = commandPageSize): ControlSnapshot {
    const config = this.deps.config(scope);
    const patrolId = config?.id ?? scope;
    const lease = this.activeLease(patrolId);
    const page = this.latestCommands(patrolId, undefined, limit);
    const waitingForComputer = Boolean(config?.settings.enabled && !lease);
    return {
      patrolId,
      teamId: config?.teamId ?? scope,
      version: config?.version ?? 0,
      state: this.stateFor(config, lease, page.items),
      waitingForComputer,
      config: this.configView(config),
      lease,
      commands: page.items,
      latestCommand: page.items[0] ?? null,
      hasMoreCommands: page.hasMore,
    };
  }

  updateConfig(scope: string, actorId: string, settings: Settings, expectedVersion?: number) {
    const current = this.deps.config(scope);
    const currentVersion = current?.version ?? 0;
    if (expectedVersion !== undefined && expectedVersion !== currentVersion) {
      throw conflict('Patrol config version conflict', {
        code: 'VERSION_CONFLICT',
        currentVersion,
        config: this.configView(current),
      });
    }
    const saved = this.deps.save(scope, actorId, settings, expectedVersion);
    return { config: this.configView(saved), changed: !current || JSON.stringify(current.settings) !== JSON.stringify(saved.settings) };
  }

  command(scope: string, actorId: string, input: {
    commandId: string;
    type: CommandType;
    expectedVersion?: number;
  }): CommandResult {
    const config = this.deps.config(scope);
    if (!config) throw appError('NOT_FOUND', 'Patrol config does not exist');
    const patrolId = config.id;
    const payload = JSON.stringify({ type: input.type, expectedVersion: input.expectedVersion ?? null });
    const existing = this.findCommand(patrolId, input.commandId);
    if (existing) {
      if (existing.payload !== payload) {
        throw conflict('Command id was already used with different content', {
          code: 'COMMAND_ID_REUSED',
          command: this.commandView(existing),
        });
      }
      return {
        command: this.commandView(existing),
        replayed: true,
        noop: existing.noop === 1,
        changed: false,
        snapshot: this.snapshot(patrolId),
      };
    }

    if (input.expectedVersion !== undefined && input.expectedVersion !== config.version) {
      throw conflict('Patrol config version conflict', {
        code: 'VERSION_CONFLICT',
        currentVersion: config.version,
        config: this.configView(config),
      });
    }

    const desired = input.type !== 'pause';
    const baseVersion = config.version;
    const noop = desired === config.settings.enabled;
    let status: CommandStatus = 'applied';
    let resultVersion = baseVersion;
    let changed = false;
    let seq = 0;
    const at = this.iso();

    this.sqlite.transaction(() => {
      if (!noop) {
        const result = this.deps.setEnabled(patrolId, actorId, desired);
        changed = result.changed;
        resultVersion = result.version;
        const lease = this.activeLeaseRow(patrolId);
        status = lease ? 'submitted' : 'waiting_computer';
      }
      const run = this.sqlite
        .prepare(`INSERT INTO automation_patrol_commands
          (team_id, patrol_id, command_id, kind, status, actor_id, base_version, result_version, noop, payload, detail,
           lease_id, created_at, updated_at, claimed_at, applied_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, NULL, ?)`)
        .run(config.teamId, patrolId, input.commandId, input.type, status, actorId, baseVersion, resultVersion,
          noop ? 1 : 0, payload, noop ? 'noop' : null, at, at, noop ? at : null);
      seq = Number(run.lastInsertRowid);
      if (input.type === 'pause') {
        this.sqlite
          .prepare(`UPDATE automation_patrol_commands
            SET status = 'superseded', updated_at = ?
            WHERE patrol_id = ? AND seq < ? AND kind IN ('start', 'resume')
              AND status IN ('submitted', 'waiting_computer', 'claimed')`)
          .run(at, patrolId, seq);
      }
    })();

    this.deps.record(patrolId, commandActions[input.type],
      `actor=${actorId} command=${input.commandId} version=${baseVersion}->${resultVersion} status=${status}${noop ? ' noop' : ''}`);
    const command = this.findCommand(patrolId, input.commandId);
    if (!command) throw appError('INTERNAL', 'Command was not persisted');
    return {
      command: this.commandView(command),
      replayed: false,
      noop,
      changed,
      snapshot: this.snapshot(patrolId),
    };
  }

  private claimedCommands(patrolId: string, leaseId: string) {
    const rows = this.sqlite
      .prepare("SELECT * FROM automation_patrol_commands WHERE patrol_id = ? AND lease_id = ? AND status = 'claimed' ORDER BY seq")
      .all(patrolId, leaseId) as CommandRow[];
    return rows.map((row) => this.commandView(row));
  }

  private leaseResponse(patrolId: string, leaseId: string, created: boolean) {
    const config = this.deps.config(patrolId);
    if (!config) throw appError('NOT_FOUND', 'Patrol config does not exist');
    const lease = this.activeLease(patrolId);
    const commands = this.latestCommands(patrolId, undefined, 100);
    return {
      patrolId,
      created,
      lease,
      config: this.configView(config),
      state: this.stateFor(config, lease, commands.items),
      waitingForComputer: Boolean(config.settings.enabled && !lease),
      commands: this.claimedCommands(patrolId, leaseId),
    };
  }

  private claimPending(patrolId: string, leaseId: string, at: string) {
    this.sqlite
      .prepare(`UPDATE automation_patrol_commands
        SET status = 'claimed', lease_id = ?, claimed_at = ?, updated_at = ?
        WHERE patrol_id = ? AND status IN ('submitted', 'waiting_computer')`)
      .run(leaseId, at, at, patrolId);
  }

  claimLease(scope: string, deviceId: string, ttlSeconds?: number) {
    const config = this.deps.config(scope);
    if (!config) throw appError('NOT_FOUND', 'Patrol config does not exist');
    const patrolId = config.id;
    const now = this.deps.now().getTime();
    const ttl = positive(ttlSeconds === undefined ? undefined : ttlSeconds * 1000, this.leaseTtlMs,
      minimumLeaseTtlMs, maximumLeaseTtlMs);
    const current = this.activeLeaseRow(patrolId);
    if (current) {
      if (current.device_id !== deviceId) {
        throw conflict('Patrol execution lease is held by another PC', {
          code: 'LEASE_HELD',
          lease: this.leaseView(current),
        });
      }
      return this.renewLease(patrolId, current.lease_id, deviceId, ttlSeconds);
    }
    if (config.settings.deviceId && config.settings.deviceId !== deviceId) {
      throw appError('FORBIDDEN', 'This patrol is bound to another PC');
    }
    const at = this.iso(now);
    const leaseId = randomUUID();
    const expiresAt = this.iso(now + ttl);
    this.sqlite
      .prepare(`INSERT INTO automation_patrol_leases
        (patrol_id, team_id, lease_id, device_id, state, acquired_at, heartbeat_at, expires_at, released_at, updated_at)
        VALUES (?, ?, ?, ?, 'active', ?, ?, ?, NULL, ?)
        ON CONFLICT(patrol_id) DO UPDATE SET lease_id = excluded.lease_id, device_id = excluded.device_id,
          state = 'active', acquired_at = excluded.acquired_at, heartbeat_at = excluded.heartbeat_at,
          expires_at = excluded.expires_at, released_at = NULL, updated_at = excluded.updated_at`)
      .run(patrolId, config.teamId, leaseId, deviceId, at, at, expiresAt, at);
    this.claimPending(patrolId, leaseId, at);
    this.deps.record(patrolId, leaseActions.claimed, `device=${deviceId} lease=${leaseId} expires=${expiresAt}`);
    return this.leaseResponse(patrolId, leaseId, true);
  }

  private patrolIdOf(scope: string): string {
    const config = this.deps.config(scope);
    if (!config) throw appError('NOT_FOUND', 'Patrol config does not exist');
    return config.id;
  }

  heartbeatLease(scope: string, leaseId: string, deviceId: string, ttlSeconds?: number) {
    const patrolId = this.patrolIdOf(scope);
    const current = this.activeLeaseRow(patrolId);
    if (!current) throw conflict('Patrol execution lease expired', { code: 'LEASE_EXPIRED' });
    if (current.lease_id !== leaseId || current.device_id !== deviceId) {
      throw appError('FORBIDDEN', 'Patrol execution lease does not belong to this PC');
    }
    return this.renewLease(patrolId, leaseId, deviceId, ttlSeconds);
  }

  private renewLease(patrolId: string, leaseId: string, deviceId: string, ttlSeconds?: number) {
    const now = this.deps.now().getTime();
    const ttl = positive(ttlSeconds === undefined ? undefined : ttlSeconds * 1000, this.leaseTtlMs,
      minimumLeaseTtlMs, maximumLeaseTtlMs);
    const at = this.iso(now);
    const expiresAt = this.iso(now + ttl);
    const changed = this.sqlite
      .prepare("UPDATE automation_patrol_leases SET heartbeat_at = ?, expires_at = ?, updated_at = ? WHERE patrol_id = ? AND lease_id = ? AND state = 'active'")
      .run(at, expiresAt, at, patrolId, leaseId).changes;
    if (!changed) throw conflict('Patrol execution lease expired', { code: 'LEASE_EXPIRED' });
    this.claimPending(patrolId, leaseId, at);
    this.deps.record(patrolId, leaseActions.renewed, `device=${deviceId} lease=${leaseId} expires=${expiresAt}`);
    return this.leaseResponse(patrolId, leaseId, false);
  }

  releaseLease(scope: string, leaseId: string, deviceId: string) {
    const patrolId = this.patrolIdOf(scope);
    const row = this.sqlite
      .prepare('SELECT * FROM automation_patrol_leases WHERE patrol_id = ? AND lease_id = ?')
      .get(patrolId, leaseId) as LeaseRow | undefined;
    if (!row) throw appError('NOT_FOUND', 'Patrol execution lease does not exist');
    if (row.device_id !== deviceId) throw appError('FORBIDDEN', 'Patrol execution lease does not belong to this PC');
    if (row.state === 'active') {
      const at = this.iso();
      this.sqlite
        .prepare("UPDATE automation_patrol_leases SET state = 'released', released_at = ?, updated_at = ? WHERE patrol_id = ? AND lease_id = ? AND state = 'active'")
        .run(at, at, patrolId, leaseId);
      this.sqlite
        .prepare("UPDATE automation_patrol_commands SET status = 'waiting_computer', lease_id = NULL, updated_at = ? WHERE patrol_id = ? AND lease_id = ? AND status = 'claimed'")
        .run(at, patrolId, leaseId);
      this.deps.record(patrolId, leaseActions.released, `device=${deviceId} lease=${leaseId}`);
    }
    return this.snapshot(patrolId);
  }

  ackCommand(scope: string, leaseId: string, deviceId: string, commandId: string, input: {
    status: 'applied' | 'failed';
    detail?: string;
  }) {
    const patrolId = this.patrolIdOf(scope);
    const lease = this.activeLeaseRow(patrolId);
    if (!lease) throw conflict('Patrol execution lease expired', { code: 'LEASE_EXPIRED' });
    if (lease.lease_id !== leaseId || lease.device_id !== deviceId) {
      throw appError('FORBIDDEN', 'Patrol execution lease does not belong to this PC');
    }
    const command = this.findCommand(patrolId, commandId);
    if (!command) throw appError('NOT_FOUND', 'Patrol command does not exist');
    if (command.lease_id !== leaseId || command.status !== 'claimed') {
      throw conflict(command.status === 'superseded'
        ? 'Patrol command was superseded by a newer pause'
        : 'Patrol command is not claimed by this lease', {
        code: command.status === 'superseded' ? 'COMMAND_SUPERSEDED' : 'COMMAND_NOT_CLAIMED',
        command: this.commandView(command),
      });
    }
    const at = this.iso();
    if (input.status === 'failed') {
      this.sqlite
        .prepare("UPDATE automation_patrol_commands SET status = 'failed', detail = ?, updated_at = ? WHERE patrol_id = ? AND command_id = ? AND status = 'claimed'")
        .run(input.detail ?? null, at, patrolId, commandId);
      this.deps.record(patrolId, commandActions[command.kind as CommandType] + ' failed',
        `device=${deviceId} command=${commandId} ${input.detail ?? ''}`.trim());
      return { command: this.commandView(this.findCommand(patrolId, commandId)!), snapshot: this.snapshot(patrolId) };
    }

    if (command.kind === 'start' || command.kind === 'resume') {
      const newerPause = this.sqlite
        .prepare(`SELECT 1 FROM automation_patrol_commands
          WHERE patrol_id = ? AND seq > ? AND kind = 'pause'
            AND status IN ('submitted', 'waiting_computer', 'claimed', 'applied')
          LIMIT 1`)
        .get(patrolId, command.seq);
      const config = this.deps.config(patrolId);
      if (newerPause || !config?.settings.enabled) {
        this.sqlite
          .prepare("UPDATE automation_patrol_commands SET status = 'superseded', detail = ?, updated_at = ? WHERE patrol_id = ? AND command_id = ? AND status = 'claimed'")
          .run('superseded by a newer pause', at, patrolId, commandId);
        this.deps.record(patrolId, commandActions[command.kind as CommandType] + ' superseded',
          `device=${deviceId} command=${commandId}`);
        throw conflict('Patrol command was superseded by a newer pause', {
          code: 'COMMAND_SUPERSEDED',
          command: this.commandView(this.findCommand(patrolId, commandId)!),
        });
      }
    }

    this.sqlite
      .prepare("UPDATE automation_patrol_commands SET status = 'applied', applied_at = ?, updated_at = ? WHERE patrol_id = ? AND command_id = ? AND status = 'claimed'")
      .run(at, at, patrolId, commandId);
    this.deps.record(patrolId, commandActions[command.kind as CommandType] + ' applied',
      `device=${deviceId} command=${commandId} version=${command.result_version}`);
    return { command: this.commandView(this.findCommand(patrolId, commandId)!), snapshot: this.snapshot(patrolId) };
  }
}
