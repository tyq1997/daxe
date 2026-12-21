interface Issue {
    id: string;
    title: string;
    status: 'in-progress' | 'todo' | 'done' | 'blocked';
    priority: 'urgent' | 'high' | 'medium' | 'low';
    labels: string[];
    assignee: string;
}
declare const issues: Issue[];
declare function renderIssues(items: Issue[]): void;
export { issues, renderIssues };
