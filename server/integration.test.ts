import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { test } from 'node:test';
import { createApp } from './index.ts';
import { configuration } from './config.ts';

const group = 1906;
const profiles = {
  owner: { id: 1, name: 'Alex Morgan', username: 'alex' },
  guest: { id: 2, name: 'Sam Rivera', username: 'sam' },
  stranger: { id: 3, name: 'Riley Fox', username: 'riley' },
  sync: { id: 4, name: 'Group bot', username: 'sync' },
};
type Profile = keyof typeof profiles;
const projects = [
  { id: 10, name: 'api', path_with_namespace: 'engineering/api', issues_enabled: true },
  { id: 11, name: 'web', path_with_namespace: 'engineering/nested/web', issues_enabled: true },
];
const date = new Date().toISOString();
const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
const milestones = [
  { id: 30, title: 'Sprint 24', start_date: yesterday, due_date: yesterday, state: 'active' },
  { id: 31, title: 'Sprint 24', start_date: yesterday, due_date: yesterday, state: 'active' },
];
type FixtureIssue = {
  id: number; iid: number; project_id: number; title: string; web_url: string; state: string; labels: string[];
  description: string; assignees: { id: number; name: string; username: string }[]; milestone: typeof milestones[number] | null;
  due_date: string | null; created_at: string; updated_at: string; closed_at: string | null; confidential: boolean;
};

function issue(project_id: number, iid: number, title: string, confidential = false, closed = false): FixtureIssue {
  return { id: project_id * 100 + iid, iid, project_id, title, web_url: '', state: closed ? 'closed' : 'opened',
    labels: ['epic: Platform'], description: 'A detailed fixture.', assignees: iid === 1 ? [profiles.owner] : [],
    milestone: milestones[0], due_date: yesterday, created_at: date, updated_at: date, closed_at: closed ? date : null, confidential };
}

async function upstream() {
  const issues = [issue(10, 1, 'Plan the API'), issue(10, 2, 'Confidential work', true), issue(11, 1, 'Nested project'), issue(10, 3, 'Shipped feature', false, true)];
  const member = new Set<Profile>(['owner', 'guest', 'sync']);
  let hideProject = false;
  let gitlabUrl = '';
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
      if (path === '/api/v4/personal_access_tokens/self') return reply(response, { id: 88, user_id: user.id, scopes: ['read_api'], active: true, revoked: false });
      if (path === '/api/v4/glql') {
        if (header !== 'personal-fixture-token') return reply(response, {}, 403);
        const query = JSON.parse(await body(request)).glql_yaml;
        const rows = query.includes('type = MergeRequest') ? [] : issues.filter(item => visible(item) && item.state === 'opened');
        return reply(response, { data: { nodes: rows.map(item => ({ id: `gid://gitlab/WorkItem/${item.id}`, iid: String(item.iid), title: item.title, webUrl: item.web_url.replace('/-/issues/', '/-/work_items/') })), pageInfo: { hasNextPage: false } } });
      }
      if (path === '/api/graphql') {
        const { variables } = JSON.parse(await body(request));
        const project = projects.find(item => item.path_with_namespace === variables.path);
        const item = issues.find(item => item.project_id === project?.id && item.iid === Number(variables.iid));
        const writable = profile === 'owner';
        return reply(response, { data: { project: { issue: item && visible(item) ? { userPermissions: { readIssue: true, updateIssue: writable, adminIssue: writable } } : null } } });
      }
      if (path === '/api/v4/todos') {
        const item = issues[0];
        const state = url.searchParams.get('state');
        return reply(response, [{ id: state === 'pending' ? 4 : 5, state, target: { title: item.title }, target_url: item.web_url + '#note_41',
          project: { name: 'api' }, author: profiles.guest, action_name: 'mentioned', created_at: date }]);
      }
      if (path === '/api/v4/merge_requests') {
        const item = { id: 61, iid: 7, web_url: gitlabUrl + '/engineering/api/-/merge_requests/7', title: 'Review the API', updated_at: date };
        return reply(response, url.searchParams.get('scope') === 'assigned_to_me' ? [] : [item]);
      }
      if (path === '/api/v4/issues') {
        return reply(response, issues.filter(item => visible(item) && item.state === 'opened' && item.assignees.some(person => person.id === user.id) &&
          (!url.searchParams.has('search') || item.title.toLowerCase().includes(url.searchParams.get('search')!.toLowerCase()))));
      }
      if (path === '/api/v4/projects') return reply(response, profile === 'owner' || profile === 'sync' ? projects.filter(project => !hideProject || project.id !== 11) : []);
      const groupMatch = path.match(/^\/api\/v4\/groups\/1906(?:\/(.*))?$/);
      if (groupMatch) {
        if (!member.has(profile)) return reply(response, {}, 404);
        const route = groupMatch[1];
        if (!route) return reply(response, { id: group, name: 'Engineering', full_path: 'engineering' });
        if (route.startsWith('members/all/')) return reply(response, { access_level: profile === 'owner' ? 50 : profile === 'sync' ? 15 : 10 });
        if (route === 'access_tokens/77') return reply(response, { id: 77, user_id: 4, scopes: ['read_api'], active: true, revoked: false, access_level: 15 });
        if (route === 'projects') return reply(response, projects.filter(project => !hideProject || project.id !== 11 || profile === 'sync'));
        if (route === 'issues') return reply(response, issues.filter(item => visible(item) && (!url.searchParams.has('state') || item.state === url.searchParams.get('state'))));
        if (route === 'merge_requests') return reply(response, []);
      }
      const projectMatch = path.match(/^\/api\/v4\/projects\/(10|11)\/(.+)$/);
      if (projectMatch && member.has(profile)) {
        const project = Number(projectMatch[1]);
        const route = projectMatch[2];
        if (route === 'users') return reply(response, [profiles.owner, profiles.guest]);
        if (route === 'milestones') return reply(response, milestones);
        if (route === 'issues') return reply(response, issues.filter(item => item.project_id === project && visible(item) &&
          (!url.searchParams.has('state') || item.state === url.searchParams.get('state'))));
        const match = route.match(/^issues\/(\d+)(\/links)?$/);
        if (match) {
          const item = issues.find(item => item.project_id === project && item.iid === Number(match[1]));
          if (!item || !visible(item)) return reply(response, {}, 404);
          if (match[2]) return reply(response, []);
          if (request.method === 'PUT') {
            if (profile !== 'owner') return reply(response, {}, 403);
            const patch = JSON.parse(await body(request));
            if (patch.assignee_ids) item.assignees = Object.values(profiles).filter(person => patch.assignee_ids.includes(person.id));
            if ('milestone_id' in patch) item.milestone = milestones.find(milestone => milestone.id === patch.milestone_id) ?? null;
            item.updated_at = new Date(Math.max(Date.now(), Date.parse(item.updated_at) + 1)).toISOString();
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
    hide: () => { hideProject = true; }, issues, refreshes: () => refreshes };
}

const db = process.env.PRISM_TEST_DATABASE_URL;
test('Prism with PostgreSQL and a GitLab REST, GraphQL and GLQL fixture', { skip: !db, timeout: 30_000 }, async t => {
  const source = await upstream();
  t.after(() => source.stop());
  const config = configuration({
    PRISM_APP_URL: 'http://localhost:5173', GITLAB_URL: source.gitlabUrl, PRISM_ENCRYPTION_KEY: randomBytes(32).toString('base64'),
    GITLAB_CLIENT_ID: 'prism-test', GITLAB_CLIENT_SECRET: 'prism-test-secret', DATABASE_URL: db,
    PRISM_GROUPS: JSON.stringify([{ id: group }]), PRISM_GLQL_READS: 'true',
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

  try {
    await store.migrate();
    assert.equal((await run('/api/viewer')).json().user, null);
    assert.equal((await run('/api/personal')).statusCode, 401);
    const token = await login('owner');
    const guest = await login('guest');
    const outsider = await login('stranger');
    assert.equal((await run('/api/viewer', { token })).json().user.username, 'alex');
    assert.equal((await run(scope + '/overview', { token: outsider })).statusCode, 404);
    const personal = await run('/api/personal', { token });
    assert.equal(personal.statusCode, 200, personal.body);
    assert.equal(personal.json().counts.issues, 2);
    assert.deepEqual(personal.json().reviews[0].roles, ['Authored', 'Review requested']);
    assert.match((await run('/api/personal/mentions?state=done', { token })).json().items[0].url, /#note_41$/);
    assert.equal((await run('/api/personal/inbox', { token })).json().items.length, 1);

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
    assert.equal(managementData.epics[0].total, 4);
    assert.equal(managementData.epics[0].closed, 1);
    assert.equal(managementData.medianDays, 0);
    assert.equal((await ready(guest)).counts.open, 2);
    assert.equal((await run(scope + '/issues?state=opened', { token: guest })).json().items.some((item: { confidential: boolean }) => item.confidential), false);

    const planning = scope + '/issues/10/1/plan';
    const plan = { method: 'PATCH' as const, origin: config.appUrl, payload: { assigneeId: 2, milestoneId: 31, expectedUpdatedAt: date } };
    assert.equal((await run(planning, { ...plan, token: guest })).statusCode, 403);
    const saved = await run(planning, { ...plan, token });
    assert.equal(saved.statusCode, 200, saved.body);
    assert.equal(saved.json().milestone.id, 31);
    assert.equal(saved.json().assignees[0].id, 2);
    assert.equal((await run(planning, { ...plan, token })).statusCode, 409);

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
