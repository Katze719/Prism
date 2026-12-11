export type Person = { id: number; name: string; username: string; avatarUrl?: string };
export type UserProfile = Person & { webUrl: string; avatarUrl: string };
export type Project = { id: number; name: string; path: string };
export type Milestone = {
  id: number;
  title: string;
  startDate: string | null;
  dueDate: string | null;
  scope?: MilestoneScope;
  state?: 'active' | 'closed';
  url?: string;
};
export type MilestoneScope = { namespace: 'project' | 'group'; ownerId: number };
export type IssueRef = { projectId: number; iid: number };
export const issueStates = ['opened', 'closed', 'all'] as const;
export type IssueStateFilter = typeof issueStates[number];
export const issueDateOrders = ['created_at', 'updated_at'] as const;
export type IssueDateOrder = typeof issueDateOrders[number];
export type EpicMetadata = { startDate: string | null };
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
  author?: Person | null;
  time?: { estimate: number; spent: number };
  epic?: EpicMetadata;
};
export type MergeRequest = {
  id: number;
  projectId?: number;
  iid: number;
  project: string;
  title: string;
  url: string;
  draft: boolean;
  roles: string[];
  updatedAt: string;
};
export const mergeRoles = ['Review requested', 'Authored', 'Assigned'] as const;
export type MergeRole = typeof mergeRoles[number];
export const mergeStates = ['opened', 'merged', 'closed'] as const;
export type MergeState = typeof mergeStates[number];
export type Todo = {
  id: number;
  title: string;
  project: string;
  url: string;
  author: Person;
  action: string;
  state: 'pending' | 'done';
  createdAt: string;
  targetType?: string;
  ref?: WorkRef;
  noteId?: number;
  commentAction?: 'commented' | 'comment_reply';
};

export const activityKey = ({ id, noteId, action }: Pick<Todo, 'id' | 'noteId'> & Partial<Pick<Todo, 'action'>>) =>
  noteId ? `note:${noteId}` : action === 'issue_created' ? `issue-created:${id}` : `todo:${id}`;

const todoTargetLabels = new Map([
  ['Issue', 'Issue'], ['MergeRequest', 'Merge Request'], ['WorkItem', 'Work Item'], ['Epic', 'Epic'],
  ['Commit', 'Commit'], ['DesignManagement::Design', 'Design'], ['AlertManagement::Alert', 'Alert'],
  ['Project', 'Project'], ['Namespace', 'Group'], ['Vulnerability', 'Vulnerability'], ['WikiPage::Meta', 'Wiki Page'],
  ['Key', 'Key'], ['User', 'User'], ['ComplianceManagement::Projects::ComplianceViolation', 'Compliance Violation'],
  ['Ai::DuoWorkflows::Workflow', 'Duo Workflow'],
]);
const todoRouteLabels = new Map([
  ['issues', 'Issue'], ['merge_requests', 'Merge Request'], ['work_items', 'Work Item'], ['epics', 'Epic'],
  ['commit', 'Commit'], ['wikis', 'Wiki Page'], ['pipelines', 'Pipeline'], ['milestones', 'Milestone'],
]);

export function todoTargetLabel(todo: Pick<Todo, 'targetType' | 'ref' | 'url'>) {
  const declared = todo.targetType && todoTargetLabels.get(todo.targetType);
  if (declared) return declared;
  const path = todo.url.split(/[?#]/, 1)[0];
  const route = path.match(/\/-\/([^/]+)(?:\/|$)/)?.[1];
  const inferred = route && todoRouteLabels.get(route);
  return inferred || (todo.ref?.kind === 'merge_request' ? 'Merge Request' : todo.ref ? 'Issue' : 'GitLab Item');
}
export type TimelineItem = {
  id: string;
  title: string;
  detail: string;
  date: string;
  kind: 'issue' | 'milestone' | 'mention' | 'merge';
  url: string;
  target?: WorkRef | MilestoneRef;
  noteId?: number;
};
export type TimelineKind = 'all' | 'upcoming' | 'activity';
export type Group = {
  id: number;
  name: string;
  path: string;
  owner: boolean;
  indexed: boolean;
};
export type Viewer = {
  user: Person | null;
  groups: Group[];
  personalToken: boolean;
  gitlabUrl: string | null;
  workspaceAI?: boolean;
  direct?: { persisted: boolean; writable: boolean; oauth?: boolean };
};
export type Page<T> = { items: T[]; total: number | null; hasMore: boolean; partial?: boolean };
export type PersonalOverview = {
  issues: Issue[];
  mentions: Todo[];
  reviews: MergeRequest[];
  timeline: TimelineItem[];
  counts: { issues: number; mentions: number; reviews: number; overdue: number };
};
export type Epic = IssueRef & EpicMetadata & {
  title: string;
  project: string;
  url: string;
  state: Issue['state'];
  total: number;
  closed: number;
  dueDate: string | null;
};
export type EpicInput = EpicMetadata & { projectId: number; title: string; description: string; dueDate: string | null };
export type EpicDetail = { epic: Epic; issues: Issue[]; editable: boolean };
export type Workload = { person: Person | null; open: number; overdue: number };
export type ActivityWeek = { week: string; opened: number; closed: number };
export type ManagementOverview = {
  projects: Project[];
  workload: Workload[];
  activity: ActivityWeek[];
  medianDays: number | null;
  counts: { open: number; overdue: number; unassigned: number; closed: number };
  milestones: Milestone[];
  labels?: string[];
  sync: { updatedAt: string | null; state: 'ready' | 'loading' | 'stale'; indexed: boolean };
};
export type Dependency = {
  kind: 'related' | 'blocks' | 'blocked_by';
  issue: Issue;
  local: boolean;
};
export type IssueDetail = { issue: Issue; editable: boolean; assignees: Person[]; milestones: Milestone[] };
export type IssueSelections = {
  project?: number; assignee?: number; milestone?: number;
  projects?: number[]; assignees?: number[]; milestones?: number[]; anyAssignee?: boolean;
};
export type Filters = IssueSelections & { label?: string; q?: string };

export type SearchParent = 'issue' | 'merge_request';
export type WorkRef = IssueRef & { kind: SearchParent };
export type MilestoneRef = MilestoneScope & { kind: 'milestone'; id: number };
export type DetailRef = WorkRef | MilestoneRef;
export type WorkState = 'opened' | 'closed' | 'merged' | 'locked';
export type CherryPickTarget = { projectId: number; branch: string };
export type CherryPickResult = { sha: string; url: string };
export type MergeRebaseStatus = { state?: WorkState; inProgress: boolean; error?: string };
export type AutoMergeEdit = { enabled: true; expectedHead: string; expectedTarget: string } | { enabled: false };
export type AutoMergeResult = 'enabled' | 'canceled' | 'merged';
export type PipelineSummary = { id: number; projectId: number; status: string; sha: string; url: string };
export type PipelineJob = { id: number; name: string; stage: string; status: string; url: string; artifacts: boolean };
export type JobTrace = { text: string; truncated: boolean };
export type DiffVersion = { id: number; base: string; start: string; head: string };
export type MergeDiff = { oldPath: string; newPath: string; diff: string; limited: boolean; removed: boolean; added: boolean; renamed: boolean };
export type DiffPosition = DiffVersion & { oldPath: string; newPath: string; oldLine?: number; newLine?: number };
export type ReviewChecklistEntry = { username: string; completed: boolean };
export type WorkDetail = WorkRef & {
  title: string; description: string; project: string; projectPath: string; url: string; state: WorkState;
  author: Person | null; createdAt: string; updatedAt: string; labels: string[]; assignees: Person[];
  reviewers: Person[]; milestone: Milestone | null; dueDate: string | null; epic?: EpicMetadata;
  reviewChecklist?: ReviewChecklistEntry[];
  branches?: { source: string; target: string; draft: boolean };
  mergeCommit?: string;
  rebaseBlockedReason?: string | null;
  autoMerge?: { enabled: boolean; canMerge: boolean; head?: string };
  editable: boolean; canComment: boolean; canPlan: boolean;
};
export type WorkEdit = {
  expectedUpdatedAt: string; title?: string; description?: string; state?: 'opened' | 'closed';
  dueDate?: string | null; startDate?: string | null; draft?: boolean;
  labels?: string[]; assigneeIds?: number[]; reviewerIds?: number[]; milestoneId?: number | null;
  reviewChecklist?: ReviewChecklistEntry[];
};
export type WorkOptions = { labels: { name: string; color: string }[]; people: Person[]; milestones: Milestone[] };
export const canEditMetadata = (work: WorkDetail) => work.editable && (work.kind === 'merge_request' || work.canPlan);
export type DiscussionNote = {
  id: number; body: string; author: Person | null; createdAt: string; updatedAt: string; system: boolean;
  internal: boolean; resolved: boolean; resolvable: boolean; position?: { path: string; line: number | null; oldLine?: number; newLine?: number; head?: string };
};
export type Discussion = { id: string; notes: DiscussionNote[] };
export type MilestoneDetail = { milestone: Milestone; description: string; updatedAt: string; editable: boolean };
export type MilestoneItems = { issues: Issue[]; merges: MergeRequest[] };
export type MilestoneEdit = { title: string; description: string; startDate: string | null; dueDate: string | null;
  state: 'active' | 'closed'; expectedUpdatedAt: string };
export type SearchKind = SearchParent | 'comment' | 'epic';
export type SearchFilters = {
  group?: number; project?: number; projects?: number[]; state?: WorkState; states?: WorkState[];
  author?: number; assignee?: number;
  label?: string; updatedFrom?: string; updatedTo?: string;
};
export type SavedSearch = { id: string; name: string; q: string; kind?: SearchKind; filters: SearchFilters };
export type SearchHit = IssueRef & { kind: SearchKind; parent: SearchParent; noteId: number | null; title: string; project: string; url: string; snippet: string };
export type SearchPage = Page<SearchHit> & {
  indexedProjects: number; totalProjects: number; state: 'ready' | 'indexing' | 'partial'; indexStage?: 'metadata' | 'comments';
};

export const issueKey = ({ projectId, iid }: IssueRef) => `${projectId}:${iid}`;
export const milestoneRef = (milestone: Milestone | null | undefined): MilestoneRef | undefined =>
  milestone?.scope && { ...milestone.scope, kind: 'milestone', id: milestone.id };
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
      date: issue.dueDate, kind: 'issue', url: issue.url, target: { kind: 'issue', projectId: issue.projectId, iid: issue.iid },
    });
    const milestone = issue.milestone;
    if (milestone?.dueDate && !milestoneIds.has(milestone.id)) {
      milestoneIds.add(milestone.id);
      upcoming.push({
        id: `milestone:${milestone.id}`, title: milestone.title, detail: 'Milestone ends',
        date: milestone.dueDate, kind: 'milestone', url: milestone.url ?? '', target: milestoneRef(milestone),
      });
    }
  }
  const activity: TimelineItem[] = [
    ...merges.map(mr => ({
      id: `mr:${mr.id}`, title: mr.title, detail: `${mr.project} · !${mr.iid}`,
      date: mr.updatedAt, kind: 'merge' as const, url: mr.url,
      target: mr.projectId ? { kind: 'merge_request' as const, projectId: mr.projectId, iid: mr.iid } : undefined,
    })),
    ...todos.map(todo => ({
      id: `todo:${todo.id}`, title: todo.title, detail: `@${todo.author.username} · ${todo.project}`,
      date: todo.createdAt, kind: 'mention' as const, url: todo.url, target: todo.ref, noteId: todo.noteId,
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

export function sortIssuesByDate(issues: Issue[], order: IssueDateOrder) {
  const field = order === 'created_at' ? 'createdAt' : 'updatedAt';
  return issues.toSorted((a, b) => Date.parse(b[field]) - Date.parse(a[field]) || b.id - a.id);
}

export function matchesTabQuery(query: string, ...fields: (string | undefined)[]) {
  const text = query.trim().toLowerCase();
  if (!text) return true;
  if (/^[#!]\d+$/.test(text)) return fields.includes(text);
  return fields.some(field => field?.toLowerCase().includes(text));
}

export function mergePage(items: MergeRequest[], page: number, role?: MergeRole, query = ''): Page<MergeRequest> {
  return pageOf(items.filter(item => (!role || item.roles.includes(role)) &&
    matchesTabQuery(query, item.title, item.project, `!${item.iid}`)), page);
}

export function todoPage(items: Todo[], page: number, mentionsOnly: boolean, query: string): Page<Todo> {
  return pageOf(items.filter(item => (!mentionsOnly || isMention(item)) && matchesTabQuery(query, item.title, item.project,
    item.author.name, '@' + item.author.username, todoTargetLabel(item), item.ref && `${item.ref.kind === 'issue' ? '#' : '!'}${item.ref.iid}`)), page);
}

export function timelinePage(items: TimelineItem[], page: number, kind: TimelineKind, query: string, size = 25): Page<TimelineItem> {
  return pageOf(items.filter(item => {
    const upcoming = item.kind === 'issue' || item.kind === 'milestone';
    const ref = item.target;
    return (kind === 'all' || (kind === 'upcoming') === upcoming) && matchesTabQuery(query, item.title, item.detail,
      ref && ref.kind !== 'milestone' ? `${ref.kind === 'issue' ? '#' : '!'}${ref.iid}` : undefined);
  }), page, size);
}
