import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { test } from 'node:test';
import { createApp } from './index.ts';
import { configuration } from './config.ts';
import { epicDescription } from '../src/epics.ts';
import type { SearchPage } from '../src/model.ts';
import type { WorkspacePage } from '../src/workspace-tools.ts';
import { parseDuration } from '../src/workspace-tools.ts';

const group = 1906;
const profiles = {
  owner: { id: 1, name: 'Alex Morgan', username: 'alex', avatar_url: '/uploads/-/system/user/avatar/1/photo.png' },
  guest: { id: 2, name: 'Sam Rivera', username: 'sam', avatar_url: 'http://secure.gravatar.com/avatar/fixture' },
  stranger: { id: 3, name: 'Riley Fox', username: 'riley', avatar_url: 'https://unrelated.example/avatar/photo.png' },
  sync: { id: 4, name: 'Group bot', username: 'sync', avatar_url: '' },
};
type Profile = keyof typeof profiles;
const projects = [
  { id: 10, name: 'api', path_with_namespace: 'engineering/api', issues_enabled: true },
  { id: 11, name: 'web', path_with_namespace: 'engineering/nested/web', issues_enabled: true },
];
const date = new Date().toISOString();
const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
const milestones = [
  { id: 30, group_id: group, title: 'Sprint 24', description: 'Group delivery plan.', start_date: yesterday, due_date: yesterday, state: 'active', updated_at: date },
  { id: 31, project_id: 10, title: 'Sprint 25', description: 'Project delivery plan.', start_date: yesterday, due_date: yesterday, state: 'active', updated_at: date },
];
const labels = [
  { name: 'Operations', color: '#5588aa' },
  { name: 'Review', color: '#8f84cc' },
  { name: 'Archived', color: '#cccccc', archived: true },
];
type FixtureIssue = {
  id: number; iid: number; project_id: number; title: string; web_url: string; state: string; labels: string[];
  description: string; assignees: { id: number; name: string; username: string }[]; milestone: typeof milestones[number] | null;
  due_date: string | null; created_at: string; updated_at: string; closed_at: string | null; confidential: boolean; user_notes_count: number;
  author: typeof profiles.owner; time_stats: { time_estimate: number; total_time_spent: number };
};

function issue(project_id: number, iid: number, title: string, confidential = false, closed = false): FixtureIssue {
  return { id: project_id * 100 + iid, iid, project_id, title, web_url: '', state: closed ? 'closed' : 'opened',
    labels: ['Operations'], description: 'A detailed fixture.', assignees: iid === 1 ? [profiles.owner] : [],
    milestone: milestones[0], due_date: yesterday, created_at: date, updated_at: date, closed_at: closed ? date : null, confidential, user_notes_count: 0,
    author: profiles.owner, time_stats: { time_estimate: 14_400, total_time_spent: 7200 } };
}

async function upstream() {
  const issues = [issue(10, 1, 'Plan the API'), issue(10, 2, 'Confidential work', true), issue(11, 1, 'Nested project'), issue(10, 3, 'Shipped feature', false, true)];
  issues[0].description = 'The service must handle burst throttling under load.';
  issues[0].user_notes_count = 1;
  issues[1].description = 'Confidential codename clockwork.';
  issues[2].description = 'Contains the zircon reconciliation workflow.';
  const issueNote = { id: 41, body: 'The telemetry contract has a correlation identifier.', author: profiles.guest, system: false, created_at: date, updated_at: date };
  const mergeNote = { id: 42, body: 'The idempotency header should be documented.', author: profiles.guest, system: false, created_at: date, updated_at: date };
  const threads = new Map([
    ['issues:10:1', [{ id: 'fixture-issue-thread', notes: [issueNote] }]],
    ['merge_requests:10:7', [{ id: 'fixture-merge-thread', notes: [mergeNote] }]],
  ]);
  let nextNote = 43;
  const issueLinks: { id: number; a: FixtureIssue; b: FixtureIssue }[] = [];
  let nextLink = 1;
  let hideIssueNote = false;
  const member = new Set<Profile>(['owner', 'guest', 'sync']);
  let projectNotification: { level: string; events?: Record<string, boolean> } = { level: 'custom', events: { new_release: true } };
  let hideProject = false;
  let gitlabUrl = '';
  const mergeFields = { title: 'Review the API', description: 'Updates the pagination protocol.', updated_at: date, state: 'opened',
    labels: ['Operations'], milestone: milestones[0] as typeof milestones[number] | null, assignees: [profiles.owner], reviewers: [profiles.owner] };
  const merge = () => ({ id: 61, iid: 7, project_id: 10, web_url: gitlabUrl + '/engineering/api/-/merge_requests/7',
    ...mergeFields, draft: mergeFields.title.startsWith('Draft:'), user_notes_count: threads.get('merge_requests:10:7')!.flatMap(thread => thread.notes).length });
  const updateLabels = (existing: string[], patch: { add_labels?: string; remove_labels?: string }) =>
    [...new Set([...existing, ...(patch.add_labels?.split(',') ?? [])])].filter(name => !patch.remove_labels?.split(',').includes(name));
  const after = (previous: string) => new Date(Math.max(Date.now(), Date.parse(previous) + 1)).toISOString();
  let refreshes = 0;
  const reply = (response: ServerResponse, value: unknown, status = 200) => {
    response.writeHead(status, { 'Content-Type': 'application/json', 'X-Next-Page': '' });
    response.end(JSON.stringify(value));
  };
  const body = async (request: IncomingMessage) => {
    let payload = '';
    for await (const chunk of request) payload += String(chunk);
    return payload;
  };
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url!, gitlabUrl);
      const path = url.pathname;
      if (path === '/ai/chat/completions') {
        assert.equal(request.headers.authorization, 'Bearer fixture-ai-key');
        const input = JSON.parse(await body(request));
        assert.equal(input.model, 'fixture-model');
        assert.deepEqual(JSON.parse(input.messages[1].content), { title: 'Draft title', description: 'Selected draft.' });
        return reply(response, { choices: [{ message: { content: 'Clarify workspace access' } }] });
      }
      if (path === '/oauth/token') {
        const form = new URLSearchParams(await body(request));
        assert.ok(form.has('client_secret'));
        const isRefresh = form.get('grant_type') === 'refresh_token';
        if (isRefresh) refreshes++;
        else assert.ok(form.get('code_verifier')!.length > 43);
        const profile = isRefresh ? form.get('refresh_token')?.replace('refresh:', '') : form.get('code');
        if (!profile || !(profile in profiles)) return reply(response, {}, 400);
        return reply(response, { access_token: profile, refresh_token: 'refresh:' + profile, expires_in: 3600 });
      }
      const header = String(request.headers['private-token'] ?? request.headers.authorization?.slice(7) ?? '');
      const profile = (header === 'group-fixture-token' ? 'sync' : header === 'personal-fixture-token' ? 'owner' : header) as Profile;
      const user = profiles[profile];
      if (!user) return reply(response, {}, 401);
      const visible = (item: FixtureIssue) => member.has(profile) && (!hideProject || item.project_id !== 11 || profile === 'sync') &&
        (!item.confidential || profile === 'owner' || profile === 'sync' || item.assignees.some(person => person.id === user.id));
      if (path === '/api/v4/user') return reply(response, user);
      if (path === '/api/v4/users') {
        const username = url.searchParams.get('username')?.toLowerCase();
        if (username !== '17000358') return reply(response, []);
        return reply(response, [
          { id: 100, username: '17000358-x', name: 'Another user' },
          { id: 101, username: '17000358', name: 'Numeric reviewer', email: 'private@example.invalid',
            avatar_url: gitlabUrl + '/uploads/user/avatar/101/photo.png', web_url: gitlabUrl + '/17000358' },
        ]);
      }
      if (path === '/api/v4/personal_access_tokens/self') return reply(response, { id: 88, user_id: user.id, scopes: ['read_api'], active: true, revoked: false });
      if (path === '/api/v4/glql') {
        if (header !== 'personal-fixture-token') return reply(response, {}, 403);
        const query = JSON.parse(await body(request)).glql_yaml;
        const rows = query.includes('type = MergeRequest') ? [] : issues.filter(item => visible(item) && item.state === 'opened');
        return reply(response, { data: { nodes: rows.map(item => ({ id: `gid://gitlab/WorkItem/${item.id}`, iid: String(item.iid), title: item.title,
          webUrl: item.web_url.replace('/-/issues/', '/-/work_items/') })), pageInfo: { hasNextPage: false } } });
      }
      if (path === '/api/graphql') {
        const { query, variables } = JSON.parse(await body(request));
        const project = projects.find(item => item.path_with_namespace === variables.path);
        const item = issues.find(item => item.project_id === project?.id && item.iid === Number(variables.iid));
        const writable = profile === 'owner';
        if (query.includes('PrismWorkPermissions')) {
          const canRead = query.includes('mergeRequest') ? project?.id === 10 && Number(variables.iid) === 7 && member.has(profile) :
            item && visible(item);
          return reply(response, { data: { project: { item: canRead ?
            { userPermissions: { updateIssue: writable, updateMergeRequest: writable, createNote: true, adminIssue: writable } } : null } } });
        }
        return reply(response, { data: { project: { issue: item && visible(item) ? { userPermissions: { readIssue: true, updateIssue: writable, adminIssue: writable } } : null } } });
      }
      if (path === '/api/v4/todos') {
        const item = issues[0];
        const state = url.searchParams.get('state');
        return reply(response, [{ id: state === 'pending' ? 4 : 5, state, target: { title: item.title, iid: item.iid }, target_url: item.web_url + '#note_41',
          project: { name: 'api', id: item.project_id }, author: profiles.guest, action_name: 'mentioned', created_at: date }]);
      }
      if (path === '/api/v4/merge_requests') {
        const scope = url.searchParams.get('scope');
        const state = url.searchParams.get('state');
        const search = url.searchParams.get('search')?.toLowerCase();
        const matches = member.has(profile) && (!state || state === 'all' || mergeFields.state === state) &&
          (scope === 'all' || scope === 'created_by_me' && profile === 'owner' ||
           scope === 'assigned_to_me' && mergeFields.assignees.some(person => person.id === user.id) ||
           scope === 'reviews_for_me' && mergeFields.reviewers.some(person => person.id === user.id)) &&
          (!search || mergeFields.description.toLowerCase().includes(search));
        return reply(response, matches ? [merge()] : []);
      }
      if (path === '/api/v4/issues') {
        const state = url.searchParams.get('state') ?? 'all';
        const q = url.searchParams.get('search')?.toLowerCase();
        const iids = url.searchParams.getAll('iids[]');
        const found = issues.filter(item => visible(item) && (state === 'all' || item.state === state) &&
          item.assignees.some(person => person.id === user.id) && (!iids.length || iids.includes(String(item.iid))) &&
          (!q || [item.title, item.description].some(text => text.toLowerCase().includes(q))));
        const order = url.searchParams.get('order_by');
        if (order === 'created_at' || order === 'updated_at') {
          found.sort((a, b) => url.searchParams.get('sort') === 'asc' ?
            a[order].localeCompare(b[order]) : b[order].localeCompare(a[order]));
        }
        return reply(response, found);
      }
      if (path === '/api/v4/projects') {
        const allowed = url.searchParams.has('membership') ? member.has(profile) : profile === 'owner' || profile === 'sync';
        return reply(response, allowed ? projects.filter(project => !hideProject || project.id !== 11) : []);
      }
      if (path === '/api/v4/projects/10/notification_settings') {
        if (profile !== 'owner') return reply(response, {}, 404);
        if (request.method === 'PUT') {
          const fields = JSON.parse(await body(request));
          assert.deepEqual(fields, { level: 'global' });
          projectNotification = fields;
        }
        return reply(response, projectNotification);
      }
      if (path === '/api/v4/projects/10' && profile === 'owner') {
        return reply(response, { ...projects[0], namespace: { kind: 'group', id: group } });
      }
      if (path === `/api/v4/groups/${group}/notification_settings` && profile === 'owner') {
        return reply(response, { level: 'mention' });
      }
      const discussionMatch = path.match(/^\/api\/v4\/projects\/(\d+)\/(issues|merge_requests)\/(\d+)\/discussions(?:\/([\w-]+)(\/notes(?:\/(\d+))?)?)?$/);
      if (discussionMatch) {
        const [, project, kind, iid, threadId, replyPath, noteId] = discussionMatch;
        const item = issues.find(item => item.project_id === Number(project) && item.iid === Number(iid));
        const canRead = kind === 'issues' ? item && visible(item) : project === '10' && iid === '7' && member.has(profile);
        if (!canRead) return reply(response, {}, 404);
        const key = `${kind}:${project}:${iid}`;
        const current = threads.get(key) ?? [];
        const selected = current.find(item => item.id === threadId);
        if (request.method === 'PUT') {
          const note = selected?.notes.find(note => note.id === Number(noteId));
          if (!note) return reply(response, {}, 404);
          if (note.author.id !== user.id) return reply(response, {}, 403);
          note.body = JSON.parse(await body(request)).body;
          note.updated_at = after(note.updated_at);
          return reply(response, note);
        }
        if (request.method === 'POST') {
          const patch = JSON.parse(await body(request));
          const note = { id: nextNote++, body: patch.body, author: user, system: false, created_at: date, updated_at: date };
          const created = { id: 'fixture-thread-' + note.id, notes: [note] };
          if (replyPath) {
            if (!selected) return reply(response, {}, 404);
            selected.notes.push(note);
          } else current.push(created);
          threads.set(key, current);
          if (kind === 'issues' && item) item.user_notes_count++;
          return reply(response, replyPath ? note : created, 201);
        }
        const visibleThreads = current.map(thread => ({ ...thread, notes: thread.notes.filter(note => !hideIssueNote || note.id !== issueNote.id) }));
        if (threadId) return selected ? reply(response, visibleThreads.find(thread => thread.id === threadId)) : reply(response, {}, 404);
        return reply(response, visibleThreads);
      }
      const groupMatch = path.match(/^\/api\/v4\/groups\/1906(?:\/(.*))?$/);
      if (groupMatch) {
        if (!member.has(profile)) return reply(response, {}, 404);
        const route = groupMatch[1];
        if (!route) return reply(response, { id: group, name: 'Engineering', full_path: 'engineering' });
        if (route.startsWith('members/all/')) return reply(response, { access_level: profile === 'owner' ? 50 : profile === 'sync' ? 15 : 10 });
        if (route === 'access_tokens/77') return reply(response, { id: 77, user_id: 4, scopes: ['read_api'], active: true, revoked: false, access_level: 15 });
        if (route === 'projects') return reply(response, projects.filter(project => !hideProject || project.id !== 11 || profile === 'sync'));
        if (route === 'milestones') return reply(response, [milestones[0]]);
        if (route === 'milestones/30') {
          const result = milestones[0];
          if (request.method === 'PUT') {
            if (profile !== 'owner') return reply(response, {}, 403);
            const patch = JSON.parse(await body(request));
            Object.assign(result, { title: patch.title, description: patch.description, start_date: patch.start_date, due_date: patch.due_date,
              state: patch.state_event === 'close' ? 'closed' : patch.state_event === 'activate' ? 'active' : result.state, updated_at: after(result.updated_at) });
          }
          return reply(response, result);
        }
        if (route === 'issues') return reply(response, issues.filter(item => visible(item) &&
          (!url.searchParams.has('state') || item.state === url.searchParams.get('state')) &&
          (!url.searchParams.has('search') || item.description.includes(url.searchParams.get('search')!))));
        if (route === 'merge_requests') return reply(response, url.searchParams.has('milestone') ? [merge()] : []);
      }
      const projectMatch = path.match(/^\/api\/v4\/projects\/(10|11)\/(.+)$/);
      if (projectMatch && member.has(profile)) {
        const project = Number(projectMatch[1]);
        const route = projectMatch[2];
        if (project === 11 && hideProject && profile !== 'sync') return reply(response, {}, 404);
        if (route.startsWith('members/all/')) return reply(response, { access_level: profile === 'owner' ? 50 : 10 });
        if (route === 'users') return reply(response, [profiles.owner, profiles.guest]);
        if (route === 'labels') return reply(response, labels);
        if (route === 'milestones') return reply(response, milestones);
        if (project === 10 && route === 'milestones/31') return reply(response, milestones[1]);
        if (route === 'merge_requests') return reply(response, project === 10 ? [merge()] : []);
        if (project === 10 && route === 'merge_requests/7') {
          if (request.method === 'PUT') {
            if (profile !== 'owner') return reply(response, {}, 403);
            const patch = JSON.parse(await body(request));
            if ('title' in patch) mergeFields.title = patch.title;
            if ('description' in patch) mergeFields.description = patch.description;
            if (patch.state_event) mergeFields.state = patch.state_event === 'close' ? 'closed' : 'opened';
            if ('assignee_ids' in patch) mergeFields.assignees = Object.values(profiles).filter(person => patch.assignee_ids.includes(person.id));
            if ('reviewer_ids' in patch) mergeFields.reviewers = Object.values(profiles).filter(person => patch.reviewer_ids.includes(person.id));
            if ('milestone_id' in patch) mergeFields.milestone = milestones.find(item => item.id === patch.milestone_id) ?? null;
            mergeFields.labels = updateLabels(mergeFields.labels, patch);
            mergeFields.updated_at = after(mergeFields.updated_at);
          }
          return reply(response, merge());
        }
        if (project === 10 && route === 'merge_requests/7/notes') return reply(response, [mergeNote]);
        if (project === 10 && route === 'merge_requests/7/notes/42') return reply(response, mergeNote);
        const time = route.match(/^issues\/(\d+)\/(time_stats|time_estimate|reset_time_estimate|add_spent_time)$/);
        if (time) {
          const item = issues.find(item => item.project_id === project && item.iid === Number(time[1]));
          if (!item || !visible(item)) return reply(response, {}, 404);
          if (request.method === 'POST') {
            if (profile !== 'owner') return reply(response, {}, 403);
            if (time[2] === 'reset_time_estimate') item.time_stats.time_estimate = 0;
            else {
              const duration = String(JSON.parse(await body(request)).duration);
              const signed = (duration.startsWith('-') ? -1 : 1) * parseDuration(duration.replace(/^-/, ''));
              if (time[2] === 'time_estimate') item.time_stats.time_estimate = signed;
              else item.time_stats.total_time_spent += signed;
            }
            item.updated_at = after(item.updated_at);
          }
          return reply(response, item.time_stats);
        }
        if (route === 'issues') {
          if (request.method === 'POST') {
            if (profile !== 'owner') return reply(response, {}, 403);
            const patch = JSON.parse(await body(request));
            const iid = Math.max(0, ...issues.filter(item => item.project_id === project).map(item => item.iid)) + 1;
            const item = { ...issue(project, iid, patch.title), description: patch.description, due_date: patch.due_date,
              web_url: `${gitlabUrl}/${projects.find(value => value.id === project)!.path_with_namespace}/-/issues/${iid}` };
            issues.push(item);
            return reply(response, item, 201);
          }
          return reply(response, issues.filter(item => item.project_id === project && visible(item) &&
            (!url.searchParams.has('state') || item.state === url.searchParams.get('state'))));
        }
        const match = route.match(/^issues\/(\d+)(?:\/(links|notes)(?:\/(\d+))?)?$/);
        if (match) {
          const item = issues.find(item => item.project_id === project && item.iid === Number(match[1]));
          if (!item || !visible(item)) return reply(response, {}, 404);
          if (match[2] === 'notes') {
            const notes = project === 10 && item.iid === 1 && !hideIssueNote ? [issueNote] : [];
            if (!match[3]) return reply(response, notes);
            const note = notes.find(value => value.id === Number(match[3]));
            return note ? reply(response, note) : reply(response, {}, 404);
          }
          if (match[2] === 'links') {
            if (request.method === 'POST') {
              const patch = JSON.parse(await body(request));
              const target = issues.find(value => value.project_id === patch.target_project_id && value.iid === patch.target_issue_iid);
              if (profile !== 'owner' || !target || !visible(target)) return reply(response, {}, 403);
              issueLinks.push({ id: nextLink++, a: item, b: target });
              return reply(response, {}, 201);
            }
            if (request.method === 'DELETE') {
              const index = issueLinks.findIndex(link => link.id === Number(match[3]) && (link.a === item || link.b === item));
              if (index < 0) return reply(response, {}, 404);
              issueLinks.splice(index, 1);
              return reply(response, {});
            }
            return reply(response, issueLinks.flatMap(({ id, a, b }) => {
              const target = a === item ? b : b === item ? a : undefined;
              return target && visible(target) ? [{ ...target, link_type: 'relates_to', issue_link_id: id }] : [];
            }));
          }
          if (request.method === 'PUT') {
            if (profile !== 'owner') return reply(response, {}, 403);
            const patch = JSON.parse(await body(request));
            if (patch.assignee_ids) item.assignees = Object.values(profiles).filter(person => patch.assignee_ids.includes(person.id));
            if ('milestone_id' in patch) item.milestone = milestones.find(milestone => milestone.id === patch.milestone_id) ?? null;
            if ('title' in patch) item.title = patch.title;
            if ('description' in patch) item.description = patch.description;
            if ('due_date' in patch) item.due_date = patch.due_date;
            item.labels = updateLabels(item.labels, patch);
            if (patch.state_event) item.state = patch.state_event === 'close' ? 'closed' : 'opened';
            item.updated_at = after(item.updated_at);
          }
          return reply(response, item);
        }
      }
      return reply(response, {}, 404);
    } catch {
      return reply(response, {}, 500);
    }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  gitlabUrl = `http://127.0.0.1:${address.port}`;
  for (const item of issues) item.web_url = `${gitlabUrl}/${projects.find(project => project.id === item.project_id)!.path_with_namespace}/-/issues/${item.iid}`;
  return { gitlabUrl, stop: () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())),
    hide: () => { hideProject = true; }, setNoteVisible: (visible: boolean) => { hideIssueNote = !visible; }, issues, refreshes: () => refreshes };
}

test('Prism returns a JSON auto-merge result to an authenticated client', async t => {
  const config = configuration({
    GITLAB_URL: 'https://gitlab.example.test', PRISM_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    GITLAB_CLIENT_ID: 'prism-test', GITLAB_CLIENT_SECRET: 'prism-test-secret', DATABASE_URL: 'postgres://localhost/prism-test',
  });
  const { app, store } = createApp(config);
  t.after(() => app.close());
  t.mock.method(store, 'session', async () => profiles.owner);
  t.mock.method(store, 'grant', async () => ({ access: 'fixture', refresh: 'fixture', expiresAt: Date.now() + 3600_000 }));
  t.mock.method(store, 'lock', async (_key: string, work: () => Promise<unknown>) => work());
  const head = 'a'.repeat(40);
  const path = '/api/v4/projects/10/merge_requests/7';
  t.mock.method(globalThis, 'fetch', async (url: URL, options: RequestInit) => {
    const merge = { state: 'opened', target_branch: 'main', sha: head, merge_when_pipeline_succeeds: false, user: { can_merge: true } };
    if (url.pathname === path && options.method === 'GET') return Response.json(merge);
    assert.equal(url.pathname, `${path}/merge`);
    assert.equal(options.method, 'PUT');
    assert.deepEqual(JSON.parse(String(options.body)), { auto_merge: true, merge_when_pipeline_succeeds: true, sha: head });
    return Response.json({ ...merge, merge_when_pipeline_succeeds: true });
  });
  const response = await app.inject({ url: '/api/work/merge_request/10/7/auto-merge', method: 'PUT',
    headers: { authorization: 'Bearer ' + 'a'.repeat(48) }, payload: { enabled: true, expectedHead: head, expectedTarget: 'main' } });
  assert.equal(response.statusCode, 200);
  assert.match(response.headers['content-type']!, /application\/json/);
  assert.deepEqual(response.json(), { result: 'enabled' });
});

const db = process.env.PRISM_TEST_DATABASE_URL;
test('Prism with PostgreSQL and a GitLab REST, GraphQL and GLQL fixture', { skip: !db, timeout: 30_000 }, async t => {
  const source = await upstream();
  t.after(() => source.stop());
  const config = configuration({
    PRISM_APP_URL: 'http://localhost:5173', GITLAB_URL: source.gitlabUrl, PRISM_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    GITLAB_CLIENT_ID: 'prism-test', GITLAB_CLIENT_SECRET: 'prism-test-secret', DATABASE_URL: db,
    PRISM_GROUPS: JSON.stringify([{ id: group }]), PRISM_GLQL_READS: 'true',
    PRISM_AI_URL: source.gitlabUrl + '/ai', PRISM_AI_API_KEY: 'fixture-ai-key', PRISM_AI_MODEL: 'fixture-model',
  });
  const { app, store, management } = createApp(config);
  const name = 'prism_test_' + randomBytes(6).toString('hex');
  const setup = await store.pool.connect();
  await setup.query(`CREATE SCHEMA ${name}`);
  const addSchema = (connection: typeof setup) => void connection.query(`SET search_path TO ${name}`);
  await setup.query(`SET search_path TO ${name}`);
  store.pool.on('connect', addSchema);
  setup.release();
  const run = (url: string, options: { method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'; token?: string; payload?: object; origin?: string } = {}) =>
    app.inject({ url, method: options.method ?? 'GET', headers: {
      ...(options.token?.startsWith('prism_session=') ? { cookie: options.token } : options.token ? { authorization: 'Bearer ' + options.token } : {}),
      ...(options.origin ? { origin: options.origin } : {}),
    }, payload: options.payload });
  const scope = '/api/groups/' + group;

  const login = async (who: Profile) => {
    const start = await app.inject('/api/auth/gitlab');
    assert.equal(start.statusCode, 302);
    const url = new URL(start.headers.location!);
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    const state = url.searchParams.get('state');
    const browserState = String(start.headers['set-cookie']).split(';')[0];
    const bad = await app.inject(`/api/auth/callback?code=${who}&state=${state}`);
    assert.equal(bad.headers.location, '/?auth_error=1');
    const good = await app.inject({ url: `/api/auth/callback?code=${who}&state=${state}`, headers: { cookie: browserState } });
    assert.equal(good.headers.location, '/');
    return (good.headers['set-cookie'] as string[])[0].split(';')[0];
  };

  async function ready(token: string) {
    for (let attempt = 0; attempt < 60; attempt++) {
      const response = await run(scope + '/overview', { token });
      assert.equal(response.statusCode, 200, response.body);
      if (response.json().sync.state === 'ready') return response.json();
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error('Group did not synchronize');
  }

  async function searchReady(token: string, query: string, kind?: string) {
    const params = new URLSearchParams({ q: query, ...(kind && { kind }) });
    for (let attempt = 0; attempt < 80; attempt++) {
      const response = await run('/api/search?' + params, { token });
      assert.equal(response.statusCode, 200, response.body);
      const result = response.json<SearchPage>();
      if (result.state === 'ready') return result;
      await new Promise(resolve => setTimeout(resolve, 60));
    }
    throw new Error('GitLab projects were not indexed for search.');
  }

  try {
    await store.migrate();
    assert.equal((await run('/api/viewer')).json().user, null);
    assert.equal((await run('/api/personal')).statusCode, 401);
    const token = await login('owner');
    const guest = await login('guest');
    const outsider = await login('stranger');
    const notification = '/api/personal/notification-projects/10';
    const override = (await run(notification, { token })).json();
    assert.equal(override.own.level, 'custom');
    const reset = { inherit: true, expectedVersion: override.version };
    const changeNotification = (payload: object) => run(notification, { method: 'PUT', token, origin: config.appUrl, payload });
    assert.equal((await changeNotification({ ...reset, event: 'releases', enabled: false })).statusCode, 400);
    const inherited = await changeNotification(reset);
    assert.equal(inherited.statusCode, 200, inherited.body);
    assert.deepEqual(inherited.json().own, { level: 'global' });
    assert.deepEqual(inherited.json().effective, { level: 'mention' });
    assert.equal(inherited.json().source, 'Group · engineering');
    assert.equal((await changeNotification(reset)).statusCode, 409);
    const viewer = (await run('/api/viewer', { token })).json();
    const ownerAvatar = source.gitlabUrl + profiles.owner.avatar_url;
    const guestAvatar = 'https://secure.gravatar.com/avatar/fixture';
    assert.deepEqual(viewer.user, { id: 1, name: 'Alex Morgan', username: 'alex', avatarUrl: ownerAvatar });
    assert.equal(viewer.workspaceAI, true);
    assert.equal((await run('/api/viewer', { token: outsider })).json().user.avatarUrl, undefined);
    const profileUrl = '/api/users/profile?username=17000358';
    assert.equal((await run(profileUrl)).statusCode, 401);
    assert.deepEqual((await run(profileUrl, { token })).json(), {
      id: 101, username: '17000358', name: 'Numeric reviewer', avatarUrl: source.gitlabUrl + '/uploads/user/avatar/101/photo.png',
      webUrl: source.gitlabUrl + '/17000358',
    });
    assert.equal((await run('/api/users/profile?username=unavailable', { token })).json(), null);
    const aiPayload = { action: 'title', input: { title: 'Draft title', description: 'Selected draft.' } };
    assert.equal((await run('/api/workspace/ai', { method: 'POST', payload: aiPayload })).statusCode, 401);
    const suggested = await run('/api/workspace/ai', { method: 'POST', token, origin: config.appUrl, payload: aiPayload });
    assert.equal(suggested.statusCode, 200, suggested.body);
    assert.deepEqual(suggested.json(), { text: 'Clarify workspace access' });
    assert.equal((await run(scope + '/overview', { token: outsider })).statusCode, 404);
    const personal = await run('/api/personal', { token });
    assert.equal(personal.statusCode, 200, personal.body);
    assert.equal(personal.json().counts.issues, 2);
    assert.equal(personal.json().issues[0].assignees[0].avatarUrl, ownerAvatar);
    assert.deepEqual(personal.json().reviews[0].roles, ['Assigned', 'Authored', 'Review requested']);
    const historicalIssue = source.issues.find(item => item.state === 'closed')!;
    const previousAssignees = historicalIssue.assignees;
    historicalIssue.assignees = [profiles.owner];
    try {
      const historical = await run('/api/personal/issues?state=closed&q=%233&size=100', { token });
      assert.equal(historical.statusCode, 200, historical.body);
      assert.equal(historical.json().items[0].id, historicalIssue.id);
      const all = await run('/api/personal/issues?state=all&size=100', { token });
      assert.equal(all.json().items.length, 3);
      const descriptionMatch = await run('/api/personal/issues?q=burst+throttling&size=100', { token });
      assert.equal(descriptionMatch.json().items[0].title, 'Plan the API');
      assert.equal((await run('/api/personal/issues', { token })).json().total, 2);
    } finally { historicalIssue.assignees = previousAssignees; }
    const nestedIssue = source.issues.find(item => item.project_id === 11)!;
    const previousCreated = nestedIssue.created_at;
    nestedIssue.created_at = new Date(Date.parse(previousCreated) + 1000).toISOString();
    try {
      const created = await run('/api/personal/issues?orderBy=created_at', { token });
      assert.equal(created.statusCode, 200, created.body);
      assert.equal(created.json().items[0].projectId, 11);
      const updated = await run('/api/personal/issues?orderBy=updated_at', { token });
      assert.equal(updated.statusCode, 200, updated.body);
      assert.equal(updated.json().items[0].projectId, 10);
    } finally { nestedIssue.created_at = previousCreated; }
    const board = await run('/api/personal/board', { token });
    const boardPage = await run('/api/personal/board?page=1', { token });
    assert.equal(boardPage.statusCode, 200, boardPage.body);
    assert.equal(boardPage.json().items.length, 2);
    assert.deepEqual(boardPage.json().items, board.json());
    assert.match((await run('/api/personal/mentions?state=done', { token })).json().items[0].url, /#note_41$/);
    assert.equal((await run('/api/personal/mentions?state=done&q=plan+the+api', { token })).json().total, 1);
    assert.equal((await run('/api/personal/mentions?state=done&q=unrelated', { token })).json().total, 0);
    const inbox = (await run('/api/personal/inbox', { token })).json();
    assert.equal(inbox.items.length, 1);
    assert.equal(inbox.items[0].author.avatarUrl, guestAvatar);
    const allActivity = await run('/api/personal/inbox?state=all&q=plan+the+api', { token });
    assert.equal(allActivity.statusCode, 200, allActivity.body);
    assert.deepEqual(allActivity.json().items.map((item: { state: string }) => item.state), ['done', 'pending']);
    const desktopFeed = '/api/personal/desktop-notifications?since=';
    assert.equal((await run(desktopFeed + Date.parse(date))).statusCode, 401);
    assert.deepEqual((await run(desktopFeed + Date.parse(date), { token })).json().map((item: { id: number }) => item.id), [4, 5]);
    assert.deepEqual((await run(desktopFeed + (Date.parse(date) + 1), { token })).json(), []);

    const settings = '/api/settings/personal-token';
    const tokenForm = { method: 'PUT' as const, payload: { token: 'personal-fixture-token' } };
    assert.equal((await run(settings, { ...tokenForm, token })).statusCode, 403);
    assert.equal((await run(settings, { ...tokenForm, token: guest, origin: config.appUrl })).statusCode, 422);
    assert.equal((await run(settings, { ...tokenForm, token, origin: config.appUrl })).statusCode, 204);
    const glql = await run(scope + '/glql-check', { method: 'POST', token, origin: config.appUrl, payload: { type: 'Issue' } });
    assert.equal(glql.statusCode, 200, glql.body);
    assert.equal(glql.json().matches, true);

    const groupSettings = { method: 'PUT' as const, origin: config.appUrl, payload: { token: 'group-fixture-token', tokenId: 77 } };
    assert.equal((await run(scope + '/token', { ...groupSettings, token: guest })).statusCode, 403);
    assert.equal((await run(scope + '/token', { ...groupSettings, token })).statusCode, 204);
    const managementData = await ready(token);
    assert.equal(managementData.sync.indexed, true);
    assert.equal(managementData.counts.open, 3);
    assert.equal(managementData.medianDays, 0);
    const multiFilter = scope + '/issues?state=opened&projects=10,11&assignees=0,1&milestones=0,30';
    const either = await run(multiFilter + '&anyAssignee=true', { token });
    assert.equal(either.statusCode, 200, either.body);
    assert.equal(either.json().items.length, 3);
    const both = await run(multiFilter + '&anyAssignee=false', { token });
    assert.equal(both.statusCode, 200, both.body);
    assert.equal(both.json().items.length, 0);
    assert.equal((await ready(guest)).counts.open, 2);
    assert.equal((await run(scope + '/issues?state=opened', { token: guest })).json().items.some((item: { confidential: boolean }) => item.confidential), false);
    const workspace = (await run(scope + '/workspace', { token })).json<WorkspacePage>();
    assert.equal(workspace.issues.find(item => item.iid === 3)?.author?.username, 'alex');
    assert.equal((await run(scope + '/workspace', { token: guest })).json<WorkspacePage>().issues.some(item => item.confidential), false);
    const changes = scope + '/workspace/changes';
    const closeOut = { projectId: 10, iid: 3, expectedUpdatedAt: workspace.issues.find(item => item.iid === 3)!.updatedAt,
      completed: true, spent: 3600, expectedSpent: 7200 };
    const edited = await run(changes, { token, method: 'POST', origin: config.appUrl, payload: [closeOut, { ...closeOut, projectId: 999 }] });
    assert.equal(edited.statusCode, 200, edited.body);
    assert.deepEqual(edited.json()[0].applied, ['completed', 'spent']);
    assert.equal(edited.json()[0].issue.time.spent, 3600);
    assert.equal(edited.json()[1].errors.length, 1);
    const stale = await run(changes, { token, method: 'POST', origin: config.appUrl, payload: [closeOut] });
    assert.deepEqual(stale.json()[0].applied, []);
    assert.equal(stale.json()[0].issue.time.spent, 3600);

    const epicPath = scope + '/epics';
    const epicInput = { projectId: 10, title: 'Platform modernization', description: 'Modernize shared services.', startDate: yesterday, dueDate: yesterday };
    assert.equal((await run(epicPath, { method: 'POST', token, origin: config.appUrl, payload: { ...epicInput, dueDate: '2000-01-01' } })).statusCode, 400);
    assert.equal((await run(epicPath, { token })).json().length, 0);
    const created = await run(epicPath, { method: 'POST', token, origin: config.appUrl, payload: epicInput });
    assert.equal(created.statusCode, 201, created.body);
    const epic = created.json();
    assert.equal(epic.total, 0);
    assert.equal(epic.startDate, yesterday);
    assert.equal(source.issues.find(issue => issue.iid === epic.iid && issue.project_id === 10)?.description,
      epicDescription(epicInput.description, yesterday));
    const epicDetail = epicPath + '/10/' + epic.iid;
    const changeMember = (projectId: number, iid: number, session = token, method: 'PUT' | 'DELETE' = 'PUT') =>
      run(epicDetail + '/members', { method, token: session, origin: config.appUrl, payload: { projectId, iid } });
    assert.equal((await changeMember(10, epic.iid)).statusCode, 422);
    assert.equal((await changeMember(11, 1, guest)).statusCode, 403);
    for (const [project, iid] of [[10, 2], [10, 3], [11, 1], [11, 1]]) {
      assert.equal((await changeMember(project, iid)).statusCode, 204);
    }
    const epicList = (await run(epicPath, { token })).json();
    assert.equal(epicList[0].total, 3);
    assert.equal(epicList[0].closed, 1);
    assert.equal((await run(epicDetail, { token: guest })).json().issues.length, 2);
    assert.equal((await changeMember(11, 1, token, 'DELETE')).statusCode, 204);
    assert.equal((await run(epicDetail, { token })).json().issues.length, 2);

    assert.equal((await run('/api/search?q=telemetry')).statusCode, 401);
    const fuzzy = await searchReady(token, 'telemtry contract', 'comment');
    assert.equal(fuzzy.items[0]?.noteId, 41);
    assert.match(fuzzy.items[0].url, /issues\/1#note_41$/);
    assert.equal((await searchReady(token, 'burst throttling', 'issue')).items[0]?.iid, 1);
    assert.equal((await searchReady(token, 'pagination protocol', 'merge_request')).items[0]?.iid, 7);
    assert.match((await searchReady(token, 'idempotency', 'comment')).items[0].url, /merge_requests\/7#note_42$/);
    assert.equal((await searchReady(token, '!7')).items[0]?.kind, 'merge_request');
    assert.equal((await searchReady(token, 'modernization', 'epic')).items[0]?.iid, epic.iid);
    assert.equal((await searchReady(token, 'clockwork')).items.length, 1);
    assert.equal((await searchReady(guest, 'clockwork')).items.length, 0);
    assert.equal((await searchReady(token, 'zircon')).items.length, 1);
    source.setNoteVisible(false);
    assert.equal((await searchReady(token, 'telemtry contract', 'comment')).items.length, 0);
    source.setNoteVisible(true);

    const planning = scope + '/issues/10/1/plan';
    const plan = { method: 'PATCH' as const, origin: config.appUrl, payload: { assigneeId: 2, milestoneId: 31, expectedUpdatedAt: date } };
    assert.equal((await run(planning, { ...plan, token: guest })).statusCode, 403);
    const saved = await run(planning, { ...plan, token });
    assert.equal(saved.statusCode, 200, saved.body);
    assert.equal(saved.json().milestone.id, 31);
    assert.equal(saved.json().assignees[0].id, 2);
    assert.equal((await run(planning, { ...plan, token })).statusCode, 409);

    const issueWork = '/api/work/issue/10/1';
    const issueDetail = (await run(issueWork, { token })).json();
    const guestDetail = (await run(issueWork, { token: guest })).json();
    assert.equal(issueDetail.author.avatarUrl, ownerAvatar);
    assert.equal(issueDetail.editable && issueDetail.canComment, true);
    assert.equal(guestDetail.editable, false);
    assert.equal(guestDetail.canComment, true);
    const issueEdit = { method: 'PUT' as const, origin: config.appUrl, payload: {
      title: 'Plan the public API', description: 'Review **rate limits**.', expectedUpdatedAt: issueDetail.updatedAt, dueDate: null,
    } };
    assert.equal((await run(issueWork, { ...issueEdit, token: guest })).statusCode, 403);
    const updatedIssue = await run(issueWork, { ...issueEdit, token });
    assert.equal(updatedIssue.statusCode, 200, updatedIssue.body);
    assert.equal(updatedIssue.json().description, issueEdit.payload.description);
    assert.equal(updatedIssue.json().dueDate, null);
    assert.equal((await run(issueWork, { ...issueEdit, token })).statusCode, 409);
    const issueOptions = await run(issueWork + '/edit-options', { token });
    assert.equal(issueOptions.statusCode, 200, issueOptions.body);
    assert.deepEqual(issueOptions.json().labels.map((label: { name: string }) => label.name), ['Operations', 'Review']);
    assert.equal((await run(issueWork + '/edit-options', { token: guest })).statusCode, 403);
    const issueLabels = await run(issueWork, { ...issueEdit, token,
      payload: { labels: [], expectedUpdatedAt: updatedIssue.json().updatedAt } });
    assert.equal(issueLabels.statusCode, 200, issueLabels.body);
    assert.deepEqual(issueLabels.json().labels, []);
    assert.equal(issueLabels.json().description, issueEdit.payload.description);

    const mrWork = '/api/work/merge_request/10/7';
    const requestDetail = (await run(mrWork, { token })).json();
    const updatedMerge = await run(mrWork, { method: 'PUT', token, origin: config.appUrl, payload: {
      title: 'Review the pagination API', description: 'Document API pagination.', expectedUpdatedAt: requestDetail.updatedAt,
    } });
    assert.equal(updatedMerge.statusCode, 200, updatedMerge.body);
    assert.equal(updatedMerge.json().title, 'Review the pagination API');
    const editMerge = (payload: object) => run(mrWork, { method: 'PUT', token, origin: config.appUrl, payload });
    const draftMerge = await editMerge({ draft: true, expectedUpdatedAt: updatedMerge.json().updatedAt });
    assert.equal(draftMerge.statusCode, 200, draftMerge.body);
    assert.equal(draftMerge.json().branches.draft, true);
    assert.equal(draftMerge.json().title, 'Draft: Review the pagination API');
    assert.equal((await editMerge({ labels: ['Unknown'], expectedUpdatedAt: draftMerge.json().updatedAt })).statusCode, 422);
    const readyMerge = await editMerge({ draft: false, labels: ['Review'], assigneeIds: [], reviewerIds: [profiles.guest.id],
      milestoneId: null, expectedUpdatedAt: draftMerge.json().updatedAt });
    assert.equal(readyMerge.statusCode, 200, readyMerge.body);
    assert.equal(readyMerge.json().branches.draft, false);
    assert.equal(readyMerge.json().title, updatedMerge.json().title);
    assert.equal(readyMerge.json().description, updatedMerge.json().description);
    assert.deepEqual(readyMerge.json().labels, ['Review']);
    assert.deepEqual(readyMerge.json().assignees, []);
    assert.equal(readyMerge.json().reviewers[0].id, profiles.guest.id);
    assert.equal(readyMerge.json().milestone, null);
    const assignMilestone = await editMerge({ milestoneId: milestones[0].id, expectedUpdatedAt: readyMerge.json().updatedAt });
    assert.equal(assignMilestone.statusCode, 200, assignMilestone.body);
    assert.equal(assignMilestone.json().milestone.id, milestones[0].id);
    const checklist = [{ username: 'alex', completed: false }, { username: 'sam', completed: false }];
    const requested = await editMerge({ reviewChecklist: checklist, expectedUpdatedAt: assignMilestone.json().updatedAt });
    assert.equal(requested.statusCode, 200, requested.body);
    assert.equal(requested.json().description, 'Document API pagination.\n\n# NeedsReview\n\n- [ ] @alex\n- [ ] @sam');
    assert.deepEqual(requested.json().reviewChecklist, checklist);
    assert.equal(requested.json().reviewers[0].id, profiles.guest.id);
    assert.deepEqual((await run('/api/personal', { token })).json().reviews[0].roles, ['Authored', 'Review requested']);
    assert.deepEqual((await run('/api/personal/merges', { token: guest })).json().items[0].roles, ['Review requested']);
    const reviewMerges = (session = token) => run('/api/personal/merges?role=Review+requested', { token: session });
    const reviewPage = await reviewMerges();
    assert.equal(reviewPage.statusCode, 200, reviewPage.body);
    assert.deepEqual(reviewPage.json().items[0].roles, ['Authored', 'Review requested']);
    assert.equal((await run('/api/personal/merges?role=Review+requested&q=%217', { token })).json().total, 1);
    assert.equal((await run('/api/personal/merges?role=Assigned&q=%217', { token })).json().total, 0);
    const completed = await editMerge({ reviewChecklist: [{ username: 'alex', completed: true }, { username: '123456', completed: false }],
      expectedUpdatedAt: requested.json().updatedAt });
    assert.equal(completed.statusCode, 200, completed.body);
    assert.equal(completed.json().description, 'Document API pagination.\n\n# NeedsReview\n\n- [ ] @123456\n- [x] @alex\n');
    assert.equal((await run('/api/personal', { token })).json().counts.reviews, 0);
    assert.equal((await run('/api/personal', { token: guest })).json().counts.reviews, 1);
    assert.deepEqual((await reviewMerges()).json(), { items: [], total: 0, hasMore: false });
    assert.deepEqual((await reviewMerges(guest)).json().items[0].roles, ['Review requested']);
    const closedReview = '/api/personal/merges?state=closed&role=Review+requested&q=%217';
    assert.equal((await run(closedReview, { token })).json().total, 0);
    const closed = await editMerge({ state: 'closed', expectedUpdatedAt: completed.json().updatedAt });
    assert.equal(closed.statusCode, 200, closed.body);
    assert.deepEqual((await run(closedReview, { token })).json().items[0].roles, ['Authored', 'Review requested']);
    assert.equal((await run('/api/personal/merges?state=merged', { token })).json().total, 0);
    assert.equal((await run('/api/personal/merges', { token })).json().total, 0);
    const reopened = await editMerge({ state: 'opened', expectedUpdatedAt: closed.json().updatedAt });
    assert.equal(reopened.statusCode, 200, reopened.body);
    assert.equal((await run(closedReview, { token })).json().total, 0);
    assert.equal((await run('/api/personal/merges', { token })).json().total, 1);
    for (const [path, thread] of [[issueWork, 'fixture-issue-thread'], [mrWork, 'fixture-merge-thread']]) {
      const conversation = path + '/discussions';
      const comment = (payload: object, session = token) => run(conversation, { method: 'POST', token: session, origin: config.appUrl, payload });
      assert.equal((await run(conversation, { token: outsider })).statusCode, 404);
      assert.equal((await comment({ body: '   ' })).statusCode, 400);
      assert.equal((await comment({ body: 'Propose a graphite checklist.', thread }, guest)).statusCode, 204);
      assert.equal((await comment({ body: 'Second thread.' })).statusCode, 204);
      const discussion = (await run(conversation, { token })).json();
      assert.equal(discussion[0].notes.length, 2);
      assert.equal(discussion[0].notes[1].author.username, 'sam');
      assert.equal(discussion[0].notes[1].author.avatarUrl, guestAvatar);
      assert.equal(discussion[1].notes[0].body, 'Second thread.');
      const edit = (session: string) => run(`${conversation}/${thread}/notes/${discussion[0].notes[1].id}`, {
        method: 'PUT', token: session, origin: config.appUrl, payload: { body: 'Propose a **graphite checklist**.' },
      });
      assert.equal((await edit(token)).statusCode, 403);
      assert.equal((await edit(guest)).statusCode, 204);
      const edited = (await run(conversation, { token })).json()[0].notes[1];
      assert.equal(edited.body, 'Propose a **graphite checklist**.');
    }
    assert.equal((await run('/api/search/refresh', { method: 'POST', token, origin: config.appUrl, payload: {} })).statusCode, 202);
    const replies = await searchReady(token, 'graphte checklist', 'comment');
    assert.equal(replies.items.length, 2);
    assert.ok(replies.items.every(hit => hit.noteId && hit.url.includes('#note_')));

    const milestonePath = '/api/milestones/group/' + group + '/30';
    const milestone = (await run(milestonePath, { token })).json();
    assert.equal(milestone.description, 'Group delivery plan.');
    assert.equal((await run(scope + '/milestones', { token })).json().length, 2);
    const assignedWork = (await run(milestonePath + '/items', { token })).json();
    assert.ok(assignedWork.issues.some((item: { projectId: number }) => item.projectId === 11));
    assert.equal(assignedWork.merges[0].projectId, 10);
    const milestoneEdit = { method: 'PUT' as const, origin: config.appUrl, payload: {
      title: 'Release review', description: 'Prepare the release notes.', startDate: yesterday, dueDate: yesterday,
      state: 'closed', expectedUpdatedAt: milestone.updatedAt,
    } };
    assert.equal((await run(milestonePath, { ...milestoneEdit, token: guest })).statusCode, 403);
    const updatedMilestone = await run(milestonePath, { ...milestoneEdit, token });
    assert.equal(updatedMilestone.statusCode, 200, updatedMilestone.body);
    assert.equal(updatedMilestone.json().milestone.state, 'closed');
    const projectMilestonePath = '/api/milestones/project/10/31';
    assert.equal((await run(projectMilestonePath, { token })).json().milestone.scope.namespace, 'project');
    assert.equal((await run(projectMilestonePath + '/items', { token })).json().issues[0].iid, 1);

    const epicWorkPath = '/api/work/issue/10/' + epic.iid;
    const epicWork = (await run(epicWorkPath, { token })).json();
    assert.equal(epicWork.description, epicInput.description);
    const editedEpicWork = await run(epicWorkPath, { method: 'PUT', token, origin: config.appUrl, payload: {
      title: epic.title, description: 'Update without losing the epic metadata.', expectedUpdatedAt: epicWork.updatedAt, startDate: null,
    } });
    assert.equal(editedEpicWork.statusCode, 200, editedEpicWork.body);
    assert.equal(editedEpicWork.json().epic.startDate, null);
    assert.equal(source.issues.find(issue => issue.iid === epic.iid && issue.project_id === 10)?.description,
      epicDescription('Update without losing the epic metadata.', null));

    const deps = scope + '/dependencies';
    const edge = { source: { projectId: 10, iid: 1 }, target: { projectId: 11, iid: 1 } };
    const reversal = { source: edge.target, target: edge.source };
    const put = (payload: typeof edge) => run(deps, { method: 'PUT', token, origin: config.appUrl, payload });
    const concurrent = await Promise.all([put(edge), put(reversal)]);
    assert.deepEqual(concurrent.map(response => response.statusCode).sort(), [204, 409]);
    if (concurrent[0].statusCode === 409) {
      await run(deps, { method: 'DELETE', token, origin: config.appUrl, payload: reversal });
      assert.equal((await put(edge)).statusCode, 204);
    }
    const links = scope + '/issues/10/1/dependencies';
    assert.equal((await run(links, { token })).json()[0].kind, 'blocks');
    source.hide();
    management.invalidateGroup(group);
    assert.equal((await searchReady(token, 'zircon')).items.length, 0);
    assert.equal((await run(links, { token })).json().length, 0);
    assert.equal((await run(scope + '/issues?state=opened', { token })).json().items.some((item: { projectId: number }) => item.projectId === 11), false);
    assert.equal((await run(scope + '/token', { method: 'DELETE', token, origin: config.appUrl })).statusCode, 204);
    const personalIndex = await ready(token);
    assert.equal(personalIndex.sync.indexed, false);
    assert.equal(personalIndex.counts.open, 2);

    const pair = (await run('/api/desktop/start', { method: 'POST' })).json();
    const poll = { method: 'POST' as const, payload: { id: pair.id, secret: pair.secret } };
    assert.equal((await run('/api/desktop/poll', poll)).statusCode, 202);
    const confirmation = `/api/desktop/authorize/${pair.id}`;
    const pairingPage = await run(confirmation, { token });
    assert.equal(pairingPage.statusCode, 200);
    assert.equal(pairingPage.headers['referrer-policy'], 'same-origin');
    const confirmPair = { token, method: 'POST' as const, payload: { code: pair.code } };
    assert.equal((await run(confirmation, { ...confirmPair, origin: 'null' })).statusCode, 403);
    const accepted = await run(confirmation, { ...confirmPair, origin: config.appUrl });
    assert.equal(accepted.statusCode, 200, accepted.body);
    const claimed = (await run('/api/desktop/poll', poll)).json();
    assert.equal((await run('/api/viewer', { token: claimed.session })).json().user.id, 1);
    assert.equal((await run('/api/desktop/poll', poll)).statusCode, 404);

    await store.saveGrant(profiles.owner, { access: 'old-fixture-token', refresh: 'refresh:owner', expiresAt: Date.now() - 10_000 });
    const renewed = await Promise.all(Array.from({ length: 4 }, () => run('/api/viewer', { token })));
    assert.ok(renewed.every(response => response.json().user?.id === 1));
    assert.equal(source.refreshes(), 1);
  } finally {
    await management.stop();
    await store.pool.query(`DROP SCHEMA ${name} CASCADE`);
    await app.close();
  }
});
