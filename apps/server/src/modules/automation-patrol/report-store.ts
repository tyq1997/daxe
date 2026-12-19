import type { DbHandle } from '../../db/client.ts';
import type { PatrolReport, PatrolReportRoleView, PatrolReportTaskView } from './report.ts';

export type StoredPatrolReport = {
  teamId: string;
  patrolId: string;
  deviceId: string;
  state: string;
  nextAt: number | null;
  roles: PatrolReportRoleView[];
  tasks: PatrolReportTaskView[];
  sessions: Array<{
    issueId: string;
    identifier: string;
    agentId: string;
    agentName?: string;
    model?: string;
    effort?: string;
    sessionId: string;
    phase: string;
    startedAt?: string;
    active?: boolean;
  }>;
  lastLogId: number;
  updatedAt: string;
};

/**
 * AND-21：云端保存 PC 回传的执行快照与日志。
 *
 * 任务/角色按团队只保留最新一份；日志按 `(team_id, device_id, log_id)` 幂等写入，
 * 并且落到云端既有的 `automation_patrol_log`，与命令/租约审计共用同一套 ID 和
 * 向上分页游标。PC 重启后重发最近日志不会产生重复行。
 */
export class PatrolReportStore {
  private readonly db: DbHandle;
  private readonly now: () => Date;

  constructor(db: DbHandle, now: () => Date = () => new Date()) {
    this.db = db;
    this.now = now;
  }

  save(patrolId: string, teamId: string, deviceId: string, report: PatrolReport) {
    const at = this.now().toISOString();
    const previous = this.get(patrolId);
    const lastLogId = Math.max(
      previous?.lastLogId ?? 0,
      report.logCursor ?? 0,
      ...report.logs.map(({ id }) => id),
    );
    let acceptedLogs = 0;
    this.db.sqlite.transaction(() => {
      this.db.sqlite.prepare(`INSERT INTO automation_patrol_reports
        (patrol_id, team_id, device_id, state, next_at, roles, tasks, sessions, last_log_id, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(patrol_id) DO UPDATE SET
          team_id=excluded.team_id, device_id=excluded.device_id, state=excluded.state,
          next_at=excluded.next_at, roles=excluded.roles, tasks=excluded.tasks,
          sessions=excluded.sessions, last_log_id=excluded.last_log_id, updated_at=excluded.updated_at`)
        .run(patrolId, teamId, deviceId, report.state ?? 'running', report.nextAt ?? null,
          JSON.stringify(report.roles), JSON.stringify(report.tasks), JSON.stringify(report.sessions),
          lastLogId, at);
      const seen = this.db.sqlite.prepare(`SELECT 1 FROM automation_patrol_report_logs
        WHERE patrol_id=? AND device_id=? AND log_id=?`);
      const insertMapping = this.db.sqlite.prepare(`INSERT INTO automation_patrol_report_logs
        (patrol_id, team_id, device_id, log_id, cloud_log_id, project_id, issue_id, action, detail, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
      const insertLog = this.db.sqlite.prepare(`INSERT INTO automation_patrol_log
        (team_id, patrol_id, project_id, issue_id, action, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`);
      for (const log of report.logs) {
        if (seen.get(patrolId, deviceId, log.id)) continue;
        const inserted = insertLog.run(teamId, patrolId, log.projectId ?? null, log.issueId ?? null,
          log.action, log.detail, log.createdAt);
        insertMapping.run(patrolId, teamId, deviceId, log.id, Number(inserted.lastInsertRowid),
          log.projectId ?? null, log.issueId ?? null, log.action, log.detail, log.createdAt);
        acceptedLogs += 1;
      }
    })();
    // cursor 只推进本次电脑自己上报的日志，避免换机后把另一台电脑的更大 ID
    // 当成自己的游标而漏报本机日志。
    return {
      acceptedLogs,
      cursor: Math.max(report.logCursor ?? 0, ...report.logs.map(({ id }) => id)),
      updatedAt: at,
    };
  }

  get(patrolId: string): StoredPatrolReport | null {
    const row = this.db.sqlite.prepare(`SELECT team_id AS teamId, patrol_id AS patrolId,
      device_id AS deviceId, state, next_at AS nextAt, roles, tasks, sessions,
      last_log_id AS lastLogId, updated_at AS updatedAt
      FROM automation_patrol_reports WHERE patrol_id=?`).get(patrolId) as {
      teamId: string; patrolId: string; deviceId: string; state: string; nextAt: number | null;
      roles: string; tasks: string; sessions: string; lastLogId: number; updatedAt: string;
    } | undefined;
    if (!row) return null;
    return {
      ...row,
      roles: jsonArray<PatrolReportRoleView>(row.roles),
      tasks: jsonArray<PatrolReportTaskView>(row.tasks),
      sessions: jsonArray<StoredPatrolReport['sessions'][number]>(row.sessions),
    };
  }

}

function jsonArray<T>(value: string): T[] {
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed as T[] : [];
  } catch {
    return [];
  }
}
