import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DesktopActivity } from '../src/desktop-activity.ts';
import type { ActivitySnapshot } from '../src/desktop-activity.ts';
import { newDesktopTodos, subscribedEvent } from '../src/desktop-notification-events.ts';
import type { CacheKind, DirectCache } from '../src/direct-cache.ts';
import { GitLabError, GitLabReader } from '../src/gitlab.ts';
import type { CommentTarget } from '../src/gitlab.ts';
import { activityKey, todoPage } from '../src/model.ts';
import type { Discussion, DiscussionNote, Todo, WorkRef } from '../src/model.ts';

const origin = 'https://gitlab.example.test';
const viewer = { id: 1, name: 'Viewer', username: 'viewer' };
const author = { id: 2, name: 'Alex', username: 'alex' };
const issue = { kind: 'issue', projectId: 3, iid: 42 } as const;
const merge = { kind: 'merge_request', projectId: 3, iid: 18 } as const;
const now = Date.now();
const at = (offset: number) => new Date(now + offset).toISOString();
const target = (ref: WorkRef): CommentTarget => ({
  ref, title: ref.kind === 'issue' ? 'Fix alert rules' : 'Update pipeline', project: 'Core', updatedAt: at(-3_000),
  url: origin + (ref.kind === 'issue' ? '/team/core/-/issues/42' : '/team/core/-/merge_requests/18'), participant: false,
});
const todo = (id: number, patch: Partial<Todo> = {}): Todo => ({
  id, action: 'mentioned', author, title: target(issue).title, project: 'Core', url: target(issue).url,
  state: 'pending', createdAt: at(-80_000), ref: issue, ...patch,
});
const note = (id: number, person = author, offset = -80_000): DiscussionNote => ({
  id, author: person, body: 'A note', createdAt: at(offset), updatedAt: at(offset), system: false, internal: false, resolvable: false, resolved: false,
});

class FixtureReader extends GitLabReader {
  constructor() { super(origin); }
  pending: Todo[] = [];
  done: Todo[] = [];
  threads: Partial<Record<WorkRef['kind'], Discussion[]>> = {};
  targets: Partial<Record<WorkRef['kind'], CommentTarget>> = {};
  failIssues = false;
  windows: { kind: WorkRef['kind']; after: number }[] = [];
  doneSince?: number;
  subscribed = false;
  newIssues: Todo[] = [];
  unavailableProjects = new Set<number>();
  issueChecks: { id: number; since: number }[] = [];

  protected override async http<T>(): Promise<never> { throw new Error('Unexpected GitLab request'); }
  override async todos(state: Todo['state']) { return state === 'pending' ? this.pending : this.done; }
  override async desktopTodos(since: number, states?: Todo['state'][]) {
    assert.deepEqual(states, ['done']);
    this.doneSince = since;
    return this.done.filter(item => Date.parse(item.createdAt) >= since);
  }
  override async *commentTargets(kind: WorkRef['kind'], _viewer: number, after: string) {
    this.windows.push({ kind, after: Date.parse(after) });
    if (kind === 'issue' && this.failIssues) throw new GitLabError(429, 120);
    const ref = this.targets[kind];
    if (ref) yield [ref];
  }
  override async hasParticipant() { return false; }
  override async workSubscribed() { return this.subscribed; }
  override async discussions(ref: WorkRef) { return this.threads[ref.kind] ?? []; }
  override async *projectIssueActivity(id: number, _path: string, since: number, until: number) {
    this.issueChecks.push({ id, since });
    if (this.unavailableProjects.has(id)) throw new GitLabError(404);
    yield this.newIssues.filter(item => item.ref?.projectId === id && Date.parse(item.createdAt) >= since && Date.parse(item.createdAt) <= until);
  }
}

function memoryCache() {
  let stored: unknown;
  return {
    async read<T>(kind: CacheKind) { assert.equal(kind, 'activity'); return structuredClone(stored) as T | undefined; },
    async write(kind, id, value) { assert.equal(kind, 'activity'); assert.equal(id, 0); stored = structuredClone(value); },
    async remove() { stored = undefined; },
  } satisfies DirectCache;
}

test('desktop activity joins GitLab to-dos and relevant discussions, retaining distinct native actions', async () => {
  const reader = new FixtureReader();
  reader.pending = [todo(70, { noteId: 9 })];
  reader.done = [todo(42, { action: 'assigned', noteId: 9, state: 'done' })];
  reader.targets = { issue: { ...target(issue), participant: true }, merge_request: target(merge) };
  reader.subscribed = true;
  reader.threads = {
    issue: [{ id: 'thread', notes: [note(8, viewer, -90_000), note(9)] }],
    merge_request: [{ id: 'comment', notes: [note(10)] }],
  };
  const activity = new DesktopActivity(reader, viewer.id);
  try {
    await activity.refresh();
    const items = await activity.items();
    assert.deepEqual(items.map(item => [item.id, item.state, item.commentAction]), [
      [70, 'pending', 'comment_reply'], [42, 'done', 'comment_reply'], [-10, 'pending', undefined],
    ]);
    assert.equal(items[2].action, 'commented');
    assert.equal(items[2].url, target(merge).url + '#note_10');
    assert.deepEqual(todoPage(items, 1, false, '#42').items.map(item => item.id), [70, 42]);
    assert.equal(subscribedEvent(items[0], { replies: now - 85_000 }, viewer.id), 'replies');
    assert.deepEqual(newDesktopTodos(items, { mentions: 0, replies: 0, comments: 0 }, { 'note:9': now }, viewer.id, activityKey).map(item => item.id), [-10]);
  } finally { activity.stop(); }
});

test('failed discussions leave their cursor intact while other sources advance and cache supplies the restart', async () => {
  const cache = memoryCache();
  const reader = new FixtureReader();
  const old = now - 7 * 86_400_000;
  reader.pending = [todo(11, { createdAt: new Date(old).toISOString() })];
  reader.targets = { merge_request: { ...target(merge), participant: true } };
  reader.threads = { merge_request: [{ id: 'thread', notes: [note(10)] }] };
  reader.failIssues = true;
  const activity = new DesktopActivity(reader, viewer.id, cache);
  let snapshot: ActivitySnapshot | undefined;
  try {
    activity.observe(value => { snapshot = value; });
    await activity.refresh();
    assert.match(snapshot?.error ?? '', /Issue discussions/);
    assert.deepEqual(snapshot?.data?.map(item => item.id), [-10, 11]);
    await activity.refresh();
    assert.equal(reader.windows.filter(window => window.kind === 'issue').length, 1);
    assert.equal(reader.windows.filter(window => window.kind === 'merge_request').length, 2);
  } finally { activity.stop(); }

  const next = new FixtureReader();
  next.done = [todo(11, { createdAt: new Date(old).toISOString(), state: 'done' })];
  const restored = new DesktopActivity(next, viewer.id, cache);
  const snapshots: ActivitySnapshot[] = [];
  try {
    restored.observe(value => snapshots.push(value));
    await restored.refresh();
    assert.ok(snapshots.some(value => value.loading && value.data?.some(item => item.id === 11 && item.state === 'pending')));
    assert.ok(next.windows.find(window => window.kind === 'issue')!.after < now - 86_400_000);
    assert.ok(next.windows.find(window => window.kind === 'merge_request')!.after > now - 180_000);
    assert.equal(next.doneSince, old);
    assert.deepEqual((await restored.items()).map(item => [item.id, item.state]), [[-10, 'pending'], [11, 'done']]);
  } finally { restored.stop(); }
});

test('new issue alerts follow individual projects, overlap polls without duplicating and resume after restart', async () => {
  const cache = memoryCache();
  const reader = new FixtureReader();
  const since = now - 600_000;
  const follows = { 3: { since, path: 'team/core' } };
  const alert = (id: number, offset: number, projectId = 3) => todo(id, {
    action: 'issue_created', createdAt: at(offset), ref: { ...issue, projectId },
  });
  reader.pending = [todo(70)];
  reader.newIssues = [alert(69, -700_000), alert(70, -300_000), alert(71, -40_000), alert(72, -20_000, 4)];
  const activity = new DesktopActivity(reader, viewer.id, cache);
  try {
    await activity.refresh();
    assert.equal(reader.issueChecks.length, 0);
    const stop = activity.observe(() => {}, follows);
    await activity.refresh();
    await activity.refresh();
    assert.equal(reader.issueChecks[0].since, since);
    assert.ok(reader.issueChecks.at(-1)!.since > since);
    const items = await activity.items();
    assert.deepEqual(items.map(activityKey), ['issue-created:71', 'todo:70', 'issue-created:70']);
    assert.equal(subscribedEvent(items[0], { other: since }, viewer.id), undefined);
    stop();
  } finally { activity.stop(); }

  const next = new FixtureReader();
  next.newIssues = [alert(71, -40_000), alert(73, -10_000)];
  const restored = new DesktopActivity(next, viewer.id, cache);
  try {
    const stop = restored.observe(() => {}, follows);
    await restored.refresh();
    assert.ok(next.issueChecks[0].since > since);
    assert.deepEqual((await restored.items()).map(activityKey), ['issue-created:73', 'issue-created:71', 'issue-created:70']);
    next.unavailableProjects.add(3);
    await restored.refresh(true);
    assert.deepEqual(await restored.items(), []);
    stop();
    restored.observe(() => {}, {});
    await restored.refresh();
    assert.equal(next.issueChecks.length, 2);
  } finally { restored.stop(); }
});
