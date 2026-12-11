import type { CherryPickTarget, Dependency, Discussion, EpicInput, Filters, Group, Issue, IssueDetail, IssueRef, IssueStateFilter, MergeRequest, MergeRole, MergeState, Milestone, MilestoneEdit, MilestoneRef, Page, Person, PersonalOverview, SearchHit, SearchKind, SearchPage, Todo, Viewer, WorkDetail, WorkEdit, WorkRef } from './model.ts';
import type { AutoMergeEdit, AutoMergeResult } from './model.ts';
import { isMention, isOverdue, issueKey, matchesTabQuery, mergePage, pageOf, timeline, todoPage } from './model.ts';
import { summarizeEpic } from './epics.ts';
import { mergeRequestTitle } from './gitlab.ts';
import { readReviewChecklist, writeReviewChecklist } from './review-checklist.ts';
import { isFuzzyMatch, searchReference, searchSnippet, searchTerms } from './search.ts';
import type { IssueChange, IssueChangeResult, IssueDraft, WorkspaceData } from './workspace-tools.ts';
import type { NotificationEdit, NotificationSettings, NotificationSnapshot, WorkspaceAIAction, WorkspaceAIInput } from './workspace-integrations.ts';
import { notificationFields, notificationVersion } from './workspace-integrations.ts';
import { matchesIssueSelections } from './workspace-tools.ts';

export const demoUser: Person = { id: 1, name: 'Alex Morgan', username: 'alex.morgan' };
const sam: Person = { id: 2, name: 'Sam Rivera', username: 'sam.rivera' };
const nina: Person = { id: 3, name: 'Nina Patel', username: 'nina.patel' };
const jordan: Person = { id: 4, name: 'Jordan Lee', username: 'jordan.lee' };
const ellie: Person = { id: 5, name: 'Ellie Chen', username: 'ellie.chen' };
const people = [demoUser, sam, nina, jordan, ellie];
const demoReviewer: Person = { id: 6, name: 'Riley Brooks', username: '17000358' };
const fromNow = (days: number, hours = 0) => new Date(Date.now() + (days * 24 + hours) * 3_600_000).toISOString();
const day = (days: number) => fromNow(days).slice(0, 10);
const projects = [
  { id: 10, name: 'platform-api', path: 'engineering/platform-api' },
  { id: 11, name: 'web-app', path: 'engineering/web-app' },
  { id: 12, name: 'infra', path: 'engineering/infra' },
  { id: 13, name: 'design-system', path: 'engineering/design-system' },
];
const milestones = [
  { id: 101, title: 'Platform | Sprint 24', startDate: day(-7), dueDate: day(5) },
  { id: 102, title: 'Experience | Sprint 25', startDate: day(7), dueDate: day(19) },
  { id: 103, title: 'Platform | v2', startDate: day(-15), dueDate: day(34) },
].map((item): Milestone => ({ ...item, scope: { namespace: 'group', ownerId: 1000 }, state: 'active' }));
const group: Group = { id: 1000, name: 'Engineering', path: 'engineering', owner: true, indexed: false };
let demoToken = false;
let issues: Issue[] = [
  makeIssue(10, 284, 'Implement rate limiting for public API', ['In progress', 'High priority'], demoUser, 0, 2, -2),
  makeIssue(11, 196, 'Fix session timeout in settings flow', ['Bug', 'High priority'], demoUser, 0, -1, -3),
  makeIssue(12, 58, 'Update staging deployment pipeline', ['In progress'], demoUser, 0, 4, -5),
  makeIssue(13, 112, 'Add keyboard navigation to dropdown', ['Enhancement'], demoUser, 1, 9, -7),
  makeIssue(10, 276, 'Document webhook payload schemas', ['Documentation'], demoUser, 1, null, -9),
  makeIssue(11, 182, 'Add empty states to the activity feed', ['Enhancement'], demoUser, 1, 15, -11),
  makeIssue(10, 269, 'Replace legacy authentication middleware', ['In progress'], demoUser, 2, 22, -15),
  makeIssue(12, 43, 'Evaluate runner disk usage alerts', ['Infrastructure'], demoUser, null, null, -22),
  makeIssue(11, 201, 'Rework navigation for smaller screens', ['In progress', 'Feedback'], nina, 0, 5, -4),
  makeIssue(13, 116, 'Publish form patterns in Storybook', [], ellie, 1, 16, -5),
  makeIssue(10, 310, 'Move audit logging to the event stream', ['High priority'], sam, 2, -2, -9),
  makeIssue(12, 67, 'Rotate staging deployment credentials', ['Infrastructure'], jordan, 0, 1, -6),
  makeIssue(11, 208, 'Improve saved filter discoverability', [], null, null, null, -12),
  makeIssue(13, 120, 'Review input component contrast', ['Bug'], null, 1, 10, -7),
  ...Array.from({ length: 15 }, (_, i) => makeIssue(
    10 + i % 4, 400 + i,
    ['Improve request telemetry', 'Polish project navigation', 'Build a deployment dashboard', 'Review component states'][i % 4] + ` (${i + 1})`,
    [],
    people[i % 5], i % 3, i % 4 === 0 ? -2 : 6, -i - 2, i % 5 === 0,
  )),
];

function makeIssue(projectId: number, iid: number, title: string, labels: string[], assignee: Person | null,
  milestone: number | null, due: number | null, updated: number, closed = false): Issue {
  return {
    projectId, iid, id: projectId * 10_000 + iid, title, labels, assignees: assignee ? [assignee] : [],
    project: projects.find(project => project.id === projectId)!.name,
    url: '', state: closed ? 'closed' : 'opened', milestone: milestone === null ? null : milestones[milestone],
    dueDate: due === null ? null : day(due), updatedAt: fromNow(updated), createdAt: fromNow(updated - 5),
    closedAt: closed ? fromNow(updated) : null, confidential: false,
    author: people[iid % people.length], time: { estimate: iid % 4 ? iid % 8 * 3600 : 0, spent: (closed ? iid % 8 : iid % 4) * 3600 },
  };
}

const mentions: Todo[] = [
  { id: 1, author: sam, title: 'API authentication migration', project: 'platform-api', targetType: 'Issue', url: '', action: 'mentioned', state: 'pending', createdAt: fromNow(0, -2) },
  { id: 2, author: nina, title: 'Settings page accessibility audit', project: 'web-app', targetType: 'Issue', url: '', action: 'directly_addressed', state: 'pending', createdAt: fromNow(0, -5) },
  { id: 3, author: jordan, title: 'Staging environment rollout plan', project: 'infra', targetType: 'WikiPage::Meta', url: '', action: 'mentioned', state: 'pending', createdAt: fromNow(-1) },
  { id: 4, author: ellie, title: 'Token spacing cleanup', project: 'design-system', targetType: 'Issue', url: '', action: 'mentioned', state: 'done', createdAt: fromNow(-3) },
  { id: 5, author: sam, title: 'Add structured request logging', project: 'platform-api', targetType: 'MergeRequest', ref: { kind: 'merge_request', projectId: 10, iid: 93 }, url: '', action: 'review_requested', state: 'pending', createdAt: fromNow(0, -1) },
  { id: 6, author: nina, title: 'Fix session timeout in settings flow', project: 'web-app', targetType: 'Issue', ref: { kind: 'issue', projectId: 11, iid: 196 }, url: '', action: 'assigned', state: 'pending', createdAt: fromNow(-1) },
];
const merges: MergeRequest[] = [
  { id: 1, iid: 93, project: 'platform-api', title: 'Add structured request logging', url: '', draft: false, roles: [], updatedAt: fromNow(0, -1) },
  { id: 2, iid: 121, project: 'web-app', title: 'Refactor workspace navigation', url: '', draft: false, roles: [], updatedAt: fromNow(0, -6) },
  { id: 3, iid: 42, project: 'design-system', title: 'Add pill and status variants', url: '', draft: true, roles: ['Authored'], updatedAt: fromNow(-1) },
  { id: 4, iid: 82, project: 'platform-api', title: 'Document rate limit headers', url: '', draft: false, roles: ['Authored'], updatedAt: fromNow(-3) },
  { id: 5, iid: 109, project: 'web-app', title: 'Replace the settings sidebar', url: '', draft: false, roles: ['Authored'], updatedAt: fromNow(-5) },
];
for (const merge of merges) merge.projectId = projects.find(project => project.name === merge.project)?.id;
let edges: [IssueRef, IssueRef][] = [[issues[0], issues[1]], [issues[2], issues[0]]];
const demoEpics: Issue[] = [
  { ...makeIssue(10, 501, 'Platform v2', [], null, null, 34, -15), epic: { startDate: day(-15) } },
  { ...makeIssue(11, 501, 'Workspace refresh', [], null, null, 19, -11), epic: { startDate: day(-7) } },
  { ...makeIssue(13, 501, 'Design system', [], null, null, 19, -7), epic: { startDate: day(7) } },
];
const nextIssueIid = (projectId: number) => Math.max(0, ...[...issues, ...demoEpics]
  .filter(item => item.projectId === projectId).map(item => item.iid)) + 1;
const epicMembers = new Map([
  [issueKey(demoEpics[0]), new Set(['10:284', '12:58', '10:276', '10:269', '10:310', '10:400'])],
  [issueKey(demoEpics[1]), new Set(['11:182', '11:201', '11:208', '11:405'])],
  [issueKey(demoEpics[2]), new Set(['13:112', '13:116', '13:120', '13:415'])],
]);
const membersOf = (ref: IssueRef) => issues.filter(issue => epicMembers.get(issueKey(ref))?.has(issueKey(issue)));
const epicDescriptions = new Map<string, string>();
const createdDrafts = new Map<string, Issue>();
const demoNotifications = new Map<number, NotificationSettings>();
const issueDescription = (issue: Issue) => epicDescriptions.get(issueKey(issue)) ?? (issue.epic ? '' : issueKey(issue) === '10:284'
  ? 'Enforce a per-tenant quota and return a retry header after the limit is reached.\n\nPlease review with @17000358 and @alex.morgan.' : '');
const issueSearchHit = (issue: Issue): SearchHit => ({
  projectId: issue.projectId, iid: issue.iid, parent: 'issue', kind: issue.epic ? 'epic' : 'issue',
  noteId: null, title: issue.title, url: issue.url, project: issue.project, snippet: issueDescription(issue),
});
const mergeSearchHits = merges.map((merge): SearchHit => ({
  projectId: projects.find(project => project.name === merge.project)!.id, iid: merge.iid, parent: 'merge_request',
  kind: 'merge_request', noteId: null, title: merge.title, url: merge.url, project: merge.project,
  snippet: merge.id === 1 ? writeReviewChecklist('Add request IDs to the audit logging pipeline.',
    [{ username: demoUser.username, completed: false }]) : '',
}));
const commentSearchHits: SearchHit[] = [
  { ...issueSearchHit(issues[0]), kind: 'comment', noteId: 1, snippet: 'A burst allowance will keep integrations from hitting the throttling limit.' },
  { ...mergeSearchHits[0], kind: 'comment', noteId: 2, snippet: 'Please verify telemetry still preserves the correlation ID.' },
];
const workKey = (ref: WorkRef) => `${ref.kind}:${issueKey(ref)}`;
const descriptions = new Map<string, string>();
const mergeStates = new Map<number, MergeState>([[4, 'merged'], [5, 'closed']]);
const behindTarget = new Set([1, 2]);
const autoMergeEnabled = new Set([workKey({ kind: 'merge_request', projectId: 11, iid: 121 })]);
const demoMergeHead = 'c'.repeat(40);
const mergeMetadata = new Map<number, Pick<WorkDetail, 'labels' | 'assignees' | 'reviewers' | 'milestone'>>();

function personalMerges(state: MergeState = 'opened') {
  return merges.filter(merge => (mergeStates.get(merge.id) ?? 'opened') === state).flatMap(merge => {
    const work = demo.work({ kind: 'merge_request', projectId: merge.projectId!, iid: merge.iid });
    const roles = [...merge.roles];
    if (work.assignees.some(person => person.id === demoUser.id)) roles.push('Assigned');
    if (work.reviewers.some(person => person.id === demoUser.id) ||
        work.reviewChecklist?.some(entry => (state !== 'opened' || !entry.completed) && entry.username.toLowerCase() === demoUser.username)) {
      roles.push('Review requested');
    }
    return roles.length ? [{ ...merge, roles }] : [];
  });
}

const milestoneEdits = new Map<number, { description: string; updatedAt: string }>();
let nextNote = 3;
function demoNote(id: number, body: string, author: Person) {
  return { id, body, author, createdAt: fromNow(0), updatedAt: fromNow(0), system: false, internal: false, resolved: false, resolvable: false };
}
const conversations = new Map<string, Discussion[]>(commentSearchHits.map(item => [
  workKey({ ...item, kind: item.parent }), [{ id: String(item.noteId), notes: [demoNote(item.noteId!, item.snippet, sam)] }],
]));

export const demo = {
  userProfile: (username: string) => {
    const person = [...people, demoReviewer].find(person => person.username.toLowerCase() === username.toLowerCase());
    return person ? { ...person, avatarUrl: person.avatarUrl ?? '', webUrl: '' } : null;
  },
  notificationProjects: (search: string, page: number) => pageOf(projects.filter(project =>
    String(project.id) === search || matchesTabQuery(search, project.name, project.path, `#${project.id}`))
    .map(project => ({ ...project, url: '' })), page),
  projectNotification: (id: number): NotificationSnapshot => {
    const own = demoNotifications.get(id) ?? { level: id === 13 ? 'watch' : 'global' };
    const effective = own.level === 'global' ? { level: 'participating' as const } : own;
    const source = own.level === 'global' ? 'Global' : 'Project';
    return { own, effective, source, version: notificationVersion(own, effective, source) };
  },
  editProjectNotification: (id: number, edit: NotificationEdit): NotificationSnapshot => {
    const current = demo.projectNotification(id);
    if (current.version !== edit.expectedVersion) throw new Error('Refresh the notification settings and try again.');
    const { level, ...events } = notificationFields(current, edit);
    demoNotifications.set(id, level === 'global' ? { level } : { level, events: { ...current.own.events, ...events } });
    return demo.projectNotification(id);
  },
  workspaceGantt: async () => {
    const { zipSync, strToU8 } = await import('fflate');
    const source = 'gantt\n  dateFormat YYYY-MM-DD\n  section Build\n  Platform API :api, ' + day(-8) +
      ', 12d\n  Web app :web, after api, 10d\n  Integration tests :test, after web, 5d';
    const entries = Object.fromEntries(['dependency', 'consumer'].flatMap(kind => {
      const basename = `gantts/Engineering__platform-api__10__main__${kind}`;
      return [[basename + '.html', strToU8(`<pre class="mermaid">${source}</pre>`)],
        [basename + '.json', strToU8(JSON.stringify({ schema_version: 1, gitlab_url: '', generated_at_utc: new Date().toISOString(),
          chart: { kind, branch: 'main', owner_project_id: 10, owner_project_path_with_namespace: 'engineering/platform-api' },
          related_projects: projects.slice(1).map(project => ({ ...project, shown_in_related_projects: true, headline: project.path, links: [] })),
        }))]];
    }));
    return { archive: btoa(String.fromCharCode(...zipSync(entries))) };
  },
  workspaceAI: (action: WorkspaceAIAction, input: WorkspaceAIInput) => action === 'title' ?
    (input.title.trim() || input.description.trim().split(/\r?\n/)[0]).slice(0, 255) :
    action === 'duplicates' ? 'Demo response · Review the selected project issues for overlapping scope.' :
      'Demo summary · ' + input.description,
  workspace: (scope?: number): WorkspaceData => ({
    projects, issues: scope === undefined ? issues.filter(issue => issue.assignees.some(person => person.id === demoUser.id)) : [...issues, ...demoEpics],
    sync: { updatedAt: new Date().toISOString(), state: 'ready', indexed: false },
  }),
  changeWorkspaceIssues: (patches: IssueChange[]): IssueChangeResult[] => patches.map(patch => {
    const records = issues.some(item => issueKey(item) === issueKey(patch)) ? issues : demoEpics;
    const index = records.findIndex(item => issueKey(item) === issueKey(patch));
    const ref = { projectId: patch.projectId, iid: patch.iid };
    const current = records[index];
    const result: IssueChangeResult = { ref, applied: [], errors: [], issue: current };
    if (!current || current.updatedAt !== patch.expectedUpdatedAt) {
      result.errors.push({ message: 'Reload the latest issue before trying again.' });
      return result;
    }
    const issue = { ...current, time: { estimate: current.time?.estimate ?? 0, spent: current.time?.spent ?? 0 } };
    if (patch.assigneeId !== undefined) { issue.assignees = people.filter(person => person.id === patch.assigneeId); result.applied.push('assignee'); }
    if (patch.milestoneId !== undefined) { issue.milestone = milestones.find(item => item.id === patch.milestoneId) ?? null; result.applied.push('milestone'); }
    if (patch.estimate !== undefined) { issue.time.estimate = patch.estimate; result.applied.push('estimate'); }
    if (patch.spent !== undefined && patch.expectedSpent === issue.time.spent) { issue.time.spent = patch.spent; result.applied.push('spent'); }
    else if (patch.spent !== undefined) result.errors.push({ field: 'spent', message: 'Time was logged after this selection.' });
    if (patch.completed && issue.state === 'closed') { issue.labels = [...new Set([...issue.labels, 'Completed'])]; result.applied.push('completed'); }
    else if (patch.completed) result.errors.push({ field: 'completed', message: 'Close the issue before marking follow-up complete.' });
    issue.updatedAt = new Date().toISOString();
    records[index] = issue;
    result.issue = issue;
    return result;
  }),
  createWorkspaceIssue: (draft: IssueDraft, recoverOnly: boolean) => {
    const known = createdDrafts.get(draft.id);
    if (known) return { issue: known };
    if (recoverOnly) throw new Error('This draft has not been created.');
    const iid = nextIssueIid(draft.projectId);
    const issue = makeIssue(draft.projectId, iid, draft.title, [], null, null, null, 0);
    issue.dueDate = draft.dueDate ?? null;
    issue.milestone = milestones.find(milestone => milestone.id === draft.milestoneId) ?? null;
    issue.assignees = people.filter(person => draft.assigneeIds?.includes(person.id));
    issue.time = { estimate: 0, spent: 0 };
    issue.labels = draft.labels ?? [];
    if (draft.epic) { issue.epic = { startDate: draft.startDate ?? null }; demoEpics.push(issue); epicMembers.set(issueKey(issue), new Set()); }
    else issues.push(issue);
    epicDescriptions.set(issueKey(issue), draft.description);
    createdDrafts.set(draft.id, issue);
    return { issue };
  },
  viewer: (): Viewer => ({ user: demoUser, groups: [group], personalToken: demoToken, gitlabUrl: null, workspaceAI: true }),
  search: (q: string, kind: SearchKind | undefined, page: number): SearchPage => {
    const ref = searchReference(q);
    const documents = [...issues.map(issueSearchHit), ...demoEpics.map(issueSearchHit), ...mergeSearchHits.map(hit => ({
      ...hit, title: merges.find(item => item.iid === hit.iid && item.projectId === hit.projectId)?.title ?? hit.title,
    }))].map(hit => ({
      ...hit, snippet: descriptions.get(workKey({ ...hit, kind: hit.parent })) ?? hit.snippet,
    }));
    const items = documents.flatMap(item => [item, ...(conversations.get(workKey({ ...item, kind: item.parent })) ?? [])
      .flatMap(thread => thread.notes.map(note => ({ ...item, kind: 'comment' as const, noteId: note.id, snippet: note.body })))])
      .filter(item => (!kind || item.kind === kind) && (ref
        ? item.noteId === null && item.parent === ref.parent && item.iid === ref.iid
        : searchTerms(q).length > 0 && isFuzzyMatch(item.kind === 'comment' ? item.snippet : `${item.title} ${item.snippet}`, q)));
    return { ...pageOf(items.map(item => ({ ...item, snippet: searchSnippet(item.snippet, q) })), page, 20),
      state: 'ready', indexedProjects: projects.length, totalProjects: projects.length };
  },
  work: (ref: WorkRef): WorkDetail => {
    const issue = ref.kind === 'issue' ? [...issues, ...demoEpics].find(item => issueKey(item) === issueKey(ref)) : undefined;
    const merge = ref.kind === 'merge_request' ? merges.find(item => item.projectId === ref.projectId && item.iid === ref.iid) : undefined;
    const item = issue ?? merge;
    if (!item) throw new Error('This item is unavailable.');
    const description = descriptions.get(workKey(ref)) ?? (issue ? issueDescription(issue) :
      mergeSearchHits.find(hit => hit.iid === ref.iid && hit.projectId === ref.projectId)?.snippet ?? '');
    return { ...ref, title: item.title, description, state: issue?.state ?? mergeStates.get(item.id) ?? 'opened',
      project: item.project, projectPath: projects.find(project => project.id === ref.projectId)?.path ?? item.project, url: item.url,
      author: demoUser, createdAt: issue?.createdAt ?? fromNow(-4), updatedAt: item.updatedAt, labels: issue?.labels ?? [],
      assignees: issue?.assignees ?? [], reviewers: merge ? [merge.id === 2 ? demoUser : nina] : [], milestone: issue?.milestone ?? null, dueDate: issue?.dueDate ?? null,
      epic: issue?.epic, ...(merge && { ...mergeMetadata.get(merge.id),
        reviewChecklist: readReviewChecklist(description),
        ...(mergeStates.get(merge.id) === 'merged' && { mergeCommit: 'a'.repeat(40) }),
        rebaseBlockedReason: (mergeStates.get(merge.id) ?? 'opened') !== 'opened' ? 'Only open merge requests can be rebased.' :
          behindTarget.has(merge.id) ? null : 'The source branch is up to date with the target branch.',
        autoMerge: { enabled: autoMergeEnabled.has(workKey(ref)), canMerge: true, head: demoMergeHead },
        branches: { source: 'feature/request-logging', target: 'main', draft: merge.draft } }),
      editable: true, canComment: true, canPlan: Boolean(issue) };
  },
  cherryPickBranches: (projectId: number) => projects.some(project => project.id === projectId) ? ['main', 'release/1.0', 'release/conflict'] : [],
  cherryPickMerge: (ref: WorkRef, target: CherryPickTarget) => {
    if (!demo.work(ref).mergeCommit || ref.projectId === target.projectId || !demo.cherryPickBranches(target.projectId).includes(target.branch)) {
      throw new Error('Choose a merged request and an existing branch in another project.');
    }
    if (target.branch === 'release/conflict') throw new Error('Cherry-pick conflict. Cherry-pick the commit manually.');
    return { sha: 'b'.repeat(40), url: '' };
  },
  rebaseMerge: (ref: IssueRef) => {
    const work = demo.work({ ...ref, kind: 'merge_request' });
    if (work.rebaseBlockedReason) throw new Error(work.rebaseBlockedReason);
    const merge = merges.find(item => item.projectId === ref.projectId && item.iid === ref.iid);
    if (merge) { behindTarget.delete(merge.id); merge.updatedAt = fromNow(0); }
  },
  mergeRebaseStatus: (ref: IssueRef) => ({ state: demo.work({ ...ref, kind: 'merge_request' }).state, inProgress: false }),
  editAutoMerge: (ref: IssueRef, edit: AutoMergeEdit): AutoMergeResult => {
    const target = { ...ref, kind: 'merge_request' } as const;
    const work = demo.work(target);
    if (work.state === 'merged') return 'merged';
    if (work.state !== 'opened') throw new Error('Only open merge requests can use auto-merge.');
    if (!edit.enabled) { autoMergeEnabled.delete(workKey(target)); return 'canceled'; }
    if (work.branches?.draft) throw new Error('Mark the merge request as ready before enabling auto-merge.');
    if (edit.expectedHead !== demoMergeHead || edit.expectedTarget !== work.branches?.target) throw new Error('The merge request changed. Refresh its details.');
    autoMergeEnabled.add(workKey(target));
    return 'enabled';
  },
  workEditOptions: (_ref: WorkRef) => ({
    labels: [...new Set(issues.flatMap(issue => issue.labels))].sort().map(name => ({ name, color: '#9a94ed' })),
    people, milestones,
  }),
  editWork: (ref: WorkRef, patch: WorkEdit): WorkDetail => {
    const current = demo.work(ref);
    if (current.updatedAt !== patch.expectedUpdatedAt) throw new Error('This item changed. Reload it before saving.');
    const now = fromNow(0);
    if (patch.description !== undefined || patch.reviewChecklist) {
      const description = patch.description ?? current.description;
      descriptions.set(workKey(ref), patch.reviewChecklist ? writeReviewChecklist(description, patch.reviewChecklist) : description);
    }
    const assignees = patch.assigneeIds ? people.filter(person => patch.assigneeIds!.includes(person.id)) : current.assignees;
    const milestone = patch.milestoneId === undefined ? current.milestone : milestones.find(item => item.id === patch.milestoneId) ?? null;
    const labels = patch.labels ?? current.labels;
    if (ref.kind === 'issue') {
      const records = current.epic ? demoEpics : issues;
      const index = records.findIndex(item => issueKey(item) === issueKey(ref));
      const item = records[index];
      records[index] = { ...item, title: patch.title ?? item.title, updatedAt: now, state: patch.state ?? item.state,
        labels, assignees, milestone,
        dueDate: patch.dueDate === undefined ? item.dueDate : patch.dueDate,
        epic: item.epic && { startDate: patch.startDate === undefined ? item.epic.startDate : patch.startDate } };
    } else {
      const index = merges.findIndex(item => item.projectId === ref.projectId && item.iid === ref.iid);
      const item = merges[index];
      const title = patch.title ?? item.title;
      merges[index] = { ...item, title: patch.draft === undefined ? title : mergeRequestTitle(title, patch.draft),
        draft: patch.draft ?? item.draft, updatedAt: now };
      mergeMetadata.set(item.id, { labels, assignees, milestone,
        reviewers: patch.reviewerIds ? people.filter(person => patch.reviewerIds!.includes(person.id)) : current.reviewers });
      if (patch.state) mergeStates.set(item.id, patch.state);
    }
    return demo.work(ref);
  },
  discussions: (ref: WorkRef) => conversations.get(workKey(ref)) ?? [],
  postComment: (ref: WorkRef, body: string, thread?: string) => {
    demo.work(ref);
    const key = workKey(ref);
    const existing = conversations.get(key) ?? [];
    const note = demoNote(nextNote++, body, demoUser);
    if (thread && !existing.some(item => item.id === thread)) throw new Error('This conversation is unavailable.');
    conversations.set(key, thread ? existing.map(item => item.id === thread ? { ...item, notes: [...item.notes, note] } : item) :
      [...existing, { id: String(note.id), notes: [note] }]);
  },
  editComment: (ref: WorkRef, thread: string, id: number, body: string) => {
    const key = workKey(ref);
    const current = conversations.get(key) ?? [];
    if (!current.some(item => item.id === thread && item.notes.some(note => note.id === id && note.author?.id === demoUser.id))) {
      throw new Error('This comment cannot be edited.');
    }
    conversations.set(key, current.map(item => item.id === thread ? { ...item, notes: item.notes.map(note =>
      note.id === id ? { ...note, body, updatedAt: fromNow(0) } : note) } : item));
  },
  milestones: () => [...milestones],
  milestone: (ref: MilestoneRef) => {
    const milestone = milestones.find(item => item.id === ref.id);
    if (!milestone) throw new Error('This milestone is unavailable.');
    const changes = milestoneEdits.get(ref.id);
    return { milestone, description: changes?.description ?? 'Review and deliver the work planned for this sprint.',
      updatedAt: changes?.updatedAt ?? fromNow(-7), editable: true };
  },
  milestoneItems: (ref: MilestoneRef) => ({ issues: issues.filter(issue => issue.milestone?.id === ref.id),
    merges: ref.id === milestones[0].id ? merges.slice(0, 1) : [] }),
  editMilestone: (ref: MilestoneRef, patch: MilestoneEdit) => {
    const current = demo.milestone(ref);
    const next = { ...current.milestone, title: patch.title, startDate: patch.startDate, dueDate: patch.dueDate, state: patch.state };
    milestones[milestones.findIndex(item => item.id === ref.id)] = next;
    issues = issues.map(item => item.milestone?.id === ref.id ? { ...item, milestone: next } : item);
    milestoneEdits.set(ref.id, { description: patch.description, updatedAt: fromNow(0) });
    return demo.milestone(ref);
  },
  setPersonalToken: (token: boolean) => { demoToken = token; },
  setGroupToken: (indexed: boolean) => { group.indexed = indexed; },
  assignedIssues: (state: IssueStateFilter, q = '') => issues.filter(issue =>
    (state === 'all' || issue.state === state) && issue.assignees.some(user => user.id === demoUser.id) &&
    matchesTabQuery(q, issue.title, issue.project, `#${issue.iid}`, issueDescription(issue))),
  personal: (): PersonalOverview => {
    const assigned = demo.assignedIssues('opened');
    const pending = mentions.filter(todo => todo.state === 'pending' && isMention(todo));
    const relatedMerges = personalMerges();
    const reviews = relatedMerges.filter(mr => mr.roles.includes('Review requested'));
    return {
      issues: assigned, mentions: pending, reviews, timeline: timeline(assigned, relatedMerges, pending),
      counts: { issues: assigned.length, mentions: pending.length, reviews: reviews.length, overdue: assigned.filter(issue => isOverdue(issue)).length },
    };
  },
  mentions: (view: 'mentions' | 'inbox', state: string, page: number, query = ''): Page<Todo> =>
    todoPage(state === 'all' ? [...mentions].sort((a, b) => b.createdAt.localeCompare(a.createdAt)) :
      mentions.filter(todo => todo.state === state), page, view === 'mentions', query),
  merges: (page: number, state: MergeState, role?: MergeRole, query = '') => mergePage(personalMerges(state), page, role, query),
  management: (filters: Filters) => {
    const matches = issues.filter(issue =>
      matchesIssueSelections(issue, filters) &&
      (!filters.label || issue.labels.includes(filters.label)) &&
      (!filters.q || issue.title.toLowerCase().includes(filters.q.toLowerCase()) || `#${issue.iid}` === filters.q));
    return { issues: matches, projects, milestones, group };
  },
  epics: () => demoEpics.map(issue => summarizeEpic(issue, membersOf(issue))),
  epic: (ref: IssueRef) => {
    const issue = demoEpics.find(item => issueKey(item) === issueKey(ref));
    if (!issue) throw new Error('This epic is unavailable.');
    const members = membersOf(ref);
    return { epic: summarizeEpic(issue, members), issues: members, editable: true };
  },
  createEpic: (input: EpicInput) => {
    const iid = Math.max(502 + demoEpics.length, nextIssueIid(input.projectId));
    const issue = { ...makeIssue(input.projectId, iid, input.title, [], null, null, null, 0),
      dueDate: input.dueDate, epic: { startDate: input.startDate } };
    demoEpics.push(issue);
    epicMembers.set(issueKey(issue), new Set());
    epicDescriptions.set(issueKey(issue), input.description);
    return summarizeEpic(issue, []);
  },
  setEpicMember: (ref: IssueRef, target: IssueRef, remove: boolean) => {
    const members = epicMembers.get(issueKey(ref));
    if (!members || !issues.some(issue => issueKey(issue) === issueKey(target))) throw new Error('Choose an available issue.');
    if (remove) members.delete(issueKey(target));
    else members.add(issueKey(target));
  },
  detail: (ref: IssueRef): IssueDetail | null => {
    const issue = issues.find(issue => issueKey(issue) === issueKey(ref));
    return issue ? { issue, editable: true, assignees: people, milestones } : null;
  },
  cloneIssue: (ref: IssueRef, targetProjectId: number): Issue => {
    const source = demo.detail(ref)?.issue;
    const project = projects.find(item => item.id === targetProjectId);
    if (!source || !project) throw new Error('The issue or destination project is unavailable.');
    const iid = nextIssueIid(project.id);
    const now = fromNow(0);
    const issue: Issue = { ...source, id: project.id * 10_000 + iid, iid, projectId: project.id, project: project.name,
      state: 'opened', closedAt: null, createdAt: now, updatedAt: now, author: demoUser };
    descriptions.set(workKey({ ...issue, kind: 'issue' }), demo.work({ ...ref, kind: 'issue' }).description);
    issues.push(issue);
    return issue;
  },
  plan: (ref: IssueRef, assigneeId: number | null, milestoneId: number | null, expectedUpdatedAt: string) => {
    const current = demo.detail(ref)?.issue;
    if (!current || current.updatedAt !== expectedUpdatedAt) throw new Error('The issue changed. Reload it and try again.');
    const assignee = people.find(person => person.id === assigneeId);
    const issue = { ...current, assignees: assignee ? [assignee] : [], milestone: milestones.find(item => item.id === milestoneId) ?? null, updatedAt: new Date().toISOString() };
    issues = issues.map(item => item.id === issue.id ? issue : item);
    return issue;
  },
  links: (ref: IssueRef): Dependency[] => edges.flatMap(([source, target]) => {
    const kind = issueKey(source) === issueKey(ref) ? 'blocks' : issueKey(target) === issueKey(ref) ? 'blocked_by' : undefined;
    const issue = kind ? demo.detail(kind === 'blocks' ? target : source)?.issue : undefined;
    return kind && issue ? [{ kind, issue, local: true }] : [];
  }),
  relatedMergeRequests: (ref: IssueRef) => ref.projectId === 10 && ref.iid === 284 ? merges.filter(merge => merge.id === 1 || merge.id === 4) : [],
  setLink: (source: IssueRef, target: IssueRef, remove: boolean) => {
    const a = issueKey(source);
    const b = issueKey(target);
    if (remove) {
      edges = edges.filter(([x, y]) => issueKey(x) !== a || issueKey(y) !== b);
      return;
    }
    const visited = new Set<string>();
    const reachable = (from: string): boolean => {
      if (from === a) return true;
      if (visited.has(from)) return false;
      visited.add(from);
      return edges.some(([x, y]) => issueKey(x) === from && reachable(issueKey(y)));
    };
    if (!demo.detail(source) || !demo.detail(target) || reachable(b)) throw new Error('This blocker cannot be added.');
    if (!edges.some(([x, y]) => issueKey(x) === a && issueKey(y) === b)) edges.push([source, target]);
  },
};
