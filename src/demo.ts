import type { Dependency, Discussion, EpicInput, Filters, Group, Issue, IssueDetail, IssueRef, MergeRequest, Milestone, MilestoneEdit, MilestoneRef, Page, Person, PersonalOverview, SearchHit, Todo, Viewer, WorkDetail, WorkEdit, WorkRef } from './model.ts';
import { isMention, isOverdue, issueKey, pageOf, timeline } from './model.ts';
import { summarizeEpic } from './epics.ts';

export const demoUser: Person = { id: 1, name: 'Alex Morgan', username: 'alex.morgan' };
const sam: Person = { id: 2, name: 'Sam Rivera', username: 'sam.rivera' };
const nina: Person = { id: 3, name: 'Nina Patel', username: 'nina.patel' };
const jordan: Person = { id: 4, name: 'Jordan Lee', username: 'jordan.lee' };
const ellie: Person = { id: 5, name: 'Ellie Chen', username: 'ellie.chen' };
const people = [demoUser, sam, nina, jordan, ellie];
const fromNow = (days: number, hours = 0) => new Date(Date.now() + (days * 24 + hours) * 3_600_000).toISOString();
const day = (days: number) => fromNow(days).slice(0, 10);
const projects = [
  { id: 10, name: 'platform-api', path: 'engineering/platform-api' },
  { id: 11, name: 'web-app', path: 'engineering/web-app' },
  { id: 12, name: 'infra', path: 'engineering/infra' },
  { id: 13, name: 'design-system', path: 'engineering/design-system' },
];
const milestones = [
  { id: 101, title: 'Sprint 24', startDate: day(-7), dueDate: day(5) },
  { id: 102, title: 'Sprint 25', startDate: day(7), dueDate: day(19) },
  { id: 103, title: 'Platform v2', startDate: day(-15), dueDate: day(34) },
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
  makeIssue(11, 201, 'Rework navigation for smaller screens', ['In progress'], nina, 0, 5, -4),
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
  };
}

const mentions: Todo[] = [
  { id: 1, author: sam, title: 'API authentication migration', project: 'platform-api', url: '', action: 'mentioned', state: 'pending', createdAt: fromNow(0, -2) },
  { id: 2, author: nina, title: 'Settings page accessibility audit', project: 'web-app', url: '', action: 'directly_addressed', state: 'pending', createdAt: fromNow(0, -5) },
  { id: 3, author: jordan, title: 'Staging environment rollout plan', project: 'infra', url: '', action: 'mentioned', state: 'pending', createdAt: fromNow(-1) },
  { id: 4, author: ellie, title: 'Token spacing cleanup', project: 'design-system', url: '', action: 'mentioned', state: 'done', createdAt: fromNow(-3) },
  { id: 5, author: sam, title: 'Add structured request logging', project: 'platform-api', url: '', action: 'review_requested', state: 'pending', createdAt: fromNow(0, -1) },
  { id: 6, author: nina, title: 'Fix session timeout in settings flow', project: 'web-app', url: '', action: 'assigned', state: 'pending', createdAt: fromNow(-1) },
];
const merges: MergeRequest[] = [
  { id: 1, iid: 93, project: 'platform-api', title: 'Add structured request logging', url: '', draft: false, roles: ['Review requested'], updatedAt: fromNow(0, -1) },
  { id: 2, iid: 121, project: 'web-app', title: 'Refactor workspace navigation', url: '', draft: false, roles: ['Review requested'], updatedAt: fromNow(0, -6) },
  { id: 3, iid: 42, project: 'design-system', title: 'Add pill and status variants', url: '', draft: true, roles: ['Authored'], updatedAt: fromNow(-1) },
];
for (const merge of merges) merge.projectId = projects.find(project => project.name === merge.project)?.id;
let edges: [IssueRef, IssueRef][] = [[issues[0], issues[1]], [issues[2], issues[0]]];
const demoEpics: Issue[] = [
  { ...makeIssue(10, 501, 'Platform v2', [], null, null, 34, -15), epic: { startDate: day(-15) } },
  { ...makeIssue(11, 501, 'Workspace refresh', [], null, null, 19, -11), epic: { startDate: day(-7) } },
  { ...makeIssue(13, 501, 'Design system', [], null, null, 19, -7), epic: { startDate: day(7) } },
];
const epicMembers = new Map([
  [issueKey(demoEpics[0]), new Set(['10:284', '12:58', '10:276', '10:269', '10:310', '10:400'])],
  [issueKey(demoEpics[1]), new Set(['11:182', '11:201', '11:208', '11:405'])],
  [issueKey(demoEpics[2]), new Set(['13:112', '13:116', '13:120', '13:415'])],
]);
const membersOf = (ref: IssueRef) => issues.filter(issue => epicMembers.get(issueKey(ref))?.has(issueKey(issue)));
const epicDescriptions = new Map<string, string>();
const mergeStates = new Map<number, 'opened' | 'closed'>();
export const demo = {
  viewer: (): Viewer => ({ user: demoUser, groups: [group], personalToken: demoToken, gitlabUrl: null }),
  setPersonalToken: (token: boolean) => { demoToken = token; },
  setGroupToken: (indexed: boolean) => { group.indexed = indexed; },
  personal: (): PersonalOverview => {
    const assigned = issues.filter(issue => issue.state === 'opened' && issue.assignees.some(user => user.id === demoUser.id));
    const pending = mentions.filter(todo => todo.state === 'pending' && isMention(todo));
    const reviews = merges.filter(mr => mr.roles.includes('Review requested'));
    return {
      issues: assigned, mentions: pending, reviews, timeline: timeline(assigned, merges, pending),
      counts: { issues: assigned.length, mentions: pending.length, reviews: reviews.length, overdue: assigned.filter(issue => isOverdue(issue)).length },
    };
  },
  mentions: (view: 'mentions' | 'inbox', state: string, page: number): Page<Todo> =>
    pageOf(mentions.filter(todo => todo.state === state && (view === 'inbox' || isMention(todo))), page),
  merges: (page: number) => pageOf(merges.filter(merge => mergeStates.get(merge.id) !== 'closed'), page),
  management: (filters: Filters) => {
    const matches = issues.filter(issue =>
      (!filters.project || issue.projectId === filters.project) &&
      (filters.assignee === undefined || (filters.assignee === 0 ? !issue.assignees.length : issue.assignees.some(person => person.id === filters.assignee))) &&
      (filters.milestone === undefined || (issue.milestone?.id ?? 0) === filters.milestone) &&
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
    const issue = { ...makeIssue(input.projectId, 502 + demoEpics.length, input.title, [], null, null, null, 0),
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
