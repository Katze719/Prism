import assert from 'node:assert/strict';
import { test } from 'node:test';
import { strToU8, zipSync } from 'fflate';
import type { Issue } from '../src/model.ts';
import { readGantt } from '../src/workspace-gantt.ts';
import { defaultGantt, notificationFields, notificationVersion } from '../src/workspace-integrations.ts';
import type { NotificationSettings } from '../src/workspace-integrations.ts';
import { capacityRows, capacityForecast, estimateFactor, totalProgress } from '../src/workspace-reports.ts';
import { filterPersonalIssues, gitlabDuration, initialWorkspaceFilters, matchesWorkspace, parseDuration, readDrafts, readWorkspaceSnapshot, workspaceCSV } from '../src/workspace-tools.ts';

const alice = { id: 1, name: 'Alice', username: 'alice' };
const date = '2025-08-10T00:00:00Z';
const example = (patch: Partial<Issue> = {}): Issue => ({
  projectId: 10, iid: 1, id: 101, project: 'service', title: 'First issue', url: '',
  labels: ['Feedback', 'In progress'], assignees: [alice], state: 'opened', createdAt: date, updatedAt: date,
  closedAt: null, confidential: false, dueDate: null, milestone: { id: 9, title: 'Blue | Release', dueDate: '2025-08-15', startDate: null },
  time: { estimate: 36_000, spent: 7200 }, ...patch,
});

test('workspace filters combine labels, status, member identity and milestone team names', () => {
  const values = { ...initialWorkspaceFilters, team: 'Blue', assignee: 1, labels: ['feedback', 'Blocked'] };
  assert.equal(matchesWorkspace(example(), values), false);
  assert.equal(matchesWorkspace(example(), { ...values, anyLabel: true }), true);
  assert.equal(matchesWorkspace(example(), { ...values, anyLabel: true, state: 'closed' }), false);
  assert.equal(parseDuration('1d 2h 30m'), 37_800);
  assert.equal(gitlabDuration(-3720), '-62m');
  assert.throws(() => parseDuration('-2h'));
  assert.equal(workspaceCSV([['=1+1', 'line "one"']]), '\uFEFF"\'=1+1";"line ""one"""');
});

test('workspace multi-selection matches all or any assignees and unions single-value choices', () => {
  const bob = { id: 2, name: 'Bob', username: 'bob' };
  const onlyAlice = example();
  const both = example({ projectId: 11, assignees: [alice, bob], state: 'closed', milestone: null });
  const filters = { ...initialWorkspaceFilters, projects: [10, 11], assignees: [1, 2],
    milestones: [0, 9], states: ['opened', 'closed'] as Issue['state'][] };
  assert.equal(matchesWorkspace(onlyAlice, filters), false);
  assert.equal(matchesWorkspace(both, filters), true);
  assert.equal(matchesWorkspace(onlyAlice, { ...filters, anyAssignee: true, teams: ['Red', 'Blue'] }), true);
  assert.equal(matchesWorkspace(both, { ...filters, teams: ['Blue'] }), false);
  assert.equal(matchesWorkspace(example({ assignees: [] }), { ...filters, assignees: [0, 2], anyAssignee: true }), true);
});

test('personal issue filters combine project and labels with author, deadlines, updates, and confidentiality', () => {
  const recent = example({ iid: 1, author: alice, dueDate: '2025-08-09', confidential: true });
  const issues = [
    recent,
    { ...recent, iid: 2, updatedAt: '2025-08-01T00:00:00Z' },
    { ...recent, iid: 3, state: 'closed' as const },
    { ...recent, iid: 4, author: null, dueDate: null },
    { ...recent, iid: 5, dueDate: '2025-08-17' },
    { ...recent, iid: 6, dueDate: '2025-08-18', confidential: false },
  ];
  const now = Date.parse(date);
  assert.deepEqual(filterPersonalIssues(issues, {
    ...initialWorkspaceFilters, project: 10, labels: ['feedback'], author: alice.id, due: 'overdue',
    updatedDays: 7, visibility: 'confidential',
  }, now).map(issue => issue.iid), [1]);
  assert.deepEqual(filterPersonalIssues(issues, { ...initialWorkspaceFilters, due: 'week' }, now).map(issue => issue.iid), [5]);
  assert.deepEqual(filterPersonalIssues(issues, { ...initialWorkspaceFilters, due: 'undated' }, now).map(issue => issue.iid), [4]);
});

test('legacy draft imports retain scope, estimate and parent draft references', () => {
  const { drafts } = readDrafts({ drafts: [
    { local_id: 1, project_id: '10', item_type: 'epic', title: 'Parent' },
    { local_id: 2, project_id: '11', title: 'Issue', epic: { local_id: 1 }, estimate_duration: '3h', milestone_id: '159' },
    { title: 'Audit' },
  ] }, 17);
  assert.equal(drafts[1].projectId, 11);
  assert.equal(drafts[1].epicDraftId, drafts[0].id);
  assert.equal(drafts[1].milestoneId, 159);
  assert.equal(drafts[1].estimate, 10_800);
  assert.equal(drafts[2].projectId, 17);
});

test('snapshot imports read only saved entries still visible in the current scope', () => {
  const value = { version: 1, gitlab: 'https://gitlab.example', group: 9, updatedAt: date, issues: [
    { projectId: 10, iid: 1, title: 'Past title', state: 'closed', labels: ['Completed'] },
    { projectId: 10, iid: 2, title: 'Confidential', state: 'closed', labels: [] },
  ] };
  const visible = [example(), example({ iid: 2, confidential: true })];
  assert.deepEqual(readWorkspaceSnapshot(value, value.gitlab, 9, visible).issues.map(issue => issue.title), ['Past title']);
  assert.throws(() => readWorkspaceSnapshot(value, value.gitlab, 21, visible));
});

test('notification edits preserve inherited settings and update both pipeline events', () => {
  const own: NotificationSettings = { level: 'global' };
  const effective: NotificationSettings = { level: 'custom', events: { fixed_pipeline: null, failed_pipeline: false, new_note: true } };
  const source = 'Group · engineering';
  const version = notificationVersion(own, effective, source);
  assert.deepEqual(notificationFields({ own, effective, source, version }, { expectedVersion: version, event: 'pipelines', enabled: false }),
    { level: 'custom', new_note: true, merge_merge_request: false, failed_pipeline: false, fixed_pipeline: false, new_release: false });
  assert.equal(notificationVersion(own, { ...effective, events: { new_note: true, failed_pipeline: false, fixed_pipeline: null } }, source), version);
});

test('capacity and estimate factor use time totals and preserve unavailable forecasts', () => {
  const rows = capacityRows([
    { row: 3, column: 'G', value: 'alice' }, { row: 6, column: 'F', value: 'Estimate Factor' },
    { row: 6, column: 'G', value: '1.25' }, { row: 9, column: 'F', value: 'Team' },
    { row: 10, column: 'F', value: 'Blue' }, { row: 10, column: 'G', value: '40%' },
    { row: 10, column: 'C', value: '2' },
  ], ['alice']);
  assert.equal(rows[0].allocation, .4);
  const closed = example({ state: 'closed', time: { estimate: 7200, spent: 10_800 } });
  assert.equal(totalProgress([example(), closed]).remaining, 28_800);
  assert.equal(estimateFactor([closed, example({ state: 'closed', labels: ['Duplicate'] })]), 1.5);
  assert.equal(capacityForecast([example()], 'alice', 'Blue', rows, '2025-08-10').finish, '2025-08-18');
  assert.equal(capacityForecast([example({ time: undefined })], 'alice', 'Blue', rows, '2025-08-10').finish, null);
});

test('Gantt import extracts the diagram source and excludes hidden and cross-origin related entries', async () => {
  const name = 'gantts/Blue__service__10__main__dependency';
  const base = 'https://gitlab.example';
  const archive = zipSync({
    [name + '.html']: strToU8('<pre class="mermaid">gantt\n  title Delivery</pre><script>unused()</script>'),
    [name + '.json']: strToU8(JSON.stringify({ schema_version: 1, gitlab_url: base, chart: { kind: 'dependency', branch: 'main' }, related_projects: [
      { id: 1, name: 'Service', shown_in_related_projects: true, web_url: base + '/team/service' },
      { id: 2, name: 'Hidden', shown_in_related_projects: false, web_url: base + '/team/hidden' },
      { id: 3, name: 'Remote', shown_in_related_projects: true, web_url: 'https://elsewhere.invalid/project' },
    ] })),
  });
  const [chart] = await readGantt(Buffer.from(archive).toString('base64'), { ...defaultGantt, project: 10 }, base);
  assert.equal(chart.syntax, 'gantt\n  title Delivery');
  assert.deepEqual(chart.related?.map(project => [project.id, project.url]), [[1, base + '/team/service'], [3, '']]);
});
