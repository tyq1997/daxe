import type { TeamOption } from '../features/teams/team-context.ts';
import { notifyTeamChanged, writeCurrentTeam } from '../features/teams/team-context.ts';

export type WorkflowAccess = 'login' | 'team';

export function classifyWorkflowAccess(error: unknown): WorkflowAccess | null {
  if (!error || typeof error !== 'object' || !('status' in error)) return null;
  if (error.status === 401) return 'login';
  if (error.status !== 400 || !('message' in error) || typeof error.message !== 'string') return null;
  if ('code' in error && error.code !== 'VALIDATION_ERROR') return null;
  return /请(?:先)?选择(?:一个)?团队|缺少 x-daex-team/.test(error.message) ? 'team' : null;
}

export interface TeamAccessPromptProps {
  access: WorkflowAccess;
  feature: string;
  teams: readonly Pick<TeamOption, 'id' | 'name'>[];
  onCreateTeam?: () => void;
}

export function TeamAccessPrompt({ access, feature, teams, onCreateTeam }: TeamAccessPromptProps): JSX.Element {
  if (access === 'login') {
    return <section className="workflow-empty">
      <h2>请登录后查看{feature}</h2>
      <a href="#/login">前往登录</a>
    </section>;
  }
  if (!teams.length) {
    return <section className="workflow-empty">
      <h2>加入或创建团队后即可查看{feature}</h2>
      {onCreateTeam && <button type="button" onClick={onCreateTeam}>创建团队</button>}
    </section>;
  }
  return <section className="workflow-empty">
    <h2>选择团队以查看{feature}</h2>
    <label className="workflow-team-choice">团队
      <select aria-label={feature + '团队'} defaultValue="" onChange={(event) => {
        const next = event.currentTarget.value;
        if (!teams.some((team) => team.id === next)) return;
        writeCurrentTeam(localStorage, next);
        notifyTeamChanged(window, next);
      }}>
        <option value="" disabled>选择团队…</option>
        {teams.map((team) => <option key={team.id} value={team.id}>{team.name}</option>)}
      </select>
    </label>
  </section>;
}
