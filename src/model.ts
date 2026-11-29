export type Person = { id: number; name: string; username: string };
export type Project = { id: number; name: string; path: string };
export type Milestone = {
  id: number;
  title: string;
  startDate: string | null;
  dueDate: string | null;
};
export type IssueRef = { projectId: number; iid: number };
export type Issue = IssueRef & {
  id: number;
  project: string;
  title: string;
  url: string;
  state: 'opened' | 'closed';
  labels: string[];
  assignees: Person[];
  milestone: Milestone | null;
  dueDate: string | null;
  createdAt: string;
  updatedAt: string;
  closedAt: string | null;
  confidential: boolean;
};
export type MergeRequest = {
  id: number;
  iid: number;
  project: string;
  title: string;
  url: string;
  draft: boolean;
  roles: string[];
  updatedAt: string;
};
export type Todo = {
  id: number;
  title: string;
  project: string;
  url: string;
  author: Person;
  action: string;
  state: 'pending' | 'done';
  createdAt: string;
};
export type TimelineItem = {
  id: string;
  title: string;
  detail: string;
  date: string;
  kind: 'issue' | 'milestone' | 'mention' | 'merge';
  url: string;
};
export type Group = {
  id: number;
  name: string;
  path: string;
  epicPrefix: string;
  owner: boolean;
  indexed: boolean;
};
export type Viewer = {
  user: Person | null;
  groups: Group[];
  personalToken: boolean;
  gitlabUrl: string | null;
  direct?: { persisted: boolean; writable: boolean; oauth?: boolean };
};
export type Page<T> = { items: T[]; total: number | null; hasMore: boolean };
export type PersonalOverview = {
  issues: Issue[];
  mentions: Todo[];
  reviews: MergeRequest[];
  timeline: TimelineItem[];
  counts: { issues: number; mentions: number; reviews: number; overdue: number };
};
export type Epic = {
  label: string;
  title: string;
  total: number;
  closed: number;
  startDate: string | null;
  dueDate: string | null;
};
export type Workload = { person: Person | null; open: number; overdue: number };
export type ActivityWeek = { week: string; opened: number; closed: number };
export type ManagementOverview = {
  projects: Project[];
  epics: Epic[];
  workload: Workload[];
  activity: ActivityWeek[];
  medianDays: number | null;
  counts: { open: number; overdue: number; unassigned: number; closed: number };
  milestones: Milestone[];
  sync: { updatedAt: string | null; state: 'ready' | 'loading' | 'stale'; indexed: boolean };
};
export type Dependency = {
  kind: 'related' | 'blocks' | 'blocked_by';
  issue: Issue;
  local: boolean;
};
export type IssueDetail = { issue: Issue; editable: boolean; assignees: Person[]; milestones: Milestone[] };
export type Filters = { project?: number; assignee?: number; milestone?: number; label?: string; q?: string };

export const issueKey = ({ projectId, iid }: IssueRef) => `${projectId}:${iid}`;
export const isMention = (todo: Todo) => ['mentioned', 'directly_addressed'].includes(todo.action);
export const today = () => new Date().toISOString().slice(0, 10);
export const isOverdue = (issue: Issue, date = today()) =>
  issue.state === 'opened' && Boolean(issue.dueDate && issue.dueDate < date);

export function timeline(issues: Issue[], merges: MergeRequest[], todos: Todo[]): TimelineItem[] {
  const upcoming: TimelineItem[] = [];
  const milestoneIds = new Set<number>();
  for (const issue of issues) {
    if (issue.dueDate) upcoming.push({
      id: `issue:${issue.id}`, title: issue.title, detail: `${issue.project} · #${issue.iid}`,
      date: issue.dueDate, kind: 'issue', url: issue.url,
    });
    const milestone = issue.milestone;
    if (milestone?.dueDate && !milestoneIds.has(milestone.id)) {
      milestoneIds.add(milestone.id);
      upcoming.push({
        id: `milestone:${milestone.id}`, title: milestone.title, detail: 'Milestone ends',
        date: milestone.dueDate, kind: 'milestone', url: '',
      });
    }
  }
  const activity: TimelineItem[] = [
    ...merges.map(mr => ({
      id: `mr:${mr.id}`, title: mr.title, detail: `${mr.project} · !${mr.iid}`,
      date: mr.updatedAt, kind: 'merge' as const, url: mr.url,
    })),
    ...todos.map(todo => ({
      id: `todo:${todo.id}`, title: todo.title, detail: `@${todo.author.username} · ${todo.project}`,
      date: todo.createdAt, kind: 'mention' as const, url: todo.url,
    })),
  ];
  return [
    ...upcoming.sort((a, b) => a.date.localeCompare(b.date)),
    ...activity.sort((a, b) => b.date.localeCompare(a.date)),
  ];
}

export function personalOverview(issues: Issue[], todos: Todo[], merges: MergeRequest[]): PersonalOverview {
  const mentions = todos.filter(isMention);
  const reviews = merges.filter(item => item.roles.includes('Review requested'));
  return {
    issues: issues.slice(0, 5), mentions: mentions.slice(0, 3), reviews: reviews.slice(0, 5),
    timeline: timeline(issues, merges, todos),
    counts: { issues: issues.length, mentions: mentions.length, reviews: reviews.length, overdue: issues.filter(issue => isOverdue(issue)).length },
  };
}

export function pageOf<T>(items: T[], page = 1, size = 25): Page<T> {
  return { items: items.slice((page - 1) * size, page * size), total: items.length, hasMore: items.length > page * size };
}
