import assert from 'node:assert/strict';
import { test } from 'node:test';
import { desktopEvent, newDesktopTodos } from '../src/desktop-notification-events.ts';
import { GitLabReader } from '../src/gitlab.ts';
import type { Todo } from '../src/model.ts';
import { todoTargetLabel } from '../src/model.ts';

const origin = 'https://gitlab.example.test';
const since = Date.parse('2026-10-21T12:00:00Z');
const person = { id: 2, name: 'Alex', username: 'alex' };
const issue = { iid: 7, title: 'Add alert rules' };
const url = origin + '/team/core/-/issues/7#note_24';

test('desktop subscriptions filter events by category and start time, suppress self-activity and duplicates across polls', () => {
  const item = { title: issue.title, author: person, project: 'Core', state: 'pending', url, createdAt: new Date(since).toISOString() } as const;
  const todo = (id: number, action: string, patch: Partial<Todo> = {}): Todo => ({ ...item, id, action, ...patch });
  const choices = { mentions: since, assignments: since, reviewRequests: since };
  const events = [todo(7, 'review_requested'), todo(4, 'mentioned'), todo(4, 'mentioned', { state: 'done' }), todo(5, 'assigned'),
    todo(6, 'build_failed'), todo(3, 'assigned', { createdAt: new Date(since - 1).toISOString() }),
    todo(8, 'assigned', { author: { ...person, id: 1 } }), todo(1, 'mentioned')];
  const next = newDesktopTodos(events, choices, { 1: since }, 1);
  assert.deepEqual(next.map(event => [event.id, event.state]), [[4, 'done'], [5, 'pending'], [7, 'pending']]);
  assert.deepEqual(newDesktopTodos(events, choices, { 1: since, 4: since, 5: since, 7: since }, 1), []);
  assert.equal(desktopEvent('directly_addressed'), 'mentions');
  assert.equal(desktopEvent('added_approver'), 'approvals');
  assert.equal(desktopEvent('transfer_failed'), 'other');
});

test('desktop feed reads both To-do states, follows filtered pages, and stops at older activity', async () => {
  const raw = (id: number, state: Todo['state'], at: number, action_name: string) => ({
    id, state, action_name, created_at: new Date(at).toISOString(), target: issue, target_url: url, project: { id: 1, name: 'Core' }, author: person,
  });
  const requests: string[] = [];
  const reader = new class extends GitLabReader {
    protected async http<T>(url: URL) {
      const key = `${url.searchParams.get('state')}:${url.searchParams.get('page')}`;
      requests.push(key);
      assert.equal(url.searchParams.get('per_page'), '25');
      const pages: Record<string, [unknown[], string]> = {
        'pending:1': [[], '2'],
        'pending:2': [[raw(10, 'pending', since + 1, 'assigned')], '3'],
        'pending:3': [[raw(8, 'pending', since - 1, 'assigned')], '4'],
        'done:1': [[raw(10, 'done', since + 1, 'assigned'), raw(9, 'done', since, 'mentioned')], ''],
      };
      const [data, next] = pages[key];
      return { data: data as T, response: { headers: new Headers({ 'x-next-page': next }) } };
    }
  }(origin);
  const result = await reader.desktopTodos(since);
  assert.deepEqual(requests, ['pending:1', 'pending:2', 'pending:3', 'done:1']);
  assert.deepEqual(result.map(item => [item.id, item.state, item.noteId, item.ref?.iid]), [[10, 'done', 24, 7], [9, 'done', 24, 7]]);
});

test('to-do targets preserve GitLab types and identify older entries from their links or references', async () => {
  const entry = {
    state: 'pending', project: { id: 1, name: 'Core' }, author: person, action_name: 'mentioned', created_at: new Date(since).toISOString(),
  };
  const reader = new class extends GitLabReader {
    protected async http<T>() {
      const data = [
        { ...entry, id: 1, target_type: 'MergeRequest', target: { iid: 3, title: 'Review' }, target_url: origin + '/team/core/-/merge_requests/3' },
        { ...entry, id: 2, target_type: 'WorkItem', target: issue, target_url: url },
        { ...entry, id: 3, target_type: 'WikiPage::Meta', target: { title: 'Release checklist' }, target_url: origin + '/archived/checklist' },
        { ...entry, id: 4, target: issue, target_url: url },
      ];
      return { data: data as T, response: { headers: new Headers() } };
    }
  }(origin);
  const result = await reader.todoPage('pending', 1);
  assert.deepEqual(result.items.map(item => [todoTargetLabel(item), item.ref?.iid]), [
    ['Merge Request', 3], ['Work Item', 7], ['Wiki Page', undefined], ['Issue', 7],
  ]);
  assert.equal(todoTargetLabel({ url: '', ref: { kind: 'merge_request', projectId: 1, iid: 3 } }), 'Merge Request');
  assert.equal(todoTargetLabel({ url: origin + '/team/core?next=/-/issues/7' }), 'GitLab Item');
});
