interface Issue {
  id: string;
  title: string;
  status: 'in-progress' | 'todo' | 'done' | 'blocked';
  priority: 'urgent' | 'high' | 'medium' | 'low';
  labels: string[];
  assignee: string;
}

const issues: Issue[] = [
  { id: 'DAE-128', title: 'Multi-agent workspace design system', status: 'in-progress', priority: 'high', labels: ['Design', 'M0'], assignee: 'W4' },
  { id: 'DAE-127', title: 'AppShell: collapsible sidebar with persistence', status: 'in-progress', priority: 'medium', labels: ['Frontend'], assignee: 'W2' },
  { id: 'DAE-126', title: 'Task queue: WIP=1 and lease renewal', status: 'todo', priority: 'urgent', labels: ['Backend'], assignee: 'W1' },
  { id: 'DAE-125', title: 'Adapter registry and capability declarations', status: 'todo', priority: 'medium', labels: ['Core'], assignee: 'W5' },
  { id: 'DAE-124', title: 'Protocol: message and event types', status: 'done', priority: 'low', labels: ['Protocol'], assignee: 'W3' },
  { id: 'DAE-123', title: 'Search: command palette and shortcuts', status: 'todo', priority: 'medium', labels: ['Frontend'], assignee: 'W4' },
  { id: 'DAE-122', title: 'Detail drawer: activity stream placeholder', status: 'blocked', priority: 'high', labels: ['Design'], assignee: 'W2' },
  { id: 'DAE-121', title: 'Theme tokens: dark and light switching', status: 'in-progress', priority: 'medium', labels: ['Design'], assignee: 'W4' },
];

const statusMeta: Record<Issue['status'], { color: string; label: string }> = {
  'in-progress': { color: '#5E6AD2', label: 'In Progress' },
  todo: { color: '#8A8F98', label: 'Todo' },
  done: { color: '#4CB782', label: 'Done' },
  blocked: { color: '#EB5757', label: 'Blocked' },
};

function renderIssues(items: Issue[]): void {
  const list = document.querySelector('#issue-list');
  if (!list) return;
  if (items.length === 0) {
    list.innerHTML = '<li class="issue-empty">没有匹配的事项。</li>';
    return;
  }
  list.innerHTML = items
    .map(
      (issue) => `
      <li class="issue-row" data-id="${issue.id}">
        <span class="issue-status" style="--dot:${statusMeta[issue.status].color}" title="${statusMeta[issue.status].label}"></span>
        <span class="issue-id mono">${issue.id}</span>
        <span class="issue-title">${issue.title}</span>
        <span class="issue-labels">
          ${issue.labels.map((label) => `<span class="badge">${label}</span>`).join('')}
        </span>
        <span class="issue-priority" data-priority="${issue.priority}" title="${issue.priority}"></span>
        <span class="issue-assignee">${issue.assignee}</span>
      </li>`,
    )
    .join('');
}

export { issues, renderIssues };
