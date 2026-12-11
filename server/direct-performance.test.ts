import assert from 'node:assert/strict';
import { setImmediate } from 'node:timers/promises';
import { test } from 'node:test';
import type { DirectCache } from '../src/direct-cache.ts';
import { directCache } from '../src/direct-cache.ts';
import { DirectRequests } from '../src/direct-requests.ts';
import { GitLabError, type RawIssue } from '../src/gitlab.ts';
import { SearchCatalog, type IndexedDocument } from '../src/local-search-index.ts';
import type { Issue, Page } from '../src/model.ts';
import { searchTerms } from '../src/search.ts';
import { DirectReader } from '../src/standalone.ts';

const gitlab = 'http://gitlab.example';
const user = { id: 1, username: 'alex', name: 'Alex' };
const date = new Date().toISOString();
const project = { id: 10, name: 'Fixture', path_with_namespace: 'team/fixture' };
type FixtureIssue = RawIssue & { user_notes_count: number };
const issue = (iid: number, fields: Partial<FixtureIssue> = {}): FixtureIssue => ({
  id: iid, iid, project_id: project.id, title: 'Cache refresh', state: 'opened', description: 'Reconcile the index',
  web_url: gitlab + '/team/fixture/-/issues/' + iid, updated_at: date, created_at: date,
  labels: [], milestone: null, due_date: null, closed_at: null, confidential: false, user_notes_count: 0, ...fields,
});
const url = (suffix: string) => new URL('/api/v4/' + suffix, gitlab);
type Response = { status: number; headers: [string, string][]; body: unknown };
const response = (body: unknown, headers: [string, string][] = [], status = 200): Response => ({ body, status, headers });
const fixtureReader = (transport: (url: URL) => Response | Promise<Response>, cache?: DirectCache, generation = 1) =>
  new DirectReader({ gitlabUrl: gitlab, generation, writable: false, persisted: Boolean(cache) }, (command, args) => {
    assert.equal(command, 'prism_direct_request');
    assert.equal((args as { generation: number }).generation, generation);
    return Promise.resolve(transport(new URL((args as { url: string }).url)));
  }, cache);

function memoryCache() {
  const entries = new Map<string, unknown>();
  const key = (kind: Parameters<DirectCache['read']>[0], id: number) => kind + ':' + id;
  return {
    async read<T>(kind: Parameters<DirectCache['read']>[0], id: number) { return structuredClone(entries.get(key(kind, id))) as T | undefined; },
    async write(kind, id, value) { entries.set(key(kind, id), structuredClone(value)); },
    async remove(kind, id) { entries.delete(key(kind, id)); },
  } satisfies DirectCache;
}

function deferred<T>() {
  let resolve: (value: T | PromiseLike<T>) => void = () => undefined;
  const promise = new Promise<T>(complete => { resolve = complete; });
  return { promise, resolve };
}

async function until<T>(read: () => Promise<T>, ready: (value: T) => boolean) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const value = await read();
    if (ready(value)) return value;
    await setImmediate();
  }
  assert.fail('The fixture did not reach the expected state');
}

test('the assigned board publishes its first cards while later pages are pending', { timeout: 5000 }, async t => {
  const second = deferred<Response>();
  const requested = deferred<void>();
  const previews: Issue[][] = [];
  const reader = fixtureReader(request => {
    assert.equal(request.pathname, '/api/v4/issues');
    assert.equal(request.searchParams.get('scope'), 'assigned_to_me');
    assert.equal(request.searchParams.get('state'), 'all');
    if (request.searchParams.get('page') === '1') {
      return response([issue(1), issue(2, { moved_to_id: 50 })], [['x-next-page', '2']]);
    }
    requested.resolve();
    return second.promise;
  });
  t.after(() => { second.resolve(response([])); reader.stop(); });
  const board = reader.personalBoardIssues(items => previews.push(items));
  await requested.promise;
  assert.deepEqual(previews.map(items => items.map(item => item.iid)), [[1]]);
  second.resolve(response([issue(3, { state: 'closed', closed_at: date })]));
  assert.deepEqual((await board).map(item => [item.iid, item.state]), [[1, 'opened'], [3, 'closed']]);
});

test('personal sections share the viewer, filter mentions, and page the inbox and timeline', async t => {
  const first = { id: 41, action_name: 'mentioned', target: { title: 'Mention', iid: 1 },
    project, author: user, state: 'pending', target_url: issue(1).web_url, created_at: date };
  const second = { ...first, id: 40, action_name: 'directly_addressed' };
  const groupPage = deferred<Response>();
  const calls: URL[] = [];
  const client = fixtureReader(request => {
    calls.push(request);
    switch (request.pathname) {
      case '/api/v4/user': return response(user);
      case '/api/v4/groups':
        return request.searchParams.get('page') === '1' ?
          response([{ id: 6, name: 'Team', full_path: 'team' }], [['x-next-page', '2']]) : groupPage.promise;
      case '/api/v4/issues': return response([issue(1)]);
      case '/api/v4/merge_requests': return response([]);
      case '/api/v4/todos': {
        const action = request.searchParams.get('action');
        if (action) return response([action === 'mentioned' ? first : second]);
        return response([first], [['x-next-page', ''], ['x-total', '1']]);
      }
      default: return assert.fail('Unexpected call ' + request.pathname);
    }
  });
  t.after(() => { groupPage.resolve(response([])); client.stop(); });
  await client.identity();
  const firstGroups = deferred<number[]>();
  const groups = client.groups(values => firstGroups.resolve(values.map(value => value.id)));
  assert.deepEqual(await firstGroups.promise, [6, 0]);
  const [assigned, mentions] = await Promise.all([client.assigned(), client.myMentions('pending'), client.myMerges()]);
  assert.equal(assigned.length, 1);
  assert.deepEqual(mentions.map(item => item.id), [41, 40]);
  assert.equal(calls.filter(request => request.pathname === '/api/v4/user').length, 1);
  assert.deepEqual(calls.filter(request => request.pathname === '/api/v4/todos').map(request => request.searchParams.get('action')).sort(),
    ['directly_addressed', 'mentioned']);
  assert.equal((await client.personalTimeline('all', 1, 3)).items.length, 1);
  await client.inbox('pending', 1);
  assert.deepEqual(calls.filter(request => request.pathname === '/api/v4/todos' && !request.searchParams.has('action'))
    .map(request => [request.searchParams.get('page'), request.searchParams.get('per_page')]), [['1', '25']]);
  assert.deepEqual((await client.personalTimeline('activity', 1, 3, 'MENTION')).items.map(item => item.title), ['Mention']);
  assert.deepEqual((await client.personalTimeline('upcoming', 1, 3, 'mention')).items, []);
  groupPage.resolve(response([]));
  await groups;
});

test('issue relationships preserve cross-project targets and load every merge request page', async t => {
  const merge = { iid: 7, title: 'Update the API', updated_at: date };
  const client = fixtureReader(request => {
    switch (request.pathname) {
      case '/api/v4/projects/10/issues/1/links':
        return response([{ ...issue(1, { project_id: 11, web_url: gitlab + '/other/web/-/issues/1' }), link_type: 'is_blocked_by' }]);
      case '/api/v4/projects/10/issues/1/related_merge_requests':
        assert.equal(request.searchParams.get('per_page'), '100');
        if (request.searchParams.get('page') === '1') {
          return response([{ ...merge, id: 21, project_id: 10, web_url: gitlab + '/team/fixture/-/merge_requests/7' }], [['x-next-page', '2']]);
        }
        assert.equal(request.searchParams.get('page'), '2');
        return response([{ ...merge, id: 22, project_id: 12, target_project_id: 11, web_url: gitlab + '/other/web/-/merge_requests/7' }]);
      default: return assert.fail('Unexpected call ' + request.pathname);
    }
  });
  t.after(() => client.stop());
  const reader = client.scopedReader(new AbortController().signal);
  const ref = { projectId: 10, iid: 1 };
  const [links, merges] = await Promise.all([reader.links(ref), reader.relatedMergeRequests(ref)]);
  assert.deepEqual(links.map(({ issue, kind }) => [issue.projectId, issue.iid, kind]), [[11, 1, 'blocked_by']]);
  assert.deepEqual(merges.map(item => [item.projectId, item.iid, item.project]), [[10, 7, 'fixture'], [11, 7, 'web']]);
});

test('cherry-pick uses the recorded merge commit and offers only writable branches', async t => {
  const mergeSha = 'a'.repeat(40), squashSha = 'b'.repeat(40), headSha = 'c'.repeat(40);
  const request = { id: 21, iid: 7, project_id: 10, title: 'Update the API', updated_at: date,
    web_url: gitlab + '/team/fixture/-/merge_requests/7', sha: headSha };
  const client = fixtureReader(url => {
    if (url.pathname === '/api/v4/projects/11/repository/branches') {
      return url.searchParams.get('page') === '1' ? response([
        { name: 'main', can_push: false }, { name: 'release/1.0', can_push: true },
      ], [['x-next-page', '2']]) : response([{ name: 'release/2.0', can_push: true }]);
    }
    switch (url.pathname) {
      case '/api/v4/projects/10/merge_requests/7': return response({ ...request, state: 'merged', merge_commit_sha: mergeSha, squash_commit_sha: squashSha });
      case '/api/v4/projects/10/merge_requests/8': return response({ ...request, state: 'merged', squash_commit_sha: squashSha });
      case '/api/v4/projects/10/merge_requests/9': return response({ ...request, state: 'merged' });
      case '/api/v4/projects/10/merge_requests/10': return response({ ...request, state: 'opened', merge_commit_sha: mergeSha });
      default: return assert.fail('Unexpected call ' + url.pathname);
    }
  });
  t.after(() => client.stop());
  const requests = await Promise.all([7, 8, 9, 10].map(iid => client.workDetail({ projectId: 10, iid, kind: 'merge_request' })));
  assert.deepEqual(requests.map(item => item.mergeCommit), [mergeSha, squashSha, undefined, undefined]);
  assert.deepEqual(await client.writableBranches(11), ['release/1.0', 'release/2.0']);
});

test('merge request rebase queues once and reads the result from GitLab', async t => {
  const ref = { projectId: 10, iid: 7 };
  let state = 'opened';
  let inProgress = false;
  let mergeError: string | null = null;
  let behind = 2;
  let mergeStatus = 'can_be_merged';
  let detailedMergeStatus = 'mergeable';
  const headSha = 'a'.repeat(40);
  let mergeBaseSha = 'b'.repeat(40);
  let canPush = true;
  let protectedBranch = false;
  let forcePush = false;
  let writes = 0;
  const client = new DirectReader({ gitlabUrl: gitlab, generation: 1, writable: true, persisted: false }, async (command, args) => {
    assert.equal(command, 'prism_direct_request');
    const { method, url: endpoint, body } = args as { method: string; url: string; body: unknown };
    assert.equal(body, undefined);
    if (method === 'GET') {
      const request = new URL(endpoint);
      if (request.pathname === '/api/v4/projects/11/repository/branches') {
        assert.equal(request.searchParams.get('search'), '^feature/rebase$');
        return response([{ name: 'feature/rebase', can_push: canPush, protected: protectedBranch, commit: { id: headSha } }]);
      }
      if (request.pathname === '/api/v4/projects/11/protected_branches') {
        return response([{ name: 'feature/*', allow_force_push: forcePush }, { name: 'release/*', allow_force_push: true }]);
      }
      if (request.pathname === '/api/v4/projects/10/repository/merge_base') {
        assert.deepEqual(request.searchParams.getAll('refs[]'), [headSha, 'refs/heads/main']);
        return response({ id: mergeBaseSha });
      }
      assert.equal(request.pathname, '/api/v4/projects/10/merge_requests/7');
      assert.equal(request.searchParams.get('include_rebase_in_progress'), 'true');
      return response({ title: 'Rebase fixture', web_url: gitlab + '/team/fixture/-/merge_requests/7', updated_at: date,
        state, source_project_id: 11, source_branch: 'feature/rebase', target_branch: 'main', merge_status: mergeStatus,
        rebase_in_progress: inProgress, merge_error: mergeError, detailed_merge_status: detailedMergeStatus,
        has_conflicts: mergeStatus === 'cannot_be_merged',
        diverged_commits_count: request.searchParams.has('include_diverged_commits_count') ? behind : undefined });
    }
    assert.equal(method, 'PUT');
    assert.equal(endpoint, url('projects/10/merge_requests/7/rebase').href);
    writes++;
    inProgress = true;
    return response({ rebase_in_progress: true }, [], 202);
  });
  t.after(() => client.stop());

  const reason = async () => (await client.workDetail({ ...ref, kind: 'merge_request' }, true)).rebaseBlockedReason;
  assert.equal(await reason(), null);
  await Promise.all([client.startMergeRebase(ref), client.startMergeRebase(ref)]);
  assert.equal(writes, 1);
  assert.equal((await client.checkMergeRebase(ref)).inProgress, true);
  assert.match((await reason())!, /in progress/);
  inProgress = false;
  mergeError = 'Rebase failed. Please rebase locally';
  assert.deepEqual(await client.checkMergeRebase(ref), { state: 'opened', inProgress: false, error: mergeError });
  behind = 0;
  assert.match((await reason())!, /up to date/);
  await assert.rejects(client.startMergeRebase(ref), { status: 422 });
  behind = 2;
  mergeStatus = 'cannot_be_merged';
  detailedMergeStatus = 'conflict';
  assert.match((await reason())!, /have conflicts/);
  await assert.rejects(client.startMergeRebase(ref), { status: 422 });
  assert.equal(writes, 1);

  mergeBaseSha = headSha;
  detailedMergeStatus = 'commits_status';
  assert.equal(await reason(), null);
  detailedMergeStatus = 'draft_status';
  await client.startMergeRebase(ref);
  assert.equal(writes, 2);
  inProgress = false;
  behind = 0;
  assert.match((await reason())!, /up to date/);

  behind = 2;
  mergeStatus = 'can_be_merged';
  detailedMergeStatus = 'mergeable';
  canPush = false;
  assert.match((await reason())!, /permission to push/);
  canPush = true;
  protectedBranch = true;
  assert.match((await reason())!, /protected from force pushes/);
  forcePush = true;
  assert.equal(await reason(), null);
  state = 'closed';
  assert.match((await reason())!, /Only open merge requests/);
  await assert.rejects(client.startMergeRebase(ref), { status: 422 });
  assert.equal(writes, 2);
});

test('auto-merge reads GitLab status and enables only for the confirmed commit and target', async t => {
  const ref = { projectId: 10, iid: 7 };
  const path = '/api/v4/projects/10/merge_requests/7';
  const head = 'a'.repeat(40);
  let state = 'opened';
  let enabled = false;
  let mergeImmediately = false;
  let canMerge = true;
  let writes = 0;
  const merge = () => ({ id: 21, iid: 7, state, title: 'Auto-merge fixture', updated_at: date,
    web_url: gitlab + '/team/fixture/-/merge_requests/7', target_branch: 'main', sha: head,
    merge_when_pipeline_succeeds: enabled, user: { can_merge: canMerge } });
  const client = new DirectReader({ gitlabUrl: gitlab, generation: 1, writable: true, persisted: false }, async (command, args) => {
    assert.equal(command, 'prism_direct_request');
    const request = args as { method: string; url: string; body: unknown };
    const endpoint = new URL(request.url).pathname;
    if (endpoint === path && request.method === 'GET') return response(merge());
    writes++;
    if (endpoint === `${path}/cancel_auto_merge`) {
      assert.equal(request.method, 'POST');
      assert.equal(request.body, undefined);
      enabled = false;
      return response(merge(), [], 201);
    }
    assert.equal(endpoint, `${path}/merge`);
    assert.equal(request.method, 'PUT');
    assert.deepEqual(request.body, { auto_merge: true, merge_when_pipeline_succeeds: true, sha: head });
    if (mergeImmediately) state = 'merged';
    else enabled = true;
    return response(merge());
  });
  t.after(() => client.stop());

  const edit = { enabled: true, expectedHead: head, expectedTarget: 'main' } as const;
  const status = async () => (await client.workDetail({ ...ref, kind: 'merge_request' })).autoMerge;
  assert.deepEqual(await status(), { enabled: false, canMerge: true, head });
  await assert.rejects(client.saveAutoMerge(ref, { ...edit, expectedHead: 'b'.repeat(40) }), { status: 409 });
  await assert.rejects(client.saveAutoMerge(ref, { ...edit, expectedTarget: 'release' }), { status: 409 });
  canMerge = false;
  await assert.rejects(client.saveAutoMerge(ref, edit), { status: 403 });
  assert.equal(writes, 0);
  canMerge = true;
  assert.equal(await client.saveAutoMerge(ref, edit), 'enabled');
  assert.equal(await client.saveAutoMerge(ref, edit), 'enabled');
  assert.deepEqual(await status(), { enabled: true, canMerge: true, head });
  assert.equal(writes, 1);
  assert.equal(await client.saveAutoMerge(ref, { enabled: false }), 'canceled');
  assert.equal((await status())?.enabled, false);
  mergeImmediately = true;
  assert.equal(await client.saveAutoMerge(ref, edit), 'merged');
  assert.equal(writes, 3);
});

test('auto-merge cancellation checks the result on older GitLab versions', async t => {
  const ref = { projectId: 10, iid: 7 };
  let enabled = true;
  let fail = true;
  const client = new DirectReader({ gitlabUrl: gitlab, generation: 1, writable: true, persisted: false }, async (_command, args) => {
    const request = args as { method: string; url: string; body: unknown };
    const endpoint = new URL(request.url).pathname;
    assert.equal(request.body, undefined);
    if (request.method === 'GET') return response({ state: 'opened', merge_when_pipeline_succeeds: enabled });
    assert.equal(request.method, 'POST');
    if (endpoint.endsWith('/cancel_auto_merge')) return response({}, [], 404);
    assert.ok(endpoint.endsWith('/cancel_merge_when_pipeline_succeeds'));
    if (fail) return response({ status: 'error', http_status: 406 }, [], 201);
    enabled = false;
    return response({ status: 'success' }, [], 201);
  });
  t.after(() => client.stop());

  await assert.rejects(client.saveAutoMerge(ref, { enabled: false }), { status: 422 });
  fail = false;
  assert.equal(await client.saveAutoMerge(ref, { enabled: false }), 'canceled');
});

test('management shows a scoped snapshot before its delta and rechecks confidential issues', async t => {
  const cache = memoryCache();
  const delta = deferred<Response>();
  const deltaRequested = deferred<URL>();
  const calls: URL[] = [];
  const client = fixtureReader(request => {
    calls.push(request);
    if (request.pathname === '/api/v4/groups') return response([{ id: 6, name: 'Team', full_path: 'team' }]);
    if (request.pathname === '/api/v4/groups/6/projects') return response([project]);
    if (request.pathname === '/api/v4/groups/6/issues') {
      deltaRequested.resolve(request);
      return delta.promise;
    }
    if (request.pathname === '/api/v4/projects/10/issues') {
      assert.deepEqual(request.searchParams.getAll('iids[]'), ['2']);
      return response([]);
    }
    return assert.fail('Unexpected call ' + request.pathname);
  }, cache);
  t.after(() => { delta.resolve(response([])); client.stop(); });
  const previous = client.normalizeIssue(issue(1));
  await cache.write('workspace', 6, { updatedAt: date, reconciledAt: date, projectIds: [10, 11], issues: [
    previous, client.normalizeIssue(issue(2, { confidential: true })), { ...previous, projectId: 11, iid: 3 },
  ] });
  const published: { state: string; count: number }[] = [];
  const overview = client.management(6, {}, false, value => published.push({ state: value.sync.state, count: value.counts.open }));
  const list = client.managementIssues(6, {}, 1);
  assert.ok((await deltaRequested.promise).searchParams.has('updated_after'));
  assert.deepEqual(published, [{ state: 'stale', count: 1 }]);
  delta.resolve(response([issue(1, { moved_to_id: 9 }), issue(4)]));
  assert.deepEqual((await list).items.map(item => item.iid), [4]);
  assert.equal((await overview).sync.state, 'ready');
  assert.equal((await client.management(6, { q: 'refresh' }, false)).counts.open, 1);
  assert.equal(calls.filter(request => request.pathname === '/api/v4/groups/6/issues').length, 1);
});

test('local index preserves accents, typo matching, references and the selected project scope', () => {
  const catalog = new SearchCatalog();
  const documents: IndexedDocument[] = [
    { parent: 'issue', iid: 1, kind: 'epic', noteId: null, title: 'cafe cache', content: 'cafe cache', terms: searchTerms('Café cache'), updated: date },
    { parent: 'issue', iid: 1, kind: 'comment', noteId: 7, title: '', content: 'reconcile cache', terms: searchTerms('reconcile cache'), updated: date },
  ];
  catalog.replace(10, documents);
  catalog.replace(11, documents);
  const find = (query: string, kind?: 'epic' | 'comment') => catalog.find({ projects: [10], offset: 0, pageSize: 20, query, kind });
  assert.deepEqual(find('CAFÉ cahce').items.map(item => item.doc.kind), ['epic']);
  assert.deepEqual(find('cac', 'comment').items.map(item => item.doc.noteId), [7]);
  assert.deepEqual(find('#1').items.map(item => item.projectId), [10]);
  assert.equal(find('!1').items.length, 0);
  const updated = { ...documents[1], content: 'followup decision', terms: ['followup', 'decision'] };
  catalog.replaceNotes(10, 'issue', 1, [updated]);
  assert.equal(find('reconcile', 'comment').items.length, 0);
  assert.deepEqual(find('follow', 'comment').items.map(item => item.doc.noteId), [7]);
  assert.deepEqual(find('#1').items.map(item => item.doc.kind), ['epic']);
  catalog.replaceNotes(10, 'issue', 1, []);
  assert.equal(find('follow', 'comment').items.length, 0);
  assert.equal(catalog.find({ projects: [11], offset: 0, pageSize: 20, query: 'reconcile' }).items.length, 1);
});

test('encrypted cache transport publishes bounded parts and rejects an incomplete snapshot', async () => {
  const files = new Map<number | undefined, unknown>();
  const cache = directCache(1, async <T>(_command: string, args?: unknown) => {
    const { part, request } = args as { part?: number; request: { action: string; value: unknown } };
    if (request.action === 'read') return files.get(part) as T;
    const page = request.value as { rows?: unknown[]; format?: string };
    if (part === undefined) assert.ok(files.size > 1 && page.format === 'parts-v1');
    else assert.ok(page.rows && page.rows.length <= 128);
    files.set(part, structuredClone(request.value));
    return true as T;
  });
  const snapshot = { issues: Array.from({ length: 500 }, (_, i) => issue(i + 1)), updatedAt: date };
  files.set(undefined, snapshot);
  assert.deepEqual(await cache.read('workspace', 10), snapshot);
  await cache.write('workspace', 10, snapshot);
  assert.deepEqual(await cache.read('workspace', 10), snapshot);
  files.set(2, { ...files.get(2) as object, version: 'different' });
  assert.equal(await cache.read('workspace', 10), undefined);
  files.delete(2);
  assert.equal(await cache.read('workspace', 10), undefined);
});

test('cold reference lookup uses the first authorized project page while discovery continues', async t => {
  const later = deferred<Response>();
  const next = url('projects');
  next.searchParams.set('pagination', 'keyset');
  next.searchParams.set('id_after', '10');
  const client = fixtureReader(request => {
    switch (request.pathname) {
      case '/api/v4/projects':
        return request.searchParams.has('id_after') ? later.promise : response([project], [['link', '<' + next.href + '>; rel="next"']]);
      case '/api/v4/issues':
        assert.equal(request.searchParams.get('iids[]'), '1');
        return response([issue(1), issue(2), issue(1, { project_id: 11 })]);
      case '/api/v4/projects/10/issues':
      case '/api/v4/projects/10/merge_requests': return response([]);
      default: return assert.fail('Unexpected call ' + request.pathname);
    }
  });
  t.after(() => { later.resolve(response([])); client.stop(); });
  const page = await client.search('#1', undefined, 1);
  assert.equal(page.state, 'indexing');
  assert.deepEqual(page.items.map(item => [item.projectId, item.iid]), [[10, 1]]);
});

test('search is usable while comments index, reuses checks, and suppresses denied stored results after restart', async t => {
  const cache = memoryCache();
  const notes = deferred<Response>();
  const startNotes = deferred<void>();
  const discussion = { id: 'thread1', notes: [{ id: 7, body: 'An authorization comment', author: user, created_at: date, updated_at: date }] };
  const row = issue(1, { user_notes_count: 1 });
  let checks = 0;
  let threadChecks = 0;
  let revoked = false;
  const transport = (request: URL) => {
    switch (request.pathname) {
      case '/api/v4/projects': return response([project]);
      case '/api/v4/issues': return response([]);
      case '/api/v4/projects/10/issues': return response([row]);
      case '/api/v4/projects/10/merge_requests': return response([]);
      case '/api/v4/projects/10/issues/1':
        checks++;
        return revoked ? response(null, [], 403) : response(row);
      case '/api/v4/projects/10/issues/1/discussions':
        startNotes.resolve();
        return notes.promise;
      case '/api/v4/projects/10/issues/1/discussions/thread1':
        threadChecks++;
        return response(discussion);
      default: return assert.fail('Unexpected call ' + request.pathname);
    }
  };
  const reader = fixtureReader(transport, cache);
  t.after(() => { notes.resolve(response([])); reader.stop(); });
  await reader.search('#1', undefined, 1);
  await startNotes.promise;
  const progressive: number[] = [];
  assert.equal((await reader.search('cache', undefined, 1, { publish: page => progressive.push(page.items.length) })).items.length, 1);
  assert.deepEqual(progressive, [1]);
  assert.equal((await reader.search('cahce', undefined, 1)).items.length, 1);
  assert.equal(checks, 1);
  notes.resolve(response([discussion]));
  const comment = await until(() => reader.search('authorization', 'comment', 1), page => page.items.length === 1);
  assert.equal(comment.items[0].noteId, 7);
  assert.equal((await reader.search('authorization', 'comment', 1)).items.length, 1);
  assert.equal(checks, 1);
  assert.equal(threadChecks, 1);
  assert.ok(await cache.read('search', 10));
  reader.stop();

  revoked = true;
  const restarted = fixtureReader(transport, cache, 2);
  t.after(() => restarted.stop());
  const blocked = await until(() => restarted.search('#1', undefined, 1), page => page.state === 'ready');
  assert.deepEqual(blocked.items, []);
  assert.equal(checks, 2);
  assert.equal(threadChecks, 1);
});

test('rate limits defer all queued work and the scheduler gives interactive work priority', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const requests = new DirectRequests();
  t.after(() => requests.stop());
  const gate = deferred<void>();
  const calls: string[] = [];
  const enqueue = (name: string, background: boolean) => requests.run(async () => {
    calls.push(name);
    if (name !== 'foreground') await gate.promise;
  }, background);
  const parallel = [enqueue('first', true), enqueue('second', true), enqueue('third', true), enqueue('foreground', false)];
  assert.deepEqual(calls, ['first', 'second', 'foreground']);
  gate.resolve();
  await Promise.all(parallel);
  assert.deepEqual(calls, ['first', 'second', 'foreground', 'third']);
  await assert.rejects(requests.run(async () => { throw new GitLabError(429, 5); }, true), /rate-limiting/);
  await assert.rejects(enqueue('blocked', false), /rate-limiting/);
  now += 5_000;
  await enqueue('retried', true);
  assert.deepEqual(calls.slice(-2), ['third', 'retried']);
});

test('a shared GitLab read survives until its last consumer cancels', async t => {
  const scheduler = new DirectRequests();
  t.after(() => scheduler.stop());
  const first = new AbortController();
  const second = new AbortController();
  const cancelled = deferred<void>();
  let calls = 0;
  const read = (signal: AbortSignal) => new Promise<void>((_resolve, reject) => {
    calls++;
    signal.addEventListener('abort', () => { cancelled.resolve(); reject(signal.reason); }, { once: true });
  });
  const a = scheduler.run(read, true, '/api/v4/projects', first.signal);
  const b = scheduler.run(read, false, '/api/v4/projects', second.signal);
  assert.equal(calls, 1);
  first.abort();
  await assert.rejects(a, { name: 'AbortError' });
  second.abort();
  await assert.rejects(b, { name: 'AbortError' });
  await cancelled.promise;
});

test('first management rows use the authorized group without waiting for project discovery', async t => {
  const projectPage = deferred<Response>();
  const full = deferred<Response>();
  const shown = deferred<Page<Issue>>();
  const client = fixtureReader(request => {
    if (request.pathname === '/api/v4/groups') return response([{ id: 6, name: 'Team', full_path: 'team' }]);
    if (request.pathname === '/api/v4/groups/6/projects') return projectPage.promise;
    if (request.pathname === '/api/v4/groups/6/issues') {
      if (request.searchParams.get('per_page') !== '25') return full.promise;
      return response([
        { ...issue(1), web_url: gitlab + '/team/fixture/-/issues/1' },
        { ...issue(2), web_url: gitlab + '/unrelated/fixture/-/issues/2' },
        { ...issue(3), web_url: 'https://unrelated.example/team/fixture/-/issues/3' },
      ]);
    }
    return assert.fail('Unexpected GitLab endpoint ' + request.pathname);
  });
  t.after(() => { projectPage.resolve(response([project])); full.resolve(response([])); client.stop(); });
  const result = client.managementIssues(6, { state: 'opened' }, 1, shown.resolve);
  void result.catch(() => undefined);
  const preview = await shown.promise;
  assert.equal(preview.partial, true);
  assert.deepEqual(preview.items.map(item => item.iid), [1]);
  projectPage.resolve(response([project]));
  full.resolve(response([{ ...issue(1), web_url: gitlab + '/team/fixture/-/issues/1' }]));
  assert.deepEqual((await result).items.map(item => item.iid), [1]);
});
