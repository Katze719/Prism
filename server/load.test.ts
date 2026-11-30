import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { createApp } from './index.ts';
import { configuration } from './config.ts';
import { workspaceIndexVersion } from './store.ts';

const db = process.env.PRISM_TEST_DATABASE_URL;
test('indexed management overview and first issue page with 200 viewers', { skip: !db || process.env.PRISM_TEST_LOAD !== '1', timeout: 90_000 }, async () => {
  const groupId = 1996;
  const projectCount = 1000;
  const issueCount = 100_000;
  const userCount = 200;
  const projects = Array.from({ length: projectCount }, (_, index) => ({ id: index + 1, name: `project-${index + 1}`,
    path_with_namespace: `engineering/project-${index + 1}`, issues_enabled: true }));
  const bytes = Array.from({ length: 10 }, (_, index) => JSON.stringify(projects.slice(index * 100, index * 100 + 100)));
  const group = JSON.stringify({ id: groupId, name: 'Engineering', full_path: 'engineering' });
  const headers = { 'Content-Type': 'application/json' };
  let upstreamUrl = '';
  const upstream = createServer((request, response) => {
    const url = new URL(request.url!, upstreamUrl);
    if (url.pathname.endsWith('/projects')) {
      const cursor = Number(url.searchParams.get('page') ?? 1);
      const next = cursor < 10 ? `<${upstreamUrl}${url.pathname}?page=${cursor + 1}>; rel="next"` : undefined;
      response.writeHead(200, { ...headers, ...(next ? { Link: next } : {}), 'X-Next-Page': cursor < 10 ? String(cursor + 1) : '' });
      response.end(bytes[cursor - 1]);
      return;
    }
    if (url.pathname.includes('/members/all/')) {
      response.writeHead(200, headers).end('{"access_level":20}'); return;
    }
    if (url.pathname === `/api/v4/groups/${groupId}/issues`) {
      const now = new Date().toISOString();
      const items = projects.slice(0, 25).map(project => ({
        id: project.id, iid: 1, project_id: project.id, title: `Fixture issue ${project.id}`,
        web_url: `${upstreamUrl}/${project.path_with_namespace}/-/issues/1`, state: 'opened',
        assignees: [], labels: [], milestone: null, created_at: now, updated_at: now, closed_at: null, confidential: false,
      }));
      response.writeHead(200, { ...headers, 'X-Total': String(issueCount), 'X-Next-Page': '2' }).end(JSON.stringify(items));
      return;
    }
    if (url.pathname === `/api/v4/groups/${groupId}`) {
      response.writeHead(200, headers).end(group); return;
    }
    response.writeHead(404, headers).end('{}');
  });
  await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve));
  upstreamUrl = `http://127.0.0.1:${(upstream.address() as { port: number }).port}`;
  const config = configuration({
    GITLAB_URL: upstreamUrl, GITLAB_CLIENT_ID: 'load-test', GITLAB_CLIENT_SECRET: 'load-test-only',
    DATABASE_URL: db, PRISM_ENCRYPTION_KEY: randomBytes(32).toString('base64'), PRISM_GROUPS: JSON.stringify([{ id: groupId }]),
  });
  const { app, store, management } = createApp(config);
  const schema = 'prism_load_' + randomBytes(6).toString('hex');
  const setup = await store.pool.connect();
  await setup.query(`CREATE SCHEMA ${schema}`);
  await setup.query(`SET search_path TO ${schema}`);
  store.pool.on('connect', client => void client.query(`SET search_path TO ${schema}`));
  setup.release();
  const path = '/api/groups/' + groupId;
  try {
    await store.migrate();
    const user = (i: number) => ({ id: i + 1, name: `User ${i + 1}`, username: `user-${i + 1}` });
    const tokens = await Promise.all(Array.from({ length: userCount }, async (_, index) => {
      await store.saveGrant(user(index), { access: 'load-token-' + index, refresh: 'load-refresh-' + index, expiresAt: Date.now() + 3_600_000 });
      return store.newSession(index + 1);
    }));
    await store.putToken('group', groupId, 'fixture-group-token');
    await store.pool.query(`INSERT INTO prism_issues
      (group_id,viewer_id,project_id,iid,issue_id,title,opened,labels,assignees,milestone_id,due_date,created_at,updated_at,issue)
      SELECT $1,0,project,iid,idx,concat('Fixture issue ',idx),true,ARRAY['epic: Platform '|| (project%10)],
        ARRAY[assignee],NULL,CURRENT_DATE+4,now()-make_interval(days=>idx%45),now()-make_interval(secs=>idx),
        jsonb_build_object('id',idx,'iid',iid,'projectId',project,'project','project-'||project,'title','Fixture issue '||idx,'state','opened',
          'createdAt',now()-make_interval(days=>idx%45),'updatedAt',now()-make_interval(secs=>idx),'closedAt',null,'url','',
          'labels',jsonb_build_array('epic: Platform '|| (project%10)),'dueDate',CURRENT_DATE+4,'milestone',null,
          'assignees',jsonb_build_array(jsonb_build_object('id',assignee,'name','User '||assignee,'username','user-'||assignee)),
          'confidential',false)
      FROM (SELECT idx,(idx-1)%$2+1 AS project,(idx-1)/$2+1 AS iid,(idx-1)%$3+1 AS assignee FROM generate_series(1,$4) AS idx) AS fixture`,
      [groupId, projectCount, userCount, issueCount]);
    await store.pool.query(`INSERT INTO prism_issue_sync (group_id,viewer_id,project_ids,updated_at,reconciled_at,last_error,data_version)
      VALUES ($1,0,ARRAY(SELECT generate_series(1,$2)),now(),now(),false,$3)`, [groupId, projectCount, workspaceIndexVersion]);
    await store.pool.query('ANALYZE prism_issues');

    const readers = tokens.map(token => ({ authorization: 'Bearer ' + token }));
    const warm = await Promise.all(readers.map(value => app.inject({ url: path + '/issues?state=opened', headers: value })));
    assert.ok(warm.every(response => response.statusCode === 200));

    const samples = await Promise.all(readers.map(async headers => {
      const began = performance.now();
      const [overview, list] = await Promise.all([
        app.inject({ url: path + '/overview', headers }),
        app.inject({ url: path + '/issues?state=opened', headers }),
      ]);
      assert.equal(overview.statusCode, 200, overview.body);
      assert.equal(overview.json().counts.open, issueCount);
      assert.equal(overview.json().sync.state, 'ready');
      assert.equal(list.statusCode, 200, list.body);
      assert.equal(list.json().items.length, 25);
      assert.equal(list.json().hasMore, true);
      return performance.now() - began;
    }));
    samples.sort((a, b) => a - b);
    const p95 = samples[Math.ceil(.95 * samples.length) - 1];
    console.log(`Indexed load fixture: ${projectCount} projects, ${issueCount} open issues, ${userCount} viewers. p95 ${Math.round(p95)} ms with recently checked GitLab permissions.`);
    assert.ok(p95 < 2_000, 'Management overview and issue list p95 exceeded 2 seconds');

    // Check the live first page on a cold OAuth-only view before the background cache is populated.
    await management.stop();
    await store.removeToken('group', groupId);
    management.invalidateGroup(groupId);
    const fallback = await Promise.all(readers.map(async headers => {
      const began = performance.now();
      const response = await app.inject({ url: path + '/issues?state=opened', headers });
      assert.equal(response.statusCode, 200, response.body);
      assert.equal(response.json().sync.indexed, false);
      assert.equal(response.json().items.length, 25);
      assert.equal(response.json().hasMore, true);
      return performance.now() - began;
    }));
    fallback.sort((a, b) => a - b);
    console.log(`OAuth-only cold fixture: first live page p95 ${Math.round(fallback[Math.ceil(.95 * fallback.length) - 1])} ms, before the per-user index is populated.`);
  } finally {
    await management.stop();
    await store.pool.query(`DROP SCHEMA ${schema} CASCADE`);
    await app.close();
    await new Promise<void>((resolve, reject) => upstream.close(error => error ? reject(error) : resolve()));
  }
});
