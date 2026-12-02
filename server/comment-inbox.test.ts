import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CommentInbox } from '../src/comment-inbox.ts';
import { GitLabError, GitLabReader } from '../src/gitlab.ts';
import type { Todo } from '../src/model.ts';

const origin = 'https://gitlab.example.test/gitlab';
const viewer = { id: 1, username: 'alex', name: 'Alex' };
const colleague = { id: 2, username: 'sam', name: 'Sam' };

test('participant comments and replies enter the inbox without duplicating GitLab To-dos', async t => {
  let now = Date.parse('2026-11-30T10:00:00Z');
  t.mock.method(Date, 'now', () => now);
  const stamp = new Date(now - 60_000).toISOString();
  const previous = new Date(now - 2 * 86_400_000).toISOString();
  const issueUrl = `${origin}/team/example/-/issues/3`;
  const mrUrl = `${origin}/team/example/-/merge_requests/4`;
  const ref = { kind: 'issue' as const, projectId: 7, iid: 3 };
  const rawIssue = { iid: 3, project_id: 7, title: 'Issue for operational discussion', web_url: issueUrl,
    updated_at: stamp, user_notes_count: 5, author: colleague };
  const rawMr = { iid: 4, project_id: 7, target_project_id: 7, title: 'Review branch', web_url: mrUrl,
    updated_at: stamp, user_notes_count: 2, reviewers: [viewer] };
  const note = (id: number, author = colleague, stampAt = stamp, system = false) =>
    ({ id, body: `Note ${id}`, author, created_at: stampAt, updated_at: stampAt, system });
  const thread = { id: 'own-thread', notes: [note(11), note(1, viewer, previous)] };
  const issueNotes = [thread, { id: 'general', notes: [note(12), note(13, colleague, stamp, true), note(14, viewer), note(15, colleague, previous)] }];
  const mrNotes = [{ id: 'changes', notes: [note(21), note(22)] }];
  const requests: URL[] = [];
  let revoked = false;
  const reader = new class extends GitLabReader {
    protected async http<T>(url: URL) {
      requests.push(url);
      const path = url.pathname.replace('/gitlab/api/v4/', '');
      const data: Record<string, unknown> = {
        issues: [rawIssue, { ...rawIssue, iid: 8, web_url: `${origin}/team/example/-/issues/8` }],
        merge_requests: [rawMr],
        'projects/7/issues/3/participants': [viewer, colleague],
        'projects/7/issues/8/participants': [colleague],
        'projects/7/issues/3/discussions': issueNotes,
        'projects/7/issues/3/discussions/own-thread': thread,
        'projects/7/issues/3/discussions/general': issueNotes[1],
        'projects/7/merge_requests/4/discussions': mrNotes,
        'projects/7/merge_requests/4/discussions/changes': mrNotes[0],
        todos: [{ id: 5, action_name: 'mentioned', state: 'done', created_at: stamp, target: { iid: 4, title: 'Review branch' },
          target_url: mrUrl, note: { id: 22 }, author: colleague, project: { id: 7, name: 'Example' } }],
      };
      assert.ok(path in data, `Unexpected GitLab request ${path}`);
      if (path === 'todos') assert.equal(url.searchParams.get('state'), 'done');
      if (path === 'issues' || path === 'merge_requests') assert.equal(url.searchParams.get('scope'), 'all');
      if (revoked && path.startsWith('projects/7/issues/3/discussions/')) throw new GitLabError(403);
      return { data: data[path] as T, response: { headers: new Headers({ 'x-next-page': '' }) } };
    }
  }(origin);
  const inbox = new CommentInbox();
  t.after(() => inbox.stop());
  await inbox.refresh(reader, viewer.id);
  assert.ok(inbox.hasComments);
  const done: Todo = { id: 5, noteId: 22, title: 'Review branch', url: mrUrl, project: 'example',
    author: colleague, state: 'done', action: 'mentioned', createdAt: stamp };
  assert.deepEqual((await inbox.page(reader, [done], 1, '', true)).items.map(item => item.id), [5, -11, -12, -21]);
  assert.ok(!requests.some(url => url.pathname.endsWith('/todos')));
  const result = await inbox.page(reader, [], 1, '');
  assert.deepEqual(result.items.map(item => [item.id, item.action, item.url]), [
    [-11, 'comment_reply', issueUrl + '#note_11'], [-12, 'commented', issueUrl + '#note_12'], [-21, 'commented', mrUrl + '#note_21'],
  ]);
  const mention: Todo = { id: 6, noteId: 11, url: issueUrl + '#note_11', title: 'Issue for operational discussion',
    project: 'example', author: colleague, state: 'pending', action: 'mentioned', ref, createdAt: stamp };
  assert.deepEqual((await inbox.page(reader, [mention], 1, '#3')).items.map(item => item.id), [6, -12]);
  assert.ok(!requests.some(url => url.pathname.includes('/issues/8/discussions')));
  now += 30_000;
  revoked = true;
  await inbox.refresh(reader, viewer.id);
  assert.deepEqual((await inbox.page(reader, [], 1, '')).items.map(item => item.id), [-21]);
  const attempts = requests.filter(url => url.pathname.endsWith('/issues') && url.searchParams.has('updated_after'));
  assert.equal(attempts.length, 2);
  assert.ok(Date.parse(attempts[1].searchParams.get('updated_after')!) > Date.parse(attempts[0].searchParams.get('updated_after')!));
  assert.equal(requests.filter(url => url.pathname.endsWith('/issues/3/participants')).length, 1);
});
