import { shellIcon } from './shell-icons.ts';
export const LINEAR_ICONS: Record<string, string> = {
  inbox: shellIcon('inbox').replace('class="shell-icon " ', ''),
  issues: shellIcon('issues').replace('class="shell-icon " ', ''),
  projects: shellIcon('projects').replace('class="shell-icon " ', ''),
  views: shellIcon('views').replace('class="shell-icon " ', ''),
  cycles: shellIcon('activity').replace('class="shell-icon " ', ''),
  agents: shellIcon('agents').replace('class="shell-icon " ', ''),
  chevronLeft: shellIcon('panel').replace('class="shell-icon " ', ''),
  search: shellIcon('search').replace('class="shell-icon " ', ''),
  filter: shellIcon('settings').replace('class="shell-icon " ', ''),
  plus: shellIcon('plus').replace('class="shell-icon " ', ''),
  panel: shellIcon('panel').replace('class="shell-icon " ', ''),
  info: shellIcon('feedback').replace('class="shell-icon " ', ''),
  comments: shellIcon('chat').replace('class="shell-icon " ', ''),
  projectSummary: shellIcon('kb').replace('class="shell-icon " ', ''),
};
