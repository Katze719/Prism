import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GitLabReader } from '../src/gitlab.ts';
import { mergePage, timelinePage, todoPage } from '../src/model.ts';
import type { MergeRequest, TimelineItem, Todo } from '../src/model.ts';

const base = 'https://gitlab.example.test/gitlab';

class PaginatedReader extends GitLabReader {
  readonly requests: URL[] = [];

  constructor(private readonly pageLinks: (string | null)[], private readonly pageSizes: number[] = []) {
    super(base);
  }

  protected async http<T>(url: URL) {
    const index = this.requests.push(url) - 1;
    assert.ok(index < this.pageLinks.length, 'Unexpected extra page');
    const headers = new Headers();
    const link = this.pageLinks[index];
    if (link) headers.set('link', `<${link}>; rel="next"`);
    return { data: Array.from({ length: this.pageSizes[index] ?? 1 }, () => index + 1) as T, response: { headers } };
  }
}

test('project membership pagination drops GitLab defaults from continuation links', async () => {
  const reader = new PaginatedReader([
    `${base}/api/v4/projects?id_after=42&imported=false&membership=true&order_by=id&owned=false&page=1&pagination=keyset&per_page=100&simple=false&sort=asc&starred=false&statistics=false&with_custom_attributes=false&with_issues_enabled=false&with_merge_requests_enabled=false`,
    null,
  ]);
  assert.deepEqual(await reader.all('projects', { membership: true, order_by: 'id', sort: 'asc' }, true), [1, 2]);
  assert.deepEqual(Object.fromEntries(reader.requests[1].searchParams), {
    membership: 'true', order_by: 'id', sort: 'asc', per_page: '100', pagination: 'keyset', id_after: '42',
  });
});

test('issue cursors keep the original filters and omit GitLab route parameters', async () => {
  const reader = new PaginatedReader([
    '/gitlab/api/v4/projects/7/issues?cursor=opaque%2Bcursor%3D%3D&id=7&state=all&with_labels_details=false',
    null,
  ]);
  await reader.all('projects/7/issues', { scope: 'all', state: 'opened', order_by: 'created_at', sort: 'asc' }, true);
  assert.deepEqual(Object.fromEntries(reader.requests[1].searchParams), {
    scope: 'all', state: 'opened', order_by: 'created_at', sort: 'asc', per_page: '100', pagination: 'keyset', cursor: 'opaque+cursor==',
  });
});

test('offset pagination continues from the linked page when GitLab omits pagination headers', async () => {
  const reader = new PaginatedReader(['/gitlab/api/v4/groups?page=2&statistics=false', null, null], [100, 100, 1]);
  assert.equal((await reader.all('groups', { all_available: false })).length, 201);
  assert.deepEqual(reader.requests.map(url => url.searchParams.get('page')), ['1', '2', '3']);
  assert.ok(reader.requests.every(url => url.searchParams.get('all_available') === 'false' && !url.searchParams.has('statistics')));
});

test('a collection can return an offset link when it does not use the requested keyset pagination', async () => {
  const reader = new PaginatedReader(['/gitlab/api/v4/projects?page=2', null, null], [100, 100, 1]);
  assert.equal((await reader.all('projects', { membership: true, order_by: 'id', sort: 'asc' }, true)).length, 201);
  assert.deepEqual(reader.requests.map(url => url.searchParams.get('page')), [null, '2', '3']);
  assert.deepEqual(reader.requests.map(url => url.searchParams.get('pagination')), ['keyset', null, null]);
  assert.ok(reader.requests.every(url => url.searchParams.get('membership') === 'true'));
});

test('pagination keeps requests on the original GitLab endpoint', async () => {
  for (const link of ['https://other.example.test/gitlab/api/v4/projects?page=2', '/gitlab/api/v4/groups?page=2']) {
    const reader = new PaginatedReader([link]);
    await assert.rejects(reader.all('projects'), /invalid pagination link/i);
    assert.equal(reader.requests.length, 1);
  }
});

test('merge requests are filtered by role before pagination', () => {
  const authored = Array.from({ length: 25 }, (_, index): MergeRequest => ({
    id: index + 1, iid: index + 1, project: 'Backend', title: 'Backend update',
    url: base, draft: false, roles: ['Authored'], updatedAt: '2026-01-01T00:00:00Z',
  }));
  const review = { ...authored[0], id: 26, iid: 26, roles: ['Assigned', 'Review requested'] };
  const items = [...authored, review];

  assert.equal(mergePage(items, 1).hasMore, true);
  assert.deepEqual(mergePage(items, 2).items, [review]);
  assert.deepEqual(mergePage(items, 1, 'Review requested'), { items: [review], total: 1, hasMore: false });
  assert.deepEqual(mergePage(items, 1, 'Assigned').items, [review]);
  assert.deepEqual(mergePage(items, 1, 'Authored').items, authored);
  assert.deepEqual(mergePage(items, 1, undefined, '!26'), { items: [review], total: 1, hasMore: false });
  assert.deepEqual(mergePage(items, 1, 'Authored', '!26').items, []);
  assert.deepEqual(mergePage(items, 1, 'Review requested', 'BACKEND').items, [review]);
});

test('tab search applies to mentions and timeline categories before pagination', () => {
  const issue = { kind: 'issue' as const, projectId: 1, iid: 8 };
  const mentions: Todo[] = Array.from({ length: 26 }, (_, i) => ({
    id: i + 1, title: i === 25 ? 'Target issue' : 'Elsewhere', project: 'Core', url: base,
    author: { id: 3, name: 'Alex', username: 'alex' }, state: 'pending', action: 'mentioned',
    createdAt: '2026-11-30T12:00:00Z', ref: { ...issue, iid: i + 1 },
  }));
  const assigned = { ...mentions[25], id: 27, action: 'assigned' };
  assert.deepEqual(todoPage([...mentions, assigned], 1, true, ' target ').items, [mentions[25]]);
  assert.deepEqual(todoPage([...mentions, assigned], 1, false, '#26').items, [mentions[25], assigned]);
  const entry: TimelineItem = { id: 'issue:8', title: 'Target issue', detail: 'Core · #8', date: '2026-11-30',
    kind: 'issue', url: base, target: issue };
  const activity: TimelineItem = { ...entry, id: 'note:3', kind: 'mention' };
  assert.deepEqual(timelinePage([entry, activity], 1, 'activity', '#8', 1).items, [activity]);
  assert.deepEqual(timelinePage([entry, activity], 1, 'upcoming', 'core', 1).items, [entry]);
});
