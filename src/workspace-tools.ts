import type { Issue, IssueRef, IssueSelections, ManagementOverview, Milestone, Page, Project } from './model.ts';
import { isOverdue, issueKey, matchesTabQuery } from './model.ts';

export type WorkspaceData = { issues: Issue[]; projects: Project[]; sync: ManagementOverview['sync']; page?: Page<Issue> };
export type WorkspacePage = Omit<WorkspaceData, 'issues'> & { issues: Issue[]; hasMore: boolean };
export type IssueChange = IssueRef & {
  expectedUpdatedAt: string;
  assigneeId?: number | null;
  milestoneId?: number | null;
  estimate?: number;
  spent?: number;
  expectedSpent?: number;
  completed?: true;
};
export type ChangeField = 'assignee' | 'milestone' | 'estimate' | 'spent' | 'completed' | 'subscription';
export type IssueChangeResult = {
  ref: IssueRef;
  issue?: Issue;
  applied: ChangeField[];
  errors: { field?: ChangeField; message: string }[];
};
export type IssueDraft = {
  id: string;
  projectId: number;
  title: string;
  description: string;
  epic: boolean;
  labels?: string[];
  estimate?: number;
  assigneeIds?: number[];
  milestoneId?: number | null;
  milestoneTitle?: string;
  dueDate?: string | null;
  startDate?: string | null;
  existing?: IssueRef;
  expectedUpdatedAt?: string;
  epicRef?: IssueRef | null;
  epicDraftId?: string;
  previousEpic?: IssueRef;
  created?: IssueRef;
  attempted?: boolean;
};

export type WorkspaceFilters = IssueSelections & {
  team?: string; state?: Issue['state']; teams?: string[]; states?: Issue['state'][];
  labels: string[]; anyLabel: boolean; q: string;
};

export const initialWorkspaceFilters: WorkspaceFilters = { labels: [], anyLabel: false, q: '' };
export const filterSelection = <T>(values?: readonly T[], legacyValue?: T): readonly T[] =>
  values ?? (legacyValue === undefined ? [] : [legacyValue]);
export const singleSelection = <T>(values?: readonly T[], legacyValue?: T) =>
  values ? values.length === 1 ? values[0] : undefined : legacyValue;
export const durationLimit = 365 * 24 * 3600;
export const hasLabel = (issue: Issue, label: string) => issue.labels.some(value => value.toLowerCase() === label.toLowerCase());
export function milestoneTeam(milestone: Milestone | null) {
  const title = milestone?.title ?? '';
  return title.includes('|') ? title.split('|', 1)[0].trim() : '';
}

export function matchesIssueSelections(issue: Issue, filters: IssueSelections) {
  const projects = filterSelection(filters.projects, filters.project);
  const assignees = filterSelection(filters.assignees, filters.assignee);
  const milestones = filterSelection(filters.milestones, filters.milestone);
  const assignedTo = (id: number) => id === 0 ? !issue.assignees.length : issue.assignees.some(person => person.id === id);
  return (!projects.length || projects.includes(issue.projectId)) &&
    (!assignees.length || (filters.anyAssignee ? assignees.some(assignedTo) : assignees.every(assignedTo))) &&
    (!milestones.length || milestones.includes(issue.milestone?.id ?? 0));
}

export function matchesWorkspace(issue: Issue, filters: WorkspaceFilters) {
  const teams = filterSelection(filters.teams, filters.team);
  const states = filterSelection(filters.states, filters.state);
  return matchesIssueSelections(issue, filters) &&
    (!teams.length || teams.includes(milestoneTeam(issue.milestone))) &&
    (!states.length || states.includes(issue.state)) &&
    matchesTabQuery(filters.q, issue.title, issue.project, `#${issue.iid}`) &&
    (!filters.labels.length || (filters.anyLabel ? filters.labels.some(label => hasLabel(issue, label)) :
      filters.labels.every(label => hasLabel(issue, label))));
}

export type PersonalIssueFilters = WorkspaceFilters & {
  author?: number; authors?: number[];
  due?: 'overdue' | 'today' | 'week' | 'dated' | 'undated';
  updatedDays?: 7 | 30 | 90;
  visibility?: 'confidential' | 'standard';
};

export function filterPersonalIssues(issues: Issue[], filters: PersonalIssueFilters, now = Date.now()) {
  const day = 86_400_000;
  const today = new Date(now).toISOString().slice(0, 10);
  const nextWeek = new Date(now + 7 * day).toISOString().slice(0, 10);
  const cutoff = filters.updatedDays && now - filters.updatedDays * day;
  const authors = filterSelection(filters.authors, filters.author);
  return issues.filter(issue => {
    if (!matchesWorkspace(issue, filters) || authors.length && (!issue.author || !authors.includes(issue.author.id)) ||
      cutoff !== undefined && !(Date.parse(issue.updatedAt) >= cutoff) ||
      filters.visibility && issue.confidential !== (filters.visibility === 'confidential')) return false;
    switch (filters.due) {
      case 'overdue': return isOverdue(issue, today);
      case 'today': return issue.dueDate === today;
      case 'week': return issue.dueDate !== null && issue.dueDate > today && issue.dueDate <= nextWeek;
      case 'dated': return issue.dueDate !== null;
      case 'undated': return issue.dueDate === null;
      default: return true;
    }
  });
}

export type WorkspacePlanning = {
  filters: WorkspaceFilters;
  mode: 'all' | 'assign' | 'milestone' | 'time' | 'complete' | 'feedback';
  completedSince?: string;
  recent: string[];
  lane?: 'open' | 'progress' | 'closed';
};

export function matchesPlanning(issue: Issue, plan: WorkspacePlanning) {
  if (!matchesWorkspace(issue, plan.filters)) return false;
  const open = issue.state === 'opened';
  if (plan.lane === 'open' && (!open || hasLabel(issue, 'In progress'))) return false;
  if (plan.lane === 'progress' && (!open || !hasLabel(issue, 'In progress'))) return false;
  if (plan.lane === 'closed' && open) return false;
  switch (plan.mode) {
    case 'assign': return open && !issue.assignees.length;
    case 'milestone': return open && !issue.milestone;
    case 'time': return Boolean(issue.assignees.length) && (filterSelection(plan.filters.states, plan.filters.state).length > 0 || open) && !issue.time?.estimate;
    case 'complete': return !open && (!hasLabel(issue, 'Completed') || plan.recent.includes(issueKey(issue)) ||
      Boolean(plan.completedSince && issue.closedAt && issue.closedAt >= plan.completedSince));
    case 'feedback': return hasLabel(issue, 'Feedback');
    case 'all': return !issue.epic;
  }
}

const units = { w: 144_000, d: 28_800, h: 3600, m: 60, s: 1 };

export function parseDuration(input: string) {
  const value = input.toLowerCase().trim();
  if (value === '0') return 0;
  if (!/^\d+\s*[wdhms](?:\s*\d+\s*[wdhms])*$/.test(value)) throw new Error('Enter a duration such as 2h 30m, or 0.');
  let seconds = 0;
  for (const [, count, unit] of value.matchAll(/(\d+)\s*([wdhms])/g)) seconds += Number(count) * units[unit as keyof typeof units];
  if (!Number.isSafeInteger(seconds) || seconds > durationLimit) throw new Error('The duration is too large.');
  return seconds;
}

export function gitlabDuration(seconds: number) {
  const magnitude = Math.abs(seconds);
  return `${seconds < 0 ? '-' : ''}${Math.floor(magnitude / 60)}m${magnitude % 60 ? ` ${magnitude % 60}s` : ''}`;
}

export function displayDuration(seconds?: number) {
  if (seconds === undefined) return '—';
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds % 3600 / 60);
  return [hours && `${hours}h`, (minutes || !hours) && `${minutes}m`, seconds % 60 ? `${seconds % 60}s` : ''].filter(Boolean).join(' ');
}

export function workspaceCSV(rows: string[][]) {
  return '\uFEFF' + rows.map(row => row.map(value => {
    const text = /^[\s\uFEFF]*[=+@-]|^[\t\r\n]/.test(value) ? "'" + value : value;
    return '"' + text.replaceAll('"', '""') + '"';
  }).join(';')).join('\r\n');
}

export function readDrafts(value: unknown, targetProject: number | undefined) {
  const payload = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  const rows = Array.isArray(value) ? value : payload.drafts ?? payload.issues;
  if (!Array.isArray(rows) || rows.length > 1000) throw new Error('Choose a JSON file containing up to 1,000 drafts.');
  const positive = (item: unknown) => (typeof item === 'number' || typeof item === 'string' && /^\d+$/.test(item)) &&
    Number.isSafeInteger(Number(item)) && Number(item) > 0 ? Number(item) : undefined;
  const reference = (item: unknown): IssueRef | undefined => {
    if (!item || typeof item !== 'object') return undefined;
    const projectId = positive((item as Record<string, unknown>).projectId);
    const iid = positive((item as Record<string, unknown>).iid);
    return projectId && iid ? { projectId, iid } : undefined;
  };
  const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8a-f0-9][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
  const localIds = new Map(rows.flatMap(row => row && typeof row === 'object' && row.local_id ?
    [[String(row.local_id), typeof row.id === 'string' && uuid.test(row.id) ? row.id : crypto.randomUUID()] as const] : []));
  const date = (item: unknown) => typeof item === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(item) &&
    Number.isFinite(Date.parse(item)) ? item : undefined;
  const drafts = rows.flatMap((row): IssueDraft[] => {
    if (!row || typeof row !== 'object' || typeof row.title !== 'string' || !row.title.trim() || row.title.trim().length > 255) return [];
    const projectId = positive(row.projectId ?? row.project_id) ?? targetProject;
    if (!projectId) return [];
    const description = typeof row.description === 'string' ? row.description : typeof row.body === 'string' ? row.body : '';
    if (description.length > 50_000) return [];
    const assignees = row.assigneeIds ?? row.assignee_ids;
    const existing = reference(row.existing) ?? (positive(row.issue_iid ?? row.existing_iid ?? row.iid) ? { projectId, iid: Number(row.issue_iid ?? row.existing_iid ?? row.iid) } : undefined);
    const epicProject = positive(row.epic_project_id ?? row.epic?.project_id) ?? projectId;
    const epicIid = positive(row.epic_iid ?? row.epic?.iid);
    const draftId = typeof row.id === 'string' && uuid.test(row.id) ? row.id : localIds.get(String(row.local_id)) ?? crypto.randomUUID();
    let estimate: number | undefined;
    try { estimate = typeof row.estimate === 'number' && row.estimate >= 0 && row.estimate <= durationLimit ? row.estimate :
      typeof row.estimate_duration === 'string' && row.estimate_duration.trim() ? parseDuration(row.estimate_duration) : undefined; }
    catch { /* Invalid legacy durations can be corrected after import. */ }
    return [{
      id: draftId, projectId, title: row.title.trim(), description,
      epic: row.epic === true || row.is_epic === true || String(row.item_type ?? row.type ?? '').toLowerCase() === 'epic',
      assigneeIds: Array.isArray(assignees) ? [...new Set(assignees.flatMap(item => positive(item) ?? []))] : undefined,
      labels: Array.isArray(row.labels) ? row.labels.filter((label: unknown): label is string => typeof label === 'string' && label.length > 0 && label.length <= 255) : undefined,
      estimate,
      milestoneId: positive(row.milestoneId ?? row.milestone_id),
      milestoneTitle: typeof (row.milestoneTitle ?? row.milestone_title) === 'string' ? row.milestoneTitle ?? row.milestone_title : undefined,
      dueDate: row.dueDate === null ? null : date(row.dueDate ?? row.due_date),
      startDate: row.startDate === null ? null : date(row.startDate ?? row.start_date),
      existing, epicRef: row.epicRef === null ? null : reference(row.epicRef) ?? (epicIid ? { projectId: epicProject, iid: epicIid } : undefined),
      epicDraftId: typeof row.epicDraftId === 'string' && uuid.test(row.epicDraftId) ? row.epicDraftId : localIds.get(String(row.epic?.local_id)),
      previousEpic: reference(row.previousEpic), expectedUpdatedAt: typeof row.expectedUpdatedAt === 'string' ? row.expectedUpdatedAt : undefined,
    }];
  });
  const unique = [...new Map(drafts.map(draft => [draft.existing ? issueKey(draft.existing) : draft.id, draft])).values()];
  if (!unique.length && rows.length) throw new Error('No usable drafts were found. Select a target project for audit issues.');
  return { drafts: unique, skipped: rows.length - unique.length };
}

export function readWorkspaceSnapshot(value: unknown, base: string, group: number, authorized: Issue[]) {
  const data = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  if (data.version !== 1 || data.gitlab !== base || data.group !== group || typeof data.updatedAt !== 'string' ||
    !Number.isFinite(Date.parse(data.updatedAt)) || !Array.isArray(data.issues)) {
    throw new Error('Choose a Prism snapshot from the current GitLab workspace.');
  }
  const visible = new Map(authorized.filter(issue => !issue.confidential).map(issue => [issueKey(issue), issue]));
  const matching = new Map<string, Issue>();
  for (const row of data.issues) {
    if (!row || typeof row !== 'object' || !Number.isSafeInteger(row.projectId) || !Number.isSafeInteger(row.iid) ||
      typeof row.title !== 'string' || row.title.length > 255 || !['opened', 'closed'].includes(row.state) ||
      !Array.isArray(row.labels) || row.labels.length > 1000 || !row.labels.every((label: unknown) => typeof label === 'string' && label.length <= 255)) continue;
    const key = issueKey(row);
    const current = visible.get(key);
    if (current) matching.set(key, { ...current, title: row.title, state: row.state, labels: row.labels,
      dueDate: typeof row.dueDate === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(row.dueDate) && Number.isFinite(Date.parse(row.dueDate)) ? row.dueDate : null });
  }
  return { updatedAt: data.updatedAt, issues: [...matching.values()] };
}
