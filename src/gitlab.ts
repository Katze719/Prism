import type { AutoMergeEdit, AutoMergeResult, DiffPosition, DiffVersion, JobTrace, MergeDiff, MergeRebaseStatus, PipelineJob, PipelineSummary } from './model.ts';
import type { Dependency, Discussion, DiscussionNote, EpicInput, Group, Issue, IssueDateOrder, IssueRef, IssueStateFilter, MergeRequest, MergeState, Milestone, MilestoneDetail, MilestoneEdit, MilestoneItems, MilestoneRef, Page, Person, Project, SearchFilters, SearchParent, Todo, UserProfile, WorkDetail, WorkEdit, WorkOptions, WorkRef, WorkState } from './model.ts';
import { canEditMetadata } from './model.ts';
import { epicDescription, epicMarker, epicMetadata, visibleEpicDescription } from './epics.ts';
import { readReviewChecklist, reviewUsername, writeReviewChecklist } from './review-checklist.ts';
import { notificationFields, notificationVersion, packagePart } from './workspace-integrations.ts';
import type { GanttSource, NotificationEdit, NotificationSettings, NotificationSnapshot } from './workspace-integrations.ts';
import { singleSelection } from './workspace-tools.ts';

export class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

type Query = Record<string, string | number | boolean | string[] | number[] | undefined>;
const personalBoardQuery = { scope: 'assigned_to_me', state: 'all', non_archived: true, order_by: 'updated_at', sort: 'desc' };
export type RawPerson = Pick<Person, 'id' | 'name' | 'username'> & { state?: string; bot?: boolean; avatar_url?: string | null; web_url?: string | null };
export const avatarOrigins = ['https://gravatar.com', 'https://www.gravatar.com', 'https://secure.gravatar.com', 'https://seccdn.libravatar.org'];
export type RawMilestone = { id: number; title: string; start_date: string | null; due_date: string | null; state: string;
  group_id?: number | null; project_id?: number | null; web_url?: string; description?: string | null; updated_at?: string };
export type RawIssue = {
  id: number; iid: number; project_id: number; title: string; web_url: string;
  state: 'opened' | 'closed'; labels: string[]; assignees?: RawPerson[]; assignee?: RawPerson | null;
  milestone: RawMilestone | null; due_date: string | null; created_at: string; updated_at: string; closed_at: string | null;
  confidential: boolean; moved_to_id?: number | null; references?: { full: string }; description?: string | null; author?: RawPerson;
  issue_type?: string;
  subscribed?: boolean; user_notes_count?: number;
  time_stats?: { time_estimate: number; total_time_spent: number };
};
export type RawMerge = {
  id: number; iid: number; title: string; web_url: string; draft?: boolean; work_in_progress?: boolean;
  updated_at: string; references?: { full: string }; author?: RawPerson; assignees?: RawPerson[]; reviewers?: RawPerson[];
  project_id?: number; target_project_id?: number; created_at?: string; state?: WorkState; description?: string | null;
  merge_commit_sha?: string | null; squash_commit_sha?: string | null;
  source_project_id?: number | null; diverged_commits_count?: number; merge_status?: string; detailed_merge_status?: string; has_conflicts?: boolean;
  rebase_in_progress?: boolean; merge_error?: string | null;
  merge_when_pipeline_succeeds?: boolean; user?: { can_merge?: boolean };
  head_pipeline?: { id: number; project_id: number; status: string; sha: string; web_url: string };
  sha?: string; diff_refs?: { head_sha?: string }; source_branch?: string; target_branch?: string; milestone?: RawMilestone | null; labels?: string[]; user_notes_count?: number; subscribed?: boolean;
};
const mergeScopes = { created_by_me: 'Authored', assigned_to_me: 'Assigned', reviews_for_me: 'Review requested' } as const;
type MergeScope = keyof typeof mergeScopes;
type MergePreview = Partial<Record<MergeScope, { items: RawMerge[]; hasMore: boolean }>>;
type RawTodo = {
  id: number; target: { title?: string; name?: string; iid?: number } | null; target_url: string; author?: RawPerson | null;
  project: { id?: number; name: string } | null; group?: { name: string }; action_name: string; state: 'pending' | 'done'; created_at: string;
  target_type?: string;
  note?: { id?: number } | null;
};
type RawDiscussionNote = { id: number; body: string; author?: RawPerson; created_at: string; updated_at: string; system?: boolean;
  internal?: boolean; confidential?: boolean; resolved?: boolean; resolvable?: boolean;
  position?: { new_path?: string; old_path?: string; new_line?: number; old_line?: number; head_sha?: string } | null };
type RawDiscussion = { id: string; notes: RawDiscussionNote[] };

type RawProject = { id: number; name: string; path_with_namespace: string; archived?: boolean; issues_enabled?: boolean; issues_access_level?: string;
  namespace?: { id: number; kind: 'group' | 'user'; full_path: string }; web_url?: string };
type RawLink = RawIssue & { link_type: string; issue_link_id: number };
export type SearchItem = {
  iid: number; title: string; description: string | null; web_url: string; updated_at: string;
  user_notes_count: number; moved_to_id?: number | null;
  state?: WorkState; author?: Pick<RawPerson, 'id'> | null; assignees?: Pick<RawPerson, 'id'>[];
  assignee?: Pick<RawPerson, 'id'> | null; labels?: string[];
};
export type SearchNote = { id: number; body: string; system: boolean; updated_at: string };
export type CommentTarget = { ref: WorkRef; url: string; title: string; project: string; updatedAt: string; participant: boolean; subscribed?: boolean; hasNotes?: boolean };
const asProject = ({ id, name, path_with_namespace }: RawProject): Project => ({ id, name, path: path_with_namespace });
export const isCommitSha = (value: unknown): value is string => typeof value === 'string' && /^(?:[a-f\d]{40}|[a-f\d]{64})$/i.test(value);
const itemPath = (project: number, parent: SearchParent) =>
  `projects/${project}/${parent === 'issue' ? 'issues' : 'merge_requests'}`;

const gqlPermission = `query PrismIssuePermissions($path: ID!, $iid: String!) {
  project(fullPath: $path) { issue(iid: $iid) { userPermissions { readIssue updateIssue adminIssue } } }
}`;

export class GitLabError extends HttpError {
  readonly retryAfter?: number;

  constructor(status: number, retryAfter?: number) {
    const message: Record<number, string> = {
      400: 'GitLab rejected the request.',
      401: 'Your GitLab authorization expired. Sign in again.',
      403: 'Your GitLab permissions do not allow this action.',
      404: 'This GitLab item is unavailable.',
      409: 'GitLab reported a conflicting change. Reload and try again.',
      422: 'GitLab could not apply these values.',
      429: 'GitLab is rate-limiting requests. Try again shortly.',
    };
    super(status >= 500 ? 502 : status, message[status] ?? 'GitLab is unavailable. Try again shortly.');
    this.retryAfter = retryAfter;
  }
}

export const asMilestone = (raw: RawMilestone): Milestone => ({
  id: raw.id, title: raw.title, startDate: raw.start_date ?? null, dueDate: raw.due_date ?? null,
  state: raw.state === 'closed' ? 'closed' : 'active',
  scope: raw.group_id ? { namespace: 'group', ownerId: raw.group_id } :
    raw.project_id ? { namespace: 'project', ownerId: raw.project_id } : undefined,
});
export const workPath = (ref: WorkRef) => `projects/${ref.projectId}/${ref.kind === 'issue' ? 'issues' : 'merge_requests'}/${ref.iid}`;
export const milestonePath = (ref: MilestoneRef) => `${ref.namespace}s/${ref.ownerId}/milestones/${ref.id}`;
const rebaseQuery = { include_rebase_in_progress: true, include_diverged_commits_count: true };

const mergeHead = (merge: RawMerge) => [merge.sha, merge.diff_refs?.head_sha].find(isCommitSha);

function autoMergeResult(merge: RawMerge | undefined, enabled: boolean): AutoMergeResult | undefined {
  if (merge?.state === 'merged') return 'merged';
  if (merge?.merge_when_pipeline_succeeds !== enabled) return;
  if (!enabled) return 'canceled';
  if (merge.state === 'opened') return 'enabled';
}

function matchesProtectedBranch(branch: string, rule: string) {
  const [prefix, ...parts] = rule.split('*');
  const suffix = parts.pop();
  if (suffix === undefined) return branch === prefix;
  if (branch.length < prefix.length + suffix.length || !branch.startsWith(prefix) || !branch.endsWith(suffix)) return false;
  let offset = prefix.length;
  const end = branch.length - suffix.length;
  for (const part of parts) {
    const index = branch.indexOf(part, offset);
    if (index < 0 || index + part.length > end) return false;
    offset = index + part.length;
  }
  return true;
}

export function mergeRequestTitle(title: string, draft: boolean) {
  const prefix = /^(?:draft:\s*|\[draft\]\s*|\(draft\)\s*|wip:\s*|\[wip\]\s*|\(wip\)\s*)+/i;
  if (!draft) return title.replace(prefix, '');
  return prefix.test(title) ? title : `Draft: ${title}`;
}

function listHeaders(response: { headers: Headers }, length: number, size: number, keyset: boolean) {
  const next = response.headers.get('link')?.match(/<([^>]+)>;\s*rel="?next"?/)?.[1];
  const knownNext = response.headers.get('x-next-page');
  const rawTotal = response.headers.get('x-total');
  const total = rawTotal && /^\d+$/.test(rawTotal) ? Number(rawTotal) : null;
  return { next, nextPage: Number(knownNext) || undefined, total,
    hasMore: Boolean(next || Number(knownNext) || !keyset && knownNext === null && length === size) };
}

export abstract class GitLabReader {
  readonly base: URL;
  readonly apiRoot: string;

  constructor(gitlabUrl: string) {
    this.base = new URL(gitlabUrl.replace(/\/$/, '') + '/');
    this.apiRoot = this.base.pathname + 'api/v4/';
  }

  protected abstract http<T>(url: URL, method?: string, body?: unknown, authenticated?: boolean): Promise<{
    data: T; response: { headers: Headers };
  }>;

  protected url(path: string, query: Query = {}) {
    const url = new URL(this.apiRoot + path, this.base);
    for (const [name, value] of Object.entries(query)) {
      if (Array.isArray(value)) for (const item of value) url.searchParams.append(name, String(item));
      else if (value !== undefined) url.searchParams.set(name, String(value));
    }
    return url;
  }

  async rest<T>(path: string, query: Query = {}, method = 'GET', body?: unknown) {
    return (await this.http<T>(this.url(path, query), method, body)).data;
  }

  async page<T>(path: string, query: Query, page: number, size = 25): Promise<Page<T>> {
    const { data, response } = await this.http<T[]>(this.url(path, { ...query, page, per_page: size }));
    const pagination = listHeaders(response, data.length, size, false);
    return { items: data, total: pagination.total, hasMore: pagination.hasMore };
  }

  async *batches<T>(path: string, query: Query = {}, keyset = false, size = 100): AsyncGenerator<T[]> {
    for await (const { items } of this.batchPages<T>(path, query, keyset, size)) yield items;
  }

  async *batchPages<T>(path: string, query: Query = {}, keyset = false, size = 100, resume?: string) {
    const start = this.url(path, { ...query, per_page: size, ...(keyset ? { pagination: 'keyset' } : { page: 1 }) });
    let url: URL | undefined = resume ? this.nextBatch(start, new URL(resume), keyset) : start;
    const visited = new Set<string>();
    while (url) {
      if (visited.has(url.href) || url.origin !== this.base.origin || !url.pathname.startsWith(this.apiRoot)) {
        throw new HttpError(502, 'GitLab returned an invalid pagination link.');
      }
      visited.add(url.href);
      const { data, response } = await this.http<T[]>(url);
      const cursorMode = url.searchParams.get('pagination') === 'keyset';
      const { next, nextPage, hasMore } = listHeaders(response, data.length, size, cursorMode);
      if (next) {
        url = this.nextBatch(start, new URL(next, url), cursorMode);
      } else if ((!cursorMode && hasMore) || nextPage) {
        const page = nextPage ?? Number(url.searchParams.get('page')) + 1;
        url = new URL(start);
        url.searchParams.delete('pagination');
        url.searchParams.set('page', String(page));
      } else url = undefined;
      yield { items: data, next: url?.href };
    }
  }

  private nextBatch(start: URL, link: URL, cursorMode: boolean) {
    const invalid = () => new HttpError(502, 'GitLab returned an invalid pagination link.');
    if (link.origin !== start.origin || link.pathname !== start.pathname || link.username || link.password || link.hash) throw invalid();
    const cursorParams = ['cursor', 'id_after', 'id_before'];
    const nextUsesCursor = cursorMode && (link.searchParams.get('pagination') === 'keyset' ||
      cursorParams.some(name => link.searchParams.has(name)));
    const continuation = nextUsesCursor ? cursorParams : ['page'];
    const following = new URL(start);
    if (!nextUsesCursor) following.searchParams.delete('pagination');
    let hasPosition = false;
    // Retain the original filters rather than accepting GitLab's endpoint defaults.
    for (const name of continuation) {
      const value = link.searchParams.get(name);
      if (!value) continue;
      if (name !== 'cursor' && !/^[1-9]\d*$/.test(value)) throw invalid();
      following.searchParams.set(name, value);
      hasPosition = true;
    }
    if (!hasPosition) throw invalid();
    return following;
  }

  async all<T>(path: string, query: Query = {}, keyset = false) {
    const items: T[] = [];
    for await (const batch of this.batches<T>(path, query, keyset)) items.push(...batch);
    return items;
  }

  link(value: string) {
    if (!value) return '';
    try {
      const parsed = new URL(value, this.base);
      return parsed.origin === this.base.origin && parsed.pathname.startsWith(this.base.pathname) &&
        !parsed.password && !parsed.username ? parsed.href : '';
    } catch { return ''; }
  }

  private avatar(value: string | null | undefined) {
    if (!value) return '';
    const local = this.link(value);
    if (local) return local;
    try {
      const url = new URL(value, this.base);
      if (url.protocol === 'http:' && !url.port) url.protocol = 'https:';
      return !url.username && !url.password && avatarOrigins.includes(url.origin) && url.pathname.startsWith('/avatar/') ? url.href : '';
    } catch { return ''; }
  }

  private person = ({ id, name, username, avatar_url }: RawPerson): Person => {
    const avatarUrl = this.avatar(avatar_url);
    return { id, name, username, ...(avatarUrl && { avatarUrl }) };
  };

  projectFromUrl(url: string, marker: string) {
    const safe = this.link(url);
    if (!safe) return '';
    const path = new URL(safe).pathname.slice(this.base.pathname.length);
    const at = path.lastIndexOf(marker);
    try { return at === -1 ? '' : decodeURIComponent(path.slice(0, at)); } catch { return ''; }
  }

  private workProjectPath(url: string, kind: SearchParent) {
    if (kind === 'merge_request') return this.projectFromUrl(url, '/-/merge_requests/');
    return this.projectFromUrl(url, '/-/work_items/') || this.projectFromUrl(url, '/-/issues/');
  }

  normalizeIssue(raw: RawIssue, projectName?: string): Issue {
    const project = projectName || raw.references?.full?.split('#')[0]?.split('/').at(-1) ||
      this.workProjectPath(raw.web_url, 'issue').split('/').at(-1) || String(raw.project_id);
    const epic = raw.moved_to_id ? undefined : epicMetadata(raw.description);
    return {
      id: raw.id, iid: raw.iid, projectId: raw.project_id, project, title: raw.title, url: this.link(raw.web_url),
      state: raw.state, labels: raw.labels ?? [], assignees: (raw.assignees ?? (raw.assignee ? [raw.assignee] : [])).map(this.person),
      milestone: raw.milestone ? this.normalizeMilestone(raw.milestone) : null, dueDate: raw.due_date ?? null,
      createdAt: raw.created_at, updatedAt: raw.updated_at, closedAt: raw.closed_at ?? null,
      confidential: Boolean(raw.confidential),
      author: raw.author ? this.person(raw.author) : null,
      ...(raw.time_stats && { time: { estimate: raw.time_stats.time_estimate, spent: raw.time_stats.total_time_spent } }),
      ...(epic ? { epic } : {}),
    };
  }

  user = async () => this.person(await this.rest<RawPerson>('user'));

  async userProfile(username: string): Promise<UserProfile | null> {
    if (!reviewUsername.test(username)) throw new HttpError(422, 'Enter a valid GitLab username.');
    const users = await this.rest<RawPerson[]>('users', { username });
    const user = users.find(user => user.username.toLowerCase() === username.toLowerCase());
    if (!user) return null;
    const person = this.person(user);
    return { ...person, avatarUrl: person.avatarUrl ?? '', webUrl: this.link(user.web_url ?? '') };
  }

  async project(id: number) { return asProject(await this.rest<RawProject>(`projects/${id}`)); }

  async writableBranches(id: number): Promise<string[]> {
    const branches = await this.all<{ name: string; can_push: boolean }>(`projects/${id}/repository/branches`);
    return branches.filter(branch => branch.can_push).map(branch => branch.name);
  }

  async issue(ref: IssueRef) {
    return this.normalizeIssue(await this.rest<RawIssue>(`projects/${ref.projectId}/issues/${ref.iid}`));
  }

  async issueRecord(ref: IssueRef) {
    const raw = await this.rest<RawIssue>(`projects/${ref.projectId}/issues/${ref.iid}`);
    return { issue: this.normalizeIssue(raw), subscribed: raw.subscribed };
  }

  setIssueSubscription(ref: IssueRef, enabled: boolean) {
    return this.rest(`projects/${ref.projectId}/issues/${ref.iid}/${enabled ? 'subscribe' : 'unsubscribe'}`, {}, 'POST');
  }

  async issueTime(ref: IssueRef) {
    const raw = await this.rest<NonNullable<RawIssue['time_stats']>>(`projects/${ref.projectId}/issues/${ref.iid}/time_stats`);
    return { estimate: raw.time_estimate, spent: raw.total_time_spent };
  }

  async setIssueTime(ref: IssueRef, operation: 'time_estimate' | 'reset_time_estimate' | 'add_spent_time', duration?: string) {
    const raw = await this.rest<NonNullable<RawIssue['time_stats']>>(`projects/${ref.projectId}/issues/${ref.iid}/${operation}`, {}, 'POST',
      duration === undefined ? undefined : { duration });
    return { estimate: raw.time_estimate, spent: raw.total_time_spent };
  }

  normalizeMilestone(raw: RawMilestone): Milestone {
    return { ...asMilestone(raw), url: this.link(raw.web_url ?? '') };
  }

  normalizeMerge(raw: RawMerge, roles: string[] = []): MergeRequest {
    return {
      id: raw.id, iid: raw.iid, projectId: raw.target_project_id ?? raw.project_id, title: raw.title,
      draft: raw.draft ?? Boolean(raw.work_in_progress), roles, updatedAt: raw.updated_at, url: this.link(raw.web_url),
      project: this.projectFromUrl(raw.web_url, '/-/merge_requests/').split('/').at(-1) ||
        raw.references?.full?.split('!')[0]?.split('/').at(-1) || String(raw.target_project_id ?? raw.project_id ?? ''),
    };
  }

  normalizeWork(ref: WorkRef, raw: RawIssue | RawMerge): WorkDetail {
    const issue = ref.kind === 'issue' ? this.normalizeIssue(raw as RawIssue) : undefined;
    const merge = ref.kind === 'merge_request' ? raw as RawMerge : undefined;
    const projectPath = this.workProjectPath(raw.web_url, ref.kind) ||
      raw.references?.full?.split(ref.kind === 'issue' ? '#' : '!')[0] || '';
    const mergeCommit = merge?.state === 'merged' ? [merge.merge_commit_sha, merge.squash_commit_sha].find(isCommitSha) : undefined;
    return {
      ...ref, title: raw.title, description: issue?.epic ? visibleEpicDescription(raw.description ?? '') : raw.description ?? '',
      state: raw.state ?? 'opened', project: projectPath.split('/').at(-1) || String(ref.projectId), projectPath,
      url: this.link(raw.web_url), author: raw.author ? this.person(raw.author) : null,
      createdAt: raw.created_at ?? raw.updated_at, updatedAt: raw.updated_at, labels: raw.labels ?? [],
      assignees: issue?.assignees ?? (merge?.assignees ?? []).map(this.person), reviewers: (merge?.reviewers ?? []).map(this.person),
      milestone: raw.milestone ? this.normalizeMilestone(raw.milestone) : null, dueDate: issue?.dueDate ?? null, epic: issue?.epic,
      ...(merge ? { reviewChecklist: readReviewChecklist(merge.description ?? ''),
        branches: { source: merge.source_branch ?? '', target: merge.target_branch ?? '', draft: Boolean(merge.draft ?? merge.work_in_progress) },
        ...(typeof merge.merge_when_pipeline_succeeds === 'boolean' && { autoMerge: {
          enabled: merge.merge_when_pipeline_succeeds, canMerge: merge.user?.can_merge === true, head: mergeHead(merge),
        } }),
        ...(mergeCommit && { mergeCommit }) } : {}),
      editable: false, canComment: false, canPlan: false,
    };
  }

  async workDetail(ref: WorkRef, checkRebase = false) {
    if (ref.kind === 'merge_request' && checkRebase) {
      const raw = await this.rest<RawMerge>(workPath(ref), rebaseQuery);
      const work = this.normalizeWork(ref, raw);
      const rebaseBlockedReason = await this.mergeRebaseBlocker(ref.projectId, raw).catch(() => 'GitLab could not verify the branch state or permissions.');
      return { ...work, rebaseBlockedReason };
    }
    return this.normalizeWork(ref, await this.rest<RawIssue | RawMerge>(workPath(ref)));
  }

  private async mergeRebaseBlocker(targetProject: number, merge: RawMerge): Promise<string | null> {
    const { source_project_id: project, source_branch: source, target_branch: target, diverged_commits_count: behind } = merge;
    if (merge.state !== 'opened') return 'Only open merge requests can be rebased.';
    if (merge.rebase_in_progress === true) return 'A rebase is already in progress.';
    if (!project || !source || !target) {
      return 'GitLab could not find both branches with commits.';
    }
    const unknown = 'GitLab could not confirm that this branch can be rebased.';
    const upToDate = 'The source branch is up to date with the target branch.';
    const conflicts = merge.has_conflicts === true || merge.merge_status === 'cannot_be_merged' || merge.detailed_merge_status === 'conflict';
    const checkAncestry = conflicts || merge.detailed_merge_status === 'commits_status';
    if (merge.rebase_in_progress !== false || behind === undefined || behind < 0) return unknown;
    if (!checkAncestry) {
      if (behind === 0) return upToDate;
      if (['checking', 'unchecked', 'cannot_be_merged_recheck'].includes(merge.merge_status ?? '')) {
        return 'GitLab is checking whether the branches have conflicts.';
      }
      if (merge.merge_status !== 'can_be_merged') return unknown;
    }

    // GitLab's branch search treats $ as syntax. Search the literal prefix and compare the full name.
    const prefix = source.split('$', 1)[0];
    const search = prefix === source ? `^${source}$` : `^${prefix}`;
    for await (const branches of this.batches<{ name: string; can_push: boolean; protected: boolean; commit?: { id: string } }>(`projects/${project}/repository/branches`, { search })) {
      const branch = branches.find(branch => branch.name === source);
      if (!branch) continue;
      if (checkAncestry) {
        // GitLab's conflict flag also covers merge requests with no source commits to merge.
        const head = branch.commit?.id;
        if (!isCommitSha(head)) return unknown;
        const base = await this.rest<{ id: string }>(`projects/${targetProject}/repository/merge_base`, {
          'refs[]': [head, `refs/heads/${target}`],
        }).catch(error => {
          if (error instanceof GitLabError && [400, 404].includes(error.status)) return null;
          throw error;
        });
        if (!isCommitSha(base?.id)) return unknown;
        if (behind === 0) return upToDate;
        if (base.id !== head) return conflicts ? 'The source and target branches have conflicts.' : unknown;
      }
      if (branch.can_push !== true) return 'You do not have permission to push to the source branch.';
      if (branch.protected === false) return null;
      if (branch.protected !== true) return 'GitLab could not verify the source branch protection.';
      for await (const rules of this.batches<{ name: string; allow_force_push: boolean }>(`projects/${project}/protected_branches`)) {
        if (rules.some(rule => rule.allow_force_push === true && matchesProtectedBranch(source, rule.name))) return null;
      }
      return 'The source branch is protected from force pushes.';
    }
    return 'GitLab could not find the source branch.';
  }

  async mergeRebaseStatus(ref: IssueRef): Promise<MergeRebaseStatus> {
    const data = await this.rest<{ state?: WorkState; rebase_in_progress?: boolean; merge_error?: string | null }>(
      workPath({ ...ref, kind: 'merge_request' }), { include_rebase_in_progress: true });
    if (typeof data?.rebase_in_progress !== 'boolean') throw new HttpError(502, 'GitLab did not report the rebase status.');
    return { state: data.state, inProgress: data.rebase_in_progress, error: data.merge_error || undefined };
  }

  async rebaseMerge(ref: IssueRef) {
    const path = workPath({ ...ref, kind: 'merge_request' });
    const merge = await this.rest<RawMerge>(path, rebaseQuery);
    if (merge.state === 'opened' && merge.rebase_in_progress === true) return;
    try {
      const reason = await this.mergeRebaseBlocker(ref.projectId, merge);
      if (reason) throw new HttpError(422, reason);
      const data = await this.rest<{ rebase_in_progress?: boolean }>(path + '/rebase', {}, 'PUT');
      if (typeof data?.rebase_in_progress !== 'boolean') throw new HttpError(502, 'GitLab did not confirm that the rebase was queued.');
    } catch (error) {
      if (error instanceof GitLabError && error.status === 403) {
        throw new HttpError(403, 'GitLab refused to rebase the source branch. Check that the branch exists and that you can force-push to it.');
      }
      throw error;
    }
  }

  async editAutoMerge(ref: IssueRef, edit: AutoMergeEdit): Promise<AutoMergeResult> {
    const path = workPath({ ...ref, kind: 'merge_request' });
    const read = () => this.rest<RawMerge>(path);
    const current = await read();
    const existing = autoMergeResult(current, edit.enabled);
    if (existing) return existing;
    if (current.state !== 'opened') throw new HttpError(422, 'Only open merge requests can use auto-merge.');
    if (typeof current.merge_when_pipeline_succeeds !== 'boolean') throw new HttpError(502, 'GitLab did not report the auto-merge status.');

    let updated: RawMerge | undefined;
    if (edit.enabled) {
      if (!current.user?.can_merge) throw new HttpError(403, 'You do not have permission to merge into the target branch.');
      if (current.draft ?? current.work_in_progress) throw new HttpError(422, 'Mark the merge request as ready before enabling auto-merge.');
      const stale = () => new HttpError(409, 'The source commit or target branch changed. Refresh the merge request before enabling auto-merge.');
      if (!isCommitSha(edit.expectedHead) || mergeHead(current) !== edit.expectedHead || current.target_branch !== edit.expectedTarget) throw stale();
      try {
        // Older GitLab versions only recognize the legacy flag. Both flags request the same operation on current versions.
        updated = await this.rest<RawMerge>(path + '/merge', {}, 'PUT', {
          auto_merge: true, merge_when_pipeline_succeeds: true, sha: edit.expectedHead,
        });
      } catch (error) {
        if (error instanceof GitLabError && error.status === 409) throw stale();
        if (error instanceof GitLabError && error.status === 405) {
          throw new HttpError(422, 'GitLab cannot enable auto-merge in the current state. Check the merge requirements in GitLab.');
        }
        if (error instanceof GitLabError && error.status === 401) throw new HttpError(403, 'GitLab refused permission to merge this request.');
        throw error;
      }
    } else {
      try {
        updated = await this.rest<RawMerge>(path + '/cancel_auto_merge', {}, 'POST');
      } catch (error) {
        if (!(error instanceof GitLabError) || ![404, 409].includes(error.status)) throw error;
        if (error.status === 404) {
          const legacy = await this.rest<{ status?: string; http_status?: number }>(path + '/cancel_merge_when_pipeline_succeeds', {}, 'POST')
            .catch(error => {
              if (error instanceof GitLabError && error.status === 401) throw new HttpError(403, 'GitLab refused permission to cancel auto-merge.');
              throw error;
            });
          if (legacy?.status === 'error' && legacy.http_status === 429) throw new GitLabError(429);
        }
      }
    }
    const result = autoMergeResult(updated, edit.enabled) ?? autoMergeResult(await read(), edit.enabled);
    if (!result) throw new HttpError(422, edit.enabled ? 'GitLab did not enable auto-merge. Check the merge requirements in GitLab.' : 'GitLab did not cancel auto-merge.');
    return result;
  }

  private normalizeDiscussion(raw: RawDiscussion): Discussion {
    return { id: raw.id, notes: raw.notes.map((note): DiscussionNote => {
      const path = note.position?.new_path || note.position?.old_path;
      return {
        id: note.id, body: note.body, author: note.author ? this.person(note.author) : null,
        createdAt: note.created_at, updatedAt: note.updated_at, system: Boolean(note.system),
        internal: Boolean(note.internal || note.confidential), resolved: Boolean(note.resolved), resolvable: Boolean(note.resolvable),
        ...(path ? { position: { path, line: note.position?.new_line ?? note.position?.old_line ?? null,
          newLine: note.position?.new_line, oldLine: note.position?.old_line, head: note.position?.head_sha } } : {}),
      };
    }) };
  }

  async discussions(ref: WorkRef) {
    const rows = await this.all<RawDiscussion>(workPath(ref) + '/discussions');
    return rows.map(row => this.normalizeDiscussion(row)).filter(row => row.notes.length)
      .sort((a, b) => a.notes[0].createdAt.localeCompare(b.notes[0].createdAt));
  }

  async discussion(ref: WorkRef, thread: string) {
    return this.normalizeDiscussion(await this.rest<RawDiscussion>(workPath(ref) + '/discussions/' + encodeURIComponent(thread)));
  }

  async *commentTargets(kind: WorkRef['kind'], viewer: number, after: string, before: string, includeEmpty = false): AsyncGenerator<CommentTarget[]> {
    const route = kind === 'issue' ? 'issues' : 'merge_requests';
    for await (const batch of this.batches<RawIssue | RawMerge>(route, {
      scope: 'all', state: 'all', non_archived: true, order_by: 'updated_at', sort: 'desc', updated_after: after, updated_before: before,
    })) {
      yield batch.flatMap(raw => {
        const mr = raw as RawMerge;
        const issue = raw as RawIssue;
        const projectId = kind === 'merge_request' ? mr.target_project_id ?? mr.project_id : issue.project_id;
        const url = this.link(raw.web_url);
        const project = this.workProjectPath(url, kind).split('/').at(-1);
        if (!projectId || !project || !raw.iid || !includeEmpty && (raw.user_notes_count === 0 || issue.moved_to_id)) return [];
        return [{ ref: { kind, projectId, iid: raw.iid }, url, project, title: raw.title, updatedAt: raw.updated_at,
          subscribed: raw.subscribed, hasNotes: !issue.moved_to_id && raw.user_notes_count !== 0,
          participant: raw.author?.id === viewer || issue.assignee?.id === viewer ||
            Boolean(raw.assignees?.some(person => person.id === viewer) || mr.reviewers?.some(person => person.id === viewer)),
        } satisfies CommentTarget];
      });
    }
  }

  async hasParticipant(ref: WorkRef, viewer: number) {
    for await (const batch of this.batches<RawPerson>(workPath(ref) + '/participants')) {
      if (batch.some(person => person.id === viewer)) return true;
    }
    return false;
  }

  async workSubscribed(ref: WorkRef) {
    return (await this.rest<{ subscribed?: boolean }>(workPath(ref))).subscribed === true;
  }

  normalizeMilestoneDetail(ref: MilestoneRef, raw: RawMilestone): MilestoneDetail {
    return { milestone: { ...this.normalizeMilestone(raw), scope: { namespace: ref.namespace, ownerId: ref.ownerId } },
      description: raw.description ?? '', updatedAt: raw.updated_at ?? '', editable: false };
  }

  async milestoneDetail(ref: MilestoneRef) {
    return this.normalizeMilestoneDetail(ref, await this.rest<RawMilestone>(milestonePath(ref)));
  }

  async milestoneItems(ref: MilestoneRef, title: string): Promise<MilestoneItems> {
    const root = `${ref.namespace}s/${ref.ownerId}`;
    const [issues, merges] = await Promise.all([
      this.all<RawIssue>(root + '/issues', { milestone: title, scope: 'all' }),
      this.all<RawMerge>(root + '/merge_requests', { milestone: title, scope: 'all' }),
    ]);
    return {
      issues: issues.filter(issue => issue.milestone?.id === ref.id && !issue.moved_to_id).map(issue => this.normalizeIssue(issue)),
      merges: merges.filter(merge => merge.milestone?.id === ref.id).map(merge => this.normalizeMerge(merge)),
    };
  }

  async personalIssues(options: { all: true }): Promise<Issue[]>;
  async personalIssues(options?: { q?: string; page?: number; size?: number; state?: IssueStateFilter; orderBy?: IssueDateOrder }): Promise<Page<Issue>>;
  async personalIssues(options: { q?: string; page?: number; size?: number; state?: IssueStateFilter; orderBy?: IssueDateOrder; all?: boolean } = {}) {
    const iid = options.q?.match(/^#(\d+)$/)?.[1];
    const query: Query = { scope: 'assigned_to_me', state: options.state ?? 'opened', non_archived: false, order_by: options.orderBy ?? 'updated_at', sort: 'desc',
      search: iid ? undefined : options.q || undefined, 'iids[]': iid };
    if (options.all) return (await this.all<RawIssue>('issues', query)).map(raw => this.normalizeIssue(raw));
    const page = await this.page<RawIssue>('issues', query, options.page ?? 1, options.size);
    return { ...page, items: page.items.map(raw => this.normalizeIssue(raw)) };
  }

  private normalizeBoardIssues(issues: RawIssue[]) {
    return issues.filter(issue => !issue.moved_to_id).map(issue => this.normalizeIssue(issue));
  }

  async personalBoardPage(page: number): Promise<Page<Issue>> {
    const result = await this.page<RawIssue>('issues', personalBoardQuery, page, 100);
    const items = this.normalizeBoardIssues(result.items);
    return { ...result, items, total: items.length === result.items.length ? result.total : null };
  }

  async personalBoardIssues(publish?: (first: Issue[]) => void) {
    const issues: Issue[] = [];
    for await (const batch of this.batches<RawIssue>('issues', personalBoardQuery)) {
      const items = this.normalizeBoardIssues(batch);
      if (!issues.length && items.length) publish?.(items);
      issues.push(...items);
    }
    return issues;
  }

  async todos(state: 'pending' | 'done', action?: string): Promise<Todo[]> {
    return this.normalizeTodos(await this.all<RawTodo>('todos', { state, action }));
  }

  async todoPage(state: 'pending' | 'done', page: number, size = 25) {
    const result = await this.page<RawTodo>('todos', { state }, page, size);
    const items = this.normalizeTodos(result.items);
    return { ...result, items, total: items.length === result.items.length ? result.total : null };
  }

  async desktopTodos(since: number, states: Todo['state'][] = ['pending', 'done']) {
    const items = new Map<number, Todo>();
    // Read completed items second so that a To-do completed during the poll is still picked up.
    for (const state of states) {
      for await (const batch of this.batches<RawTodo>('todos', { state }, false, 25)) {
        const recent = batch.filter(item => Date.parse(item.created_at) >= since);
        for (const item of this.normalizeTodos(recent, true)) items.set(item.id, item);
        // GitLab lists the newest To-dos first. An empty page can contain filtered entries.
        if (batch.length && batch.every(item => Date.parse(item.created_at) < since)) break;
      }
    }
    return [...items.values()];
  }

  private normalizeTodos(result: RawTodo[], includeUntitled = false) {
    return result.flatMap(raw => {
      const title = raw.target?.title ?? raw.target?.name ?? '';
      const url = this.link(raw.target_url);
      const kind = url.includes('/-/merge_requests/') ? 'merge_request' : url.includes('/-/issues/') || url.includes('/-/work_items/') ? 'issue' : undefined;
      const anchor = url.match(/#note_(\d+)$/)?.[1];
      const noteId = anchor ? Number(anchor) : raw.note?.id;
      return includeUntitled || title && url ? [{
        id: raw.id, title, url, project: raw.project?.name ?? raw.group?.name ?? 'GitLab',
        author: raw.author ? this.person(raw.author) : { id: 0, name: 'GitLab', username: '' },
        action: raw.action_name, state: raw.state, createdAt: raw.created_at, targetType: raw.target_type,
        ref: kind && raw.project?.id && raw.target?.iid ? { kind, projectId: raw.project.id, iid: raw.target.iid } : undefined,
        noteId,
      } satisfies Todo] : [];
    });
  }

  async personalMerges(username: string, state: MergeState, preview?: Promise<MergePreview | undefined>,
    publish?: (items: MergeRequest[]) => void, checklistReader: GitLabReader = this) {
    const items = new Map<number, MergeRequest>();
    const query = { state, order_by: 'updated_at', sort: 'desc', non_archived: false };
    const add = (raw: RawMerge, role: string) => {
      if (raw.state && raw.state !== state) return;
      const current = items.get(raw.id);
      if (!current) items.set(raw.id, this.normalizeMerge(raw, [role]));
      else if (!current.roles.includes(role)) current.roles.push(role);
    };
    const snapshot = () => [...items.values()].map(item => ({ ...item, roles: [...item.roles].sort() }))
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id - a.id);
    const checklist = async () => {
      const handle = username.toLowerCase();
      // Narrow the history search to this user's mentions before parsing review checklists.
      const search = state === 'opened' ? 'Needs' : '@' + handle;
      for await (const batch of checklistReader.batches<RawMerge>('merge_requests', { ...query, scope: 'all', search, in: 'description' })) {
        for (const raw of batch) {
          if (readReviewChecklist(raw.description ?? '').some(entry =>
            entry.username.toLowerCase() === handle && (state !== 'opened' || !entry.completed))) {
            add(raw, 'Review requested');
          }
        }
      }
    };
    const loadRoles = async () => {
      const first = await preview;
      if (first) {
        for (const scope of Object.keys(mergeScopes) as MergeScope[]) {
          for (const raw of first[scope]?.items ?? []) add(raw, mergeScopes[scope]);
        }
        if (items.size) publish?.(snapshot());
      }
      await Promise.all((Object.keys(mergeScopes) as MergeScope[]).map(async scope => {
        if (first?.[scope] && !first[scope].hasMore) return;
        for await (const batch of this.batches<RawMerge>('merge_requests', { ...query, scope })) {
          for (const raw of batch) add(raw, mergeScopes[scope]);
          if (items.size) publish?.(snapshot());
        }
      }));
    };
    await Promise.all([loadRoles(), checklist()]);
    return snapshot();
  }

  async group(id: number): Promise<Pick<Group, 'id' | 'name' | 'path'>> {
    const group = await this.rest<{ id: number; name: string; full_path: string }>(`groups/${id}`);
    return { id: group.id, name: group.name, path: group.full_path };
  }

  async isOwner(group: number, user: number) {
    try {
      const value = await this.rest<{ access_level: number }>(`groups/${group}/members/all/${user}`);
      return value.access_level === 50;
    } catch (error) {
      if (error instanceof GitLabError && [403, 404].includes(error.status)) return false;
      throw error;
    }
  }

  async *groupProjectPages(group: Pick<Group, 'id' | 'path'>) {
    for await (const raw of this.batches<RawProject>(`groups/${group.id}/projects`, {
      include_subgroups: true, with_shared: false, archived: false, with_issues_enabled: true,
    })) yield raw.filter(project => !project.archived && project.issues_enabled !== false && project.issues_access_level !== 'disabled' &&
      project.path_with_namespace.startsWith(group.path + '/')).map(asProject);
  }

  async projects(group: Pick<Group, 'id' | 'path'>): Promise<Project[]> {
    const projects: Project[] = [];
    for await (const page of this.groupProjectPages(group)) projects.push(...page);
    return projects;
  }

  async searchProjects() {
    const projects: Project[] = [];
    for await (const batch of this.searchProjectPages()) projects.push(...batch);
    return projects;
  }

  async findProjects(search: string, page: number): Promise<Page<Project & { url: string }>> {
    const item = (project: RawProject) => ({ ...asProject(project), url: this.link(project.web_url ?? '') });
    const id = Number(/^#?(\d+)$/.exec(search)?.[1]);
    if (Number.isSafeInteger(id) && id > 0 && page === 1) {
      try { return { items: [item(await this.rest<RawProject>(`projects/${id}`))], total: 1, hasMore: false }; }
      catch (error) { if (!(error instanceof GitLabError) || ![403, 404].includes(error.status)) throw error; }
    }
    const result = await this.page<RawProject>('projects', { search: search || undefined, order_by: 'path', sort: 'asc' }, page);
    return { ...result, items: result.items.map(item) };
  }

  async projectNotification(projectId: number): Promise<NotificationSnapshot> {
    const own = await this.rest<NotificationSettings>(`projects/${projectId}/notification_settings`);
    return this.resolveProjectNotification(projectId, own);
  }

  private async resolveProjectNotification(projectId: number, own: NotificationSettings): Promise<NotificationSnapshot> {
    const valid = (settings: NotificationSettings) => {
      if (!['global','custom','disabled','watch','participating','mention'].includes(settings?.level)) {
        throw new HttpError(502, 'GitLab returned an unsupported notification level.');
      }
      return settings;
    };
    const resolved = (effective: NotificationSettings, source: string) =>
      ({ own, effective, source, version: notificationVersion(own, effective, source) });
    if (valid(own).level !== 'global') return resolved(own, 'Project');
    const project = await this.rest<RawProject>(`projects/${projectId}`);
    if (!project.namespace || project.namespace.kind === 'group' && !project.namespace.id) throw new HttpError(502, 'GitLab did not return the project namespace.');
    let group = project.namespace.kind === 'group' ? project.namespace.id : null;
    const seen = new Set<number>();
    while (group) {
      if (seen.has(group) || seen.size >= 32) throw new HttpError(502, 'GitLab returned an invalid group hierarchy.');
      seen.add(group);
      const [settings, metadata]: [NotificationSettings, { parent_id: number | null; full_path: string }] = await Promise.all([
        this.rest<NotificationSettings>(`groups/${group}/notification_settings`),
        this.rest<{ parent_id: number | null; full_path: string }>(`groups/${group}`),
      ]);
      if (valid(settings).level !== 'global') return resolved(settings, `Group · ${metadata.full_path}`);
      if (metadata.parent_id === undefined) throw new HttpError(502, 'GitLab did not return the parent group.');
      group = metadata.parent_id;
    }
    const global = valid(await this.rest<NotificationSettings>('notification_settings'));
    if (global.level === 'global') throw new HttpError(502, 'GitLab could not resolve inherited settings.');
    return resolved(global, 'Global');
  }

  async editProjectNotification(project: number, edit: NotificationEdit): Promise<NotificationSnapshot> {
    const current = await this.projectNotification(project);
    if (current.version !== edit.expectedVersion) throw new HttpError(409, 'Notification settings changed in GitLab. Refresh the settings and try again.');
    if (edit.inherit && current.own.level === 'global') return current;
    if (edit.event && !['custom', 'global'].includes(current.own.level)) throw new HttpError(422, 'Switch the project to Custom before editing events.');
    const fields: Record<string, boolean | 'custom' | 'global'> = notificationFields(current, edit);
    const own = await this.rest<NotificationSettings>(`projects/${project}/notification_settings`, {}, 'PUT', fields);
    if (own?.level !== fields.level || Object.entries(fields).some(([key, value]) => key !== 'level' && own.events?.[key] !== value)) {
      throw new HttpError(409, 'GitLab did not confirm the notification changes. Refresh the settings and try again.');
    }
    return this.resolveProjectNotification(project, own);
  }

  async workspaceGantt(source: GanttSource) {
    if (!Number.isSafeInteger(source.project) || source.project <= 0 || !packagePart.test(source.packageName) || !packagePart.test(source.filename)) {
      throw new HttpError(422, 'Enter a valid project ID and package filename.');
    }
    for await (const batch of this.batches<{ name: string; version: string }>(`projects/${source.project}/packages`, {
      package_type: 'generic', package_name: source.packageName, order_by: 'created_at', sort: 'desc',
    })) {
      const latest = batch.find(item => item.name === source.packageName && packagePart.test(item.version));
      if (latest) return this.ganttArchive(this.url(`projects/${source.project}/packages/generic/${source.packageName}/${latest.version}/${source.filename}`));
    }
    throw new HttpError(404, 'GitLab has no matching Gantt package.');
  }

  protected async ganttArchive(target: URL) {
    return (await this.http<{ archive: string }>(target)).data;
  }

  async *searchProjectPages() {
    for await (const batch of this.batches<RawProject>('projects', { membership: true, order_by: 'id', sort: 'asc' }, true)) {
      yield batch.map(asProject);
    }
  }

  searchItems(project: number, parent: SearchParent, after: string | undefined, before: string) {
    return this.batches<SearchItem>(itemPath(project, parent), {
      scope: 'all', order_by: 'created_at', sort: 'asc',
      updated_after: after, updated_before: before,
    }, parent === 'issue');
  }

  indexPages(project: number, parent: SearchParent, after: string | undefined, before: string, resume?: string,
    window?: { start: string; end: string }) {
    return this.batchPages<SearchItem & (RawIssue | RawMerge)>(itemPath(project, parent), {
      scope: 'all', order_by: 'created_at', sort: 'asc',
      updated_after: after, updated_before: before, created_after: window?.start, created_before: window?.end,
    }, parent === 'issue' && !window, 100, resume);
  }

  private async desktopQuery<T>(operation: string, variables: object) {
    const { data } = await this.http<{ data?: T; errors?: unknown[] }>(new URL(this.base.pathname + 'api/graphql', this.base),
      'POST', { operation, variables });
    if (!data.data || data.errors?.length) throw new HttpError(400, 'GitLab does not support this GraphQL query.');
    return data.data;
  }

  async personalMergePreview(): Promise<MergePreview> {
    type Node = { id: string; iid: string; title: string; draft: boolean; updatedAt: string; webUrl: string; project: { id: string } };
    type Connection = { nodes: Node[]; pageInfo: { hasNextPage: boolean } };
    const { currentUser } = await this.desktopQuery<{ currentUser: {
      authoredMergeRequests: Connection; assignedMergeRequests: Connection; reviewRequestedMergeRequests: Connection;
    } | null }>('review_roles', {});
    if (!currentUser) throw new HttpError(401, 'Your GitLab authorization expired. Sign in again.');
    const preview = ({ nodes, pageInfo }: Connection) => ({
      items: nodes.map(node => ({
        id: Number(node.id.split('/').at(-1)), iid: Number(node.iid), title: node.title, draft: node.draft,
        updated_at: node.updatedAt, web_url: node.webUrl, project_id: Number(node.project.id.split('/').at(-1)),
      })),
      hasMore: pageInfo.hasNextPage,
    });
    return {
      created_by_me: preview(currentUser.authoredMergeRequests),
      assigned_to_me: preview(currentUser.assignedMergeRequests),
      reviews_for_me: preview(currentUser.reviewRequestedMergeRequests),
    };
  }

  async indexMergeCursor(project: Project, after: string | undefined, before: string, cursor?: string) {
    type Node = { iid: string; title: string; description: string | null; webUrl: string; updatedAt: string; userNotesCount: number; state: WorkState;
      author?: { id: string }; assignees?: { nodes: { id: string }[] }; labels?: { nodes: { title: string }[] } };
    const result = await this.desktopQuery<{ project: { mergeRequests: {
      nodes: Node[]; pageInfo: { hasNextPage: boolean; endCursor: string | null };
    } } | null }>('index_merges', { path: project.path, cursor, after, before });
    if (!result.project) throw new HttpError(404, 'This project is unavailable.');
    const { nodes, pageInfo } = result.project.mergeRequests;
    if (pageInfo.hasNextPage && (!pageInfo.endCursor || pageInfo.endCursor === cursor)) {
      throw new HttpError(502, 'GitLab returned an invalid merge request cursor.');
    }
    return { items: nodes.map(node => ({ iid: Number(node.iid), title: node.title, description: node.description,
      web_url: node.webUrl, updated_at: node.updatedAt, user_notes_count: node.userNotesCount, state: node.state,
      author: node.author && { id: Number(node.author.id.split('/').at(-1)) },
      assignees: node.assignees?.nodes.map(user => ({ id: Number(user.id.split('/').at(-1)) })),
      labels: node.labels?.nodes.map(label => label.title) })),
    next: pageInfo.hasNextPage ? pageInfo.endCursor ?? undefined : undefined };
  }

  searchPreview(parent: SearchParent, query: string, iid?: number) {
    return this.page<SearchItem & { project_id: number }>(parent === 'issue' ? 'issues' : 'merge_requests', {
      scope: 'all', order_by: 'updated_at', sort: 'desc', search: iid === undefined ? query : undefined,
      'iids[]': iid,
      issue_type: parent === 'issue' ? 'issue' : undefined,
      non_archived: false,
    }, 1, 20);
  }

  projectSearchPreview(project: number, parent: SearchParent, query: string, filters: SearchFilters) {
    return this.page<SearchItem & { project_id: number }>(itemPath(project, parent), {
      scope: 'all', order_by: 'updated_at', sort: 'desc', search: query || undefined,
      state: singleSelection(filters.states, filters.state), author_id: filters.author, assignee_id: filters.assignee,
      labels: filters.label?.includes(',') ? undefined : filters.label,
      updated_after: filters.updatedFrom, updated_before: filters.updatedTo,
      issue_type: parent === 'issue' ? 'issue' : undefined,
    }, 1, 20);
  }

  searchItem(project: number, parent: SearchParent, iid: number) {
    return this.rest<SearchItem>(`${itemPath(project, parent)}/${iid}`);
  }

  searchNote(project: number, parent: SearchParent, iid: number, note: number) {
    return this.rest<SearchNote>(`${itemPath(project, parent)}/${iid}/notes/${note}`);
  }

  async fullAccessProjects(projects: Project[]): Promise<number[]> {
    const ids = new Set(projects.map(project => project.id));
    if (!ids.size) return [];
    const result: number[] = [];
    for await (const batch of this.batches<RawProject>('projects', { min_access_level: 15, archived: false, order_by: 'id', sort: 'asc' }, true)) {
      for (const project of batch) if (ids.has(project.id) && project.issues_enabled !== false && project.issues_access_level !== 'disabled') result.push(project.id);
    }
    return result;
  }

  async issuePermissions(project: Project, iid: number) {
    const result = await this.http<{
      data?: { project?: { issue?: { userPermissions: { readIssue: boolean; updateIssue: boolean; adminIssue: boolean } } } };
      errors?: object[];
    }>(new URL('api/graphql', this.base), 'POST', { query: gqlPermission, variables: { path: project.path, iid: String(iid) } });
    if (result.data.errors?.length) throw new HttpError(502, 'GitLab could not check issue permissions.');
    return result.data.data?.project?.issue?.userPermissions;
  }

  async workPermissions(work: WorkDetail) {
    if (!work.projectPath) return { editable: false, canComment: false, canPlan: false };
    const field = work.kind === 'issue' ? 'issue' : 'mergeRequest';
    const edit = work.kind === 'issue' ? 'updateIssue' : 'updateMergeRequest';
    const result = await this.http<{ data?: { project?: { item?: { userPermissions?: Record<string, boolean> } } }; errors?: object[] }>(
      new URL('api/graphql', this.base), 'POST', {
        query: `query PrismWorkPermissions($path: ID!, $iid: String!) {
          project(fullPath: $path) { item: ${field}(iid: $iid) { userPermissions { ${edit} createNote ${work.kind === 'issue' ? 'adminIssue' : ''} } } }
        }`,
        variables: { path: work.projectPath, iid: String(work.iid) },
      });
    if (result.data.errors?.length) throw new HttpError(502, 'GitLab could not check item permissions.');
    const permissions = result.data.data?.project?.item?.userPermissions;
    return { editable: Boolean(permissions?.[edit]), canComment: Boolean(permissions?.createNote), canPlan: Boolean(permissions?.adminIssue) };
  }

  async workOptions(project: number): Promise<WorkOptions> {
    const [labels, people, milestones] = await Promise.all([
      this.projectLabels(project), this.assignees(project), this.milestones(project),
    ]);
    return { labels, people, milestones };
  }

  private async projectLabels(project: number) {
    const labels = await this.all<{ name: string; color: string; archived?: boolean }>(`projects/${project}/labels`, { include_ancestor_groups: true });
    return labels.filter(label => !label.archived).map(({ name, color }) => ({ name, color }));
  }

  async editWork(work: WorkDetail, patch: WorkEdit) {
    if (!work.editable) throw new HttpError(403, 'Your GitLab role cannot edit this item.');
    if (Date.parse(work.updatedAt) !== Date.parse(patch.expectedUpdatedAt)) {
      throw new HttpError(409, 'This item changed in GitLab. Reload it before saving.');
    }
    if (patch.state && !['opened', 'closed'].includes(work.state)) throw new HttpError(422, 'This merge request cannot change its state.');
    if (patch.draft !== undefined && (work.kind !== 'merge_request' || work.state !== 'opened')) {
      throw new HttpError(422, 'Only open merge requests can change their draft status.');
    }
    if ((patch.reviewerIds || patch.reviewChecklist) && work.kind !== 'merge_request') throw new HttpError(422, 'Only merge requests have reviewers.');
    if ((patch.labels || patch.assigneeIds || patch.reviewerIds || patch.reviewChecklist || patch.milestoneId !== undefined) && !canEditMetadata(work)) {
      throw new HttpError(403, 'Your GitLab role cannot edit this metadata.');
    }
    const start = patch.startDate === undefined ? work.epic?.startDate : patch.startDate;
    const due = patch.dueDate === undefined ? work.dueDate : patch.dueDate;
    if ((patch.startDate !== undefined || patch.dueDate !== undefined) && start && due && start > due) {
      throw new HttpError(422, 'The due date must be on or after the start date.');
    }
    const stateEvent = patch.state && patch.state !== work.state ? patch.state === 'closed' ? 'close' : 'reopen' : undefined;
    let description = work.epic && (patch.description !== undefined || patch.startDate !== undefined) ?
      epicDescription(patch.description ?? work.description, start ?? null) : patch.description;
    if (patch.reviewChecklist) {
      if (patch.reviewChecklist.some(entry => !reviewUsername.test(entry.username))) throw new HttpError(422, 'Use valid GitLab usernames for review requests.');
      const updated = writeReviewChecklist(description ?? work.description, patch.reviewChecklist);
      if (updated !== work.description) description = updated;
      if (description !== undefined && description.length > 50_000) throw new HttpError(422, 'The description is too long to save this review checklist.');
    }
    const title = patch.draft === undefined ? patch.title : mergeRequestTitle(patch.title ?? work.title, patch.draft);
    if (title !== undefined && (!title.trim() || title.length > 255)) {
      throw new HttpError(422, 'The title must contain between 1 and 255 characters, including any draft prefix.');
    }
    const labels = patch.labels && new Set(patch.labels);
    const add = labels ? [...labels].filter(label => !work.labels.includes(label)) : [];
    const remove = labels ? work.labels.filter(label => !labels.has(label)) : [];
    if ([...add, ...remove].some(label => label.includes(','))) throw new HttpError(422, 'GitLab cannot change labels containing a comma through this editor.');
    if (add.length) {
      const names = new Set((await this.projectLabels(work.projectId)).map(label => label.name));
      if (add.some(label => !names.has(label))) throw new HttpError(422, 'Choose labels from the project or its parent groups.');
    }
    const fields = {
      title, description, state_event: stateEvent,
      due_date: work.kind === 'issue' ? patch.dueDate : undefined,
      add_labels: add.length ? add.join(',') : undefined,
      remove_labels: remove.length ? remove.join(',') : undefined,
      assignee_ids: patch.assigneeIds,
      reviewer_ids: patch.reviewerIds,
      milestone_id: patch.milestoneId === null ? 0 : patch.milestoneId,
    };
    if (Object.values(fields).every(value => value === undefined)) return work;
    const raw = await this.rest<RawIssue | RawMerge>(workPath(work), {}, 'PUT', fields);
    const { editable, canComment, canPlan } = work;
    return { ...this.normalizeWork(work, raw), editable, canComment, canPlan };
  }

  async mergeActivity(ref: WorkRef) {
    const raw = await this.rest<RawMerge>(workPath(ref));
    const pipeline = raw.head_pipeline;
    return {
      head: raw.sha ?? raw.diff_refs?.head_sha ?? null,
      pipeline: pipeline ? { id: pipeline.id, projectId: pipeline.project_id, status: pipeline.status,
        sha: pipeline.sha, url: this.link(pipeline.web_url) } satisfies PipelineSummary : null,
    };
  }

  async mergePipeline(ref: WorkRef) { return (await this.mergeActivity(ref)).pipeline; }

  async mergeReplyBaseline(ref: WorkRef) {
    const { items } = await this.page<RawDiscussionNote>(workPath(ref) + '/notes', { order_by: 'created_at', sort: 'desc' }, 1, 1);
    const latest = items[0];
    return latest ? { id: latest.id, createdAt: latest.created_at } : null;
  }

  async hasMergeReply(ref: WorkRef, viewer: number, since: { id: number; createdAt: string } | null) {
    for await (const notes of this.batches<RawDiscussionNote>(workPath(ref) + '/notes', { order_by: 'created_at', sort: 'desc' }, false, 25)) {
      for (const note of notes) {
        if (since && Date.parse(note.created_at) < Date.parse(since.createdAt)) return false;
        if (!note.system && note.author && note.author.id !== viewer && (!since || note.id > since.id)) return true;
      }
    }
    return false;
  }

  async pipelineJobs(project: number, pipeline: number, page: number, failed: boolean): Promise<Page<PipelineJob>> {
    type Job = { id: number; name: string; stage: string; status: string; web_url: string; artifacts_file?: { filename?: string }; artifacts?: { file_type?: string }[] };
    const result = await this.page<Job>(`projects/${project}/pipelines/${pipeline}/jobs`, { scope: failed ? "failed" : undefined }, page);
    return { ...result, items: result.items.map(job => ({ id: job.id, name: job.name, stage: job.stage, status: job.status,
      url: this.link(job.web_url), artifacts: Boolean(job.artifacts_file?.filename || job.artifacts?.some(artifact => artifact.file_type === 'archive')) })) };
  }

  jobTrace(project: number, job: number) { return this.rest<JobTrace>(`projects/${project}/jobs/${job}/trace`); }

  async mergeVersions(ref: WorkRef): Promise<DiffVersion[]> {
    const { items } = await this.page<{ id: number; base_commit_sha: string; start_commit_sha: string; head_commit_sha: string }>(
      workPath(ref) + '/versions', {}, 1, 25);
    return items.map(version => ({ id: version.id, base: version.base_commit_sha, start: version.start_commit_sha, head: version.head_commit_sha }));
  }

  async mergeDiffs(ref: WorkRef, page: number): Promise<Page<MergeDiff>> {
    type Diff = { old_path: string; new_path: string; diff: string; collapsed?: boolean; too_large?: boolean;
      deleted_file: boolean; new_file: boolean; renamed_file: boolean };
    const result = await this.page<Diff>(workPath(ref) + '/diffs', {}, page, 10);
    return { ...result, items: result.items.map(file => ({ oldPath: file.old_path, newPath: file.new_path,
      diff: file.diff, limited: Boolean(file.collapsed || file.too_large || !file.diff), removed: file.deleted_file, added: file.new_file, renamed: file.renamed_file })) };
  }

  async mergeVersionFiles(ref: WorkRef, version: number) {
    const result = await this.rest<{ diffs: { old_path: string; new_path: string; diff: string }[] }>(workPath(ref) + '/versions/' + version);
    return result.diffs.map(file => ({ path: file.new_path, previousPath: file.old_path, diff: file.diff }));
  }

  async postDiffComment(ref: WorkRef, body: string, position: DiffPosition) {
    const [current] = await this.mergeVersions(ref);
    if (!current || current.id !== position.id || current.head !== position.head) {
      throw new HttpError(409, 'The merge request changed. Reload the diff and choose a line again.');
    }
    await this.rest(workPath(ref) + '/discussions', {}, 'POST', { body, position: {
      position_type: 'text', base_sha: position.base, start_sha: position.start, head_sha: position.head,
      old_path: position.oldPath, new_path: position.newPath, old_line: position.oldLine, new_line: position.newLine,
    } });
  }

  async postComment(ref: WorkRef, body: string, thread?: string) {
    const path = workPath(ref) + '/discussions';
    await this.rest(thread ? `${path}/${encodeURIComponent(thread)}/notes` : path, {}, 'POST', { body });
  }

  async editComment(ref: WorkRef, thread: string, note: number, body: string) {
    await this.rest(`${workPath(ref)}/discussions/${encodeURIComponent(thread)}/notes/${note}`, {}, 'PUT', { body });
  }

  async canEditMilestone(ref: MilestoneRef, user: number) {
    try {
      const member = await this.rest<{ access_level: number }>(`${ref.namespace}s/${ref.ownerId}/members/all/${user}`);
      return member.access_level >= 15;
    } catch (error) {
      if (error instanceof GitLabError && [403, 404].includes(error.status)) return false;
      throw error;
    }
  }

  async editMilestone(ref: MilestoneRef, patch: MilestoneEdit, currentState: string | undefined) {
    const raw = await this.rest<RawMilestone>(milestonePath(ref), {}, 'PUT', {
      title: patch.title, description: patch.description, start_date: patch.startDate, due_date: patch.dueDate,
      ...(currentState !== patch.state && { state_event: patch.state === 'closed' ? 'close' : 'activate' }),
    });
    return this.normalizeMilestoneDetail(ref, raw);
  }

  async groupMilestones(group: number) {
    const rows = await this.all<RawMilestone>(`groups/${group}/milestones`);
    return rows.map(raw => this.normalizeMilestone({ group_id: group, ...raw }));
  }

  async *projectIssues(project: Project, options: { after?: string; before?: string; state?: 'opened' | 'closed'; iids?: number[] } = {}) {
    for await (const batch of this.batches<RawIssue>(`projects/${project.id}/issues`, {
      scope: 'all', issue_type: 'issue', order_by: 'created_at', sort: 'asc',
      updated_after: options.after, updated_before: options.before, state: options.state, 'iids[]': options.iids,
    }, true)) yield batch.map(raw => ({ issue: this.normalizeIssue(raw, project.name), moved: Boolean(raw.moved_to_id) }));
  }

  async *projectIssueActivity(projectId: number, project: string, since: number, until: number) {
    const path = `projects/${projectId}/issues`;
    for await (const batch of this.batches<RawIssue>(path, {
      scope: 'all', issue_type: 'issue', order_by: 'created_at', sort: 'desc',
      created_after: new Date(since).toISOString(), created_before: new Date(until).toISOString(),
    }, true)) {
      const items: Todo[] = [];
      for (const raw of batch) {
        const url = this.link(raw.web_url);
        const created = Date.parse(raw.created_at);
        if (!url || raw.project_id !== projectId || raw.moved_to_id || !(created >= since && created <= until)) continue;
        items.push({
          id: raw.id, title: raw.title, project, url, author: raw.author ? this.person(raw.author) : { id: 0, name: 'GitLab', username: 'gitlab' },
          action: 'issue_created', state: 'pending', createdAt: raw.created_at, targetType: 'Issue',
          ref: { kind: 'issue', projectId, iid: raw.iid },
        });
      }
      yield items;
    }
  }

  async *groupIssues(group: number, projects: Project[], after: string | undefined, before: string) {
    const byId = new Map(projects.map(project => [project.id, project]));
    for await (const batch of this.batches<RawIssue>(`groups/${group}/issues`, { scope: 'all', issue_type: 'issue', order_by: 'updated_at', sort: 'asc', updated_after: after, updated_before: before })) {
      yield batch.filter(raw => byId.has(raw.project_id)).map(raw => ({ issue: this.normalizeIssue(raw, byId.get(raw.project_id)?.name), moved: Boolean(raw.moved_to_id) }));
    }
  }

  async assignees(project: number) {
    return (await this.all<RawPerson>(`projects/${project}/users`)).filter(user => user.state !== 'blocked').map(this.person);
  }

  async milestones(project: number) {
    return (await this.all<RawMilestone>(`projects/${project}/milestones`, { include_ancestors: true }))
      .map(raw => this.normalizeMilestone(raw.group_id ? raw : { ...raw, project_id: raw.project_id ?? project }));
  }

  async updateIssue(ref: IssueRef, fields: { assignee_ids?: number[]; milestone_id?: number; add_labels?: string }) {
    const result = await this.rest<RawIssue>(`projects/${ref.projectId}/issues/${ref.iid}`, {}, 'PUT', fields);
    return this.normalizeIssue(result);
  }

  async cloneIssue(ref: IssueRef, targetProjectId: number) {
    const result = await this.rest<RawIssue>(`projects/${ref.projectId}/issues/${ref.iid}/clone`, {}, 'POST', {
      to_project_id: targetProjectId,
    });
    return this.normalizeIssue(result);
  }

  async createEpic(input: EpicInput) {
    const result = await this.rest<RawIssue>(`projects/${input.projectId}/issues`, {}, 'POST', {
      title: input.title, description: epicDescription(input.description, input.startDate),
      ...(input.dueDate && { due_date: input.dueDate }),
    });
    return this.normalizeIssue(result);
  }

  async createIssue(input: { projectId: number; title: string; description: string; dueDate?: string | null; startDate?: string | null; epic?: boolean; assigneeIds?: number[]; milestoneId?: number | null; labels?: string[] }) {
    const result = await this.rest<RawIssue>(`projects/${input.projectId}/issues`, {}, 'POST', {
      title: input.title, description: input.epic ? epicDescription(input.description, input.startDate ?? null) : input.description,
      due_date: input.dueDate ?? undefined, assignee_ids: input.assigneeIds, milestone_id: input.milestoneId ?? undefined,
      labels: input.labels?.length ? input.labels.join(',') : undefined,
    });
    return this.normalizeIssue(result);
  }

  async findDraftIssue(projectId: number, marker: string) {
    const results = await this.all<RawIssue>(`projects/${projectId}/issues`, { scope: 'all', search: marker, in: 'description' });
    const found = results.find(issue => !issue.moved_to_id && issue.description?.includes(`<!-- ${marker} -->`));
    return found && this.normalizeIssue(found);
  }

  async groupEpics(group: number, projects: Project[]) {
    const byId = new Map(projects.map(project => [project.id, project.name]));
    if (!byId.size) return [];
    const items = await this.all<RawIssue>(`groups/${group}/issues`, {
      scope: 'all', issue_type: 'issue', search: epicMarker, in: 'description',
    });
    return items.filter(item => byId.has(item.project_id))
      .map(item => this.normalizeIssue(item, byId.get(item.project_id))).filter(issue => issue.epic);
  }

  private linkedIssues(ref: IssueRef) {
    return this.rest<RawLink[]>(`projects/${ref.projectId}/issues/${ref.iid}/links`);
  }

  async epicMembers(ref: IssueRef, projects: Project[]) {
    const byId = new Map(projects.map(project => [project.id, project.name]));
    return (await this.linkedIssues(ref)).filter(item => item.link_type === 'relates_to' && byId.has(item.project_id) && !item.moved_to_id)
      .map(item => ({ linkId: item.issue_link_id, issue: this.normalizeIssue(item, byId.get(item.project_id)) }))
      .filter(item => !item.issue.epic);
  }

  async addEpicMember(ref: IssueRef, target: IssueRef) {
    await this.rest(`projects/${ref.projectId}/issues/${ref.iid}/links`, {}, 'POST', {
      target_project_id: target.projectId, target_issue_iid: target.iid, link_type: 'relates_to',
    });
  }

  async removeEpicMember(ref: IssueRef, linkId: number) {
    await this.rest(`projects/${ref.projectId}/issues/${ref.iid}/links/${linkId}`, {}, 'DELETE');
  }

  async links(ref: IssueRef): Promise<Dependency[]> {
    const links = await this.linkedIssues(ref);
    return links.map(link => ({
      issue: this.normalizeIssue(link), local: false,
      kind: link.link_type === 'blocks' ? 'blocks' : link.link_type === 'is_blocked_by' ? 'blocked_by' : 'related',
    }));
  }

  async relatedMergeRequests(ref: IssueRef): Promise<MergeRequest[]> {
    const items = await this.all<RawMerge>(`projects/${ref.projectId}/issues/${ref.iid}/related_merge_requests`);
    return items.map(item => this.normalizeMerge(item));
  }

  async glqlRefs(groupPath: string, type: 'Issue' | 'MergeRequest', firstPage = false) {
    const query = `fields: id,title\nlimit: ${firstPage ? 25 : 100}\nsort: updated desc\nquery: type = ${type} AND group = ${JSON.stringify(groupPath)} AND state = opened`;
    const kind = type === 'Issue' ? 'issue' : 'merge_request';
    const items: { id: number; iid: number; path: string; title: string; url: string }[] = [];
    let total: number | null = null;
    let hasMore = false;
    let after: string | undefined;
    const seen = new Set<string>();
    do {
      type GlqlResponse = { data?: { count?: number; nodes?: { id: string; iid: string; title: string; webUrl: string }[]; pageInfo?: { hasNextPage: boolean; endCursor: string } }; error?: string };
      const result = (await this.http<GlqlResponse>(this.url('glql'), 'POST', { glql_yaml: query, after })).data;
      if (result.error || !result.data?.nodes || !result.data.pageInfo) throw new HttpError(502, 'GitLab GLQL returned an invalid response.');
      for (const node of result.data.nodes) {
        const id = Number(node.id.split('/').at(-1));
        const iid = Number(node.iid);
        const path = this.workProjectPath(node.webUrl, kind);
        if (!id || !iid || !path || !node.title) throw new HttpError(502, 'GitLab GLQL returned an incomplete item.');
        items.push({ id, iid, path, title: node.title, url: this.link(node.webUrl) });
      }
      const info = result.data.pageInfo;
      total = result.data.count ?? total;
      hasMore = info.hasNextPage;
      if (firstPage) break;
      after = info.hasNextPage ? info.endCursor : undefined;
      if (after) {
        if (seen.has(after)) throw new HttpError(502, 'GitLab GLQL returned an invalid cursor.');
        seen.add(after);
      }
    } while (after);
    return { items, total, hasMore };
  }

  async groupOpenPage(group: number, projects: Project[], options: { page?: number; q?: string } = {}) {
    const byId = new Map(projects.map(project => [project.id, project.name]));
    const response = await this.page<RawIssue>(`groups/${group}/issues`, {
      scope: 'all', issue_type: 'issue', state: 'opened', order_by: 'updated_at', sort: 'desc', search: options.q,
    }, options.page ?? 1);
    const items = response.items.filter(raw => byId.has(raw.project_id) && !raw.moved_to_id)
      .map(raw => this.normalizeIssue(raw, byId.get(raw.project_id))).filter(issue => !issue.epic);
    return {
      ...response, total: items.length === response.items.length ? response.total : null,
      items,
    };
  }

  managementPreview(group: number, project: number | undefined, state: Issue['state'] | undefined, q: string | undefined, assignee?: number) {
    const path = project ? `projects/${project}/issues` : group ? `groups/${group}/issues` : 'issues';
    const iid = q?.match(/^#(\d+)$/)?.[1];
    return this.page<RawIssue>(path, {
      scope: 'all', state, issue_type: 'issue', non_archived: group ? true : undefined,
      assignee_id: assignee === 0 ? 'None' : assignee, order_by: 'updated_at', sort: 'desc',
      ...(iid ? { 'iids[]': iid } : { search: q, in: q ? 'title' : undefined }),
    }, 1);
  }

  async groupOpenRefs(group: number, type: 'Issue' | 'MergeRequest') {
    const path = `groups/${group}/${type === 'Issue' ? 'issues' : 'merge_requests'}`;
    const rows = await this.all<{ iid: number; web_url: string }>(path, { scope: 'all', state: 'opened', issue_type: type === 'Issue' ? 'issue' : undefined });
    const kind = type === 'Issue' ? 'issue' : 'merge_request';
    return rows.map(row => `${this.workProjectPath(row.web_url, kind)}:${row.iid}`).sort();
  }

  async matchedIssues(project: Project, iids: number[]) {
    if (!iids.length) return [];
    const query = new URLSearchParams({ scope: 'all', state: 'opened', per_page: '100' });
    for (const iid of iids) query.append('iids[]', String(iid));
    const url = this.url(`projects/${project.id}/issues`);
    url.search = query.toString();
    const { data } = await this.http<RawIssue[]>(url);
    return data.filter(raw => !raw.moved_to_id).map(raw => this.normalizeIssue(raw, project.name));
  }

}
