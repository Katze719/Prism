import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import { open, readFile, rename, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { epicDescription } from '../src/epics.ts';

const root = fileURLToPath(new URL('../', import.meta.url));
const envFile = '.env.gitlab-test.local';
const lockFile = root + '.env.gitlab-test-setup.lock.local';
const project = 'prism-gitlab-test';
const groupPath = 'prism-demo-workspace';
const gitlabOnly = process.argv.includes('--gitlab-only');
const demo = { username: 'prism-demo', name: 'Alex Demo', email: 'alex@prism.example.test' };
const teammate = { username: 'prism-teammate', name: 'Sam Demo', email: 'sam@prism.example.test' };
const random = (bytes = 24) => randomBytes(bytes).toString('hex');
const timestamp = day => new Date(Date.now() + day * 86_400_000).toISOString().slice(0, 10);
const marker = id => `<!-- prism-fixture:${id} -->`;

async function readState() {
  try { return parseEnv(await readFile(root + envFile, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
}

async function saveState(state) {
  const temporary = `${root}.env.gitlab-test.${random(6)}.local`;
  const values = Object.entries(state).map(([name, value]) => {
    const escaped = name === 'PRISM_TEST_GROUPS' ? value.replaceAll("'", '\\u0027') : value.replaceAll("'", "\\'");
    return `${name}='${escaped}'`;
  });
  await writeFile(temporary, ['# Local GitLab test credentials', ...values, ''].join('\n'), { mode: 0o600, flag: 'wx' });
  try { await rename(temporary, root + envFile); }
  finally { rmSync(temporary, { force: true }); }
}

function port(state, name, fallback) {
  const value = process.env[name] ?? state[name];
  if (!value) return fallback;
  const parsed = Number(value);
  if (!/^\d+$/.test(value) || !Number.isInteger(parsed) || parsed < 1 || parsed > 65535) throw new Error(`${name} must be a valid TCP port.`);
  return parsed;
}

function compose(args, input) {
  const command = ['compose', '-p', project, '-f', 'compose.gitlab-test.yaml', '--env-file', envFile, ...args];
  const env = { ...process.env };
  // The generated test file owns the application credentials for this project.
  for (const name of ['CLIENT_ID', 'CLIENT_SECRET', 'ENCRYPTION_KEY', 'DB_PASSWORD', 'GROUPS']) delete env['PRISM_TEST_' + name];
  const child = spawnSync('docker', command, {
    cwd: root, env, encoding: 'utf8', input, stdio: input === undefined ? 'inherit' : ['pipe', 'pipe', 'pipe'],
  });
  if (child.error) throw child.error;
  if (child.status !== 0) throw new Error(input === undefined
    ? `Docker Compose ${args[0]} failed.`
    : 'The GitLab setup runner failed. Check that the GitLab container is ready.');
  return child.stdout;
}

function gitlab(base, token) {
  const request = async (method, path, body, missing = false) => {
    const response = await fetch(base + '/api/v4/' + path, {
      method, redirect: 'error', signal: AbortSignal.timeout(20_000),
      headers: {
        'PRIVATE-TOKEN': token,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (missing && response.status === 404) return { data: null, next: null };
    if (!response.ok) {
      const error = new Error(`GitLab ${method} ${path.split('?')[0]} returned HTTP ${response.status}.`);
      error.status = response.status;
      throw error;
    }
    return { data: response.status === 204 ? null : await response.json(), next: response.headers.get('x-next-page') };
  };
  return {
    get: async (path, missing = false) => (await request('GET', path, undefined, missing)).data,
    post: async (path, body) => (await request('POST', path, body)).data,
    put: async (path, body) => (await request('PUT', path, body)).data,
    revoke: () => request('DELETE', 'personal_access_tokens/self'),
    async list(path, filters = {}) {
      const values = [];
      const query = new URLSearchParams({ ...filters, per_page: '100' });
      for (let page = 1; page; ) {
        query.set('page', String(page));
        const { data, next } = await request('GET', `${path}?${query}`);
        values.push(...data);
        page = next === null ? (data.length === 100 ? page + 1 : 0) : Number(next);
      }
      return values;
    },
  };
}

async function ensureUser(admin, profile, password) {
  const [existing] = await admin.list('users', { username: profile.username });
  if (existing && existing.email !== profile.email) throw new Error(`GitLab username ${profile.username} already belongs to a different account.`);
  return existing ?? admin.post('users', { ...profile, password, skip_confirmation: true });
}

async function ensureGroup(admin) {
  const description = marker('group') + '\nPrism local test fixtures.';
  const existing = await admin.get('groups/' + groupPath, true);
  if (existing && !existing.description?.includes(marker('group'))) throw new Error(`GitLab group ${groupPath} already exists with a different purpose.`);
  return existing ?? admin.post('groups', { name: 'Prism Demo Workspace', path: groupPath, visibility: 'private', description });
}

async function ensureMembership(admin, group, user, accessLevel) {
  const endpoint = `groups/${group.id}/members`;
  if (!await admin.get(`${endpoint}/${user.id}`, true)) {
    await admin.post(endpoint, { user_id: user.id, access_level: accessLevel });
  }
}

async function ensureProject(admin, group, path, name) {
  const endpoint = 'projects/' + encodeURIComponent(`${group.full_path}/${path}`);
  const existing = await admin.get(endpoint, true);
  if (existing && !existing.description?.includes(marker(path))) throw new Error(`GitLab project ${path} already exists with a different purpose.`);
  return existing ?? admin.post('projects', {
    name, path, namespace_id: group.id, description: marker(path), initialize_with_readme: true,
  });
}

async function ensurePlanning(admin, group) {
  const labelsPath = `groups/${group.id}/labels`;
  const labels = await admin.list(labelsPath);
  for (const [name, color] of [['In progress', '#145B95'], ['Bug', '#C21E36'], ['Documentation', '#0B6B52']]) {
    if (!labels.some(label => label.name === name)) await admin.post(labelsPath, { name, color });
  }

  const milestonesPath = `groups/${group.id}/milestones`;
  const milestones = await admin.list(milestonesPath);
  const sprint = async (title, start, end) => milestones.find(milestone => milestone.title === title) ??
    admin.post(milestonesPath, { title, start_date: timestamp(start), due_date: timestamp(end) });
  return [await sprint('Demo Sprint 01', -6, 7), await sprint('Demo Sprint 02', 8, 21)];
}

async function ensureIssues(admin, platform, web, alex, sam, milestones, completing) {
  const [current, upcoming] = milestones;
  const fixtures = [
    [platform, 'rate-limit', 'Implement API rate limiting', alex.id, current, 2, 'In progress'],
    [platform, 'audit-log', 'Document audit log events', sam.id, current, 5, 'Documentation'],
    [platform, 'request-tracing', 'Add request tracing to background jobs', null, upcoming, null, ''],
    [platform, 'health-check', 'Publish the API health endpoint', alex.id, current, null, '', true],
    [web, 'login-timeout', 'Fix the settings session timeout', alex.id, current, -2, 'Bug'],
    [web, 'keyboard', 'Improve keyboard navigation in the sidebar', alex.id, upcoming, 12, ''],
    [web, 'empty-state', 'Design the empty activity view', sam.id, null, null, ''],
    [web, 'onboarding', 'Update the onboarding checklist', sam.id, current, null, 'Documentation', true],
  ];
  const existing = new Map();
  for (const project of [platform, web]) {
    existing.set(project.id, await admin.list(`projects/${project.id}/issues`, { scope: 'all' }));
  }

  const seeded = {};
  for (const [project, key, title, owner, milestone, due, labels, closed] of fixtures) {
    const path = `projects/${project.id}/issues`;
    const found = existing.get(project.id).find(issue => issue.description?.includes(marker(key)));
    const issue = found ?? await admin.post(path, {
      title, description: marker(key) + '\nSeeded for the Prism local test workspace.', labels,
      ...(owner ? { assignee_ids: [owner] } : {}),
      ...(milestone ? { milestone_id: milestone.id } : {}),
      ...(due !== null ? { due_date: timestamp(due) } : {}),
    });
    const legacy = found?.labels.filter(label => ['epic: Platform refresh', 'epic: Developer experience'].includes(label));
    if (legacy?.length) await admin.put(`${path}/${issue.iid}`, { remove_labels: legacy.join(',') });
    if (closed && issue.state !== 'closed' && (!found || completing)) await admin.put(`${path}/${issue.iid}`, { state_event: 'close' });
    seeded[key] = issue;
  }
  return seeded;
}

async function ensureLink(admin, source, target) {
  const path = `projects/${source.project_id}/issues/${source.iid}/links`;
  const links = await admin.list(path);
  if (!links.some(issue => issue.id === target.id)) {
    await admin.post(path, { target_project_id: target.project_id, target_issue_iid: target.iid, link_type: 'relates_to' });
  }
}

async function ensureEpics(admin, platform, web, issues) {
  const fixtures = [
    [platform, 'platform-epic', 'Platform refresh', -6, 7, ['rate-limit', 'audit-log', 'request-tracing', 'health-check']],
    [web, 'experience-epic', 'Developer experience', 8, 21, ['login-timeout', 'keyboard', 'empty-state', 'onboarding']],
  ];
  for (const [project, key, title, start, due, members] of fixtures) {
    const path = `projects/${project.id}/issues`;
    const existing = await admin.list(path, { scope: 'all' });
    const epic = existing.find(issue => issue.description?.includes(marker(key))) ?? await admin.post(path, {
      title, description: epicDescription(`Seeded for the Prism roadmap.\n\n${marker(key)}`, timestamp(start)), due_date: timestamp(due),
    });
    for (const member of members) await ensureLink(admin, epic, issues[member]);
  }
}

async function ensureActivity(admin, base, sam, alex, platform, issue) {
  const notePath = `projects/${issue.project_id}/issues/${issue.iid}/notes`;
  const reviewBranch = 'prism-fixture/review-checklist';
  const projectPath = `projects/${platform.id}`;
  const [notes, requests] = await Promise.all([
    admin.list(notePath), admin.list(projectPath + '/merge_requests', { scope: 'all', source_branch: reviewBranch }),
  ]);
  let request = requests[0];
  const reviewNotes = item => `${projectPath}/merge_requests/${item.iid}/notes`;
  const mentionExists = notes.some(note => note.body.includes(marker('mention')));
  const reviewCommentExists = request && (await admin.list(reviewNotes(request))).some(note => note.body.includes(marker('review-comment')));
  if (mentionExists && reviewCommentExists) return;

  const credential = await admin.post(`users/${sam.id}/personal_access_tokens`, {
    name: 'Prism fixture activity setup', scopes: ['api'], expires_at: timestamp(1),
  });
  const author = gitlab(base, credential.token);
  try {
    if (!mentionExists) {
      await author.post(notePath, {
        body: `@${alex.username} could you review the sample audit log events?\n\n${marker('mention')}`,
      });
    }
    if (!request) {
      if (!await author.get(projectPath + '/repository/branches/' + encodeURIComponent(reviewBranch), true)) {
        await author.post(projectPath + '/repository/commits', {
          branch: reviewBranch, start_branch: platform.default_branch, commit_message: 'Add demo review checklist',
          actions: [{ action: 'create', file_path: 'review-checklist.md', content: '# Review checklist\n\n- Check audit events.\n' }],
        });
      }
      request = await author.post(projectPath + '/merge_requests', {
        title: 'Review the audit log checklist', source_branch: reviewBranch, target_branch: platform.default_branch,
        description: 'A sample review request for the Prism demo workspace.', reviewer_ids: [alex.id],
      });
    }
    if (!reviewCommentExists) await author.post(reviewNotes(request), {
      body: `Check that the correlation identifier appears in the response headers.\n\n${marker('review-comment')}`,
    });
  } finally {
    await author.revoke().catch(() => console.error('The temporary activity token will expire tomorrow.'));
  }
}

async function ensureDemoToken(admin, base, user, existing, scope) {
  if (existing) {
    try {
      const info = await gitlab(base, existing).get('personal_access_tokens/self');
      if (info.active && info.user_id === user.id && info.scopes.length === 1 && info.scopes[0] === scope) return existing;
    } catch (error) { if (![401, 403, 404].includes(error.status)) throw error; }
  }
  const token = await admin.post(`users/${user.id}/personal_access_tokens`, {
    name: `Prism local Desktop demo (${scope})`, scopes: [scope], expires_at: timestamp(30),
  });
  return token.token;
}

async function rails(options) {
  const encoded = Buffer.from(JSON.stringify(options)).toString('base64');
  const ruby = await readFile(new URL('./gitlab-test-bootstrap.rb', import.meta.url), 'utf8');
  const input = `require 'json'\nrequire 'base64'\noptions = JSON.parse(Base64.strict_decode64('${encoded}'))\n${ruby}`;
  return compose(['exec', '-T', 'gitlab', 'gitlab-rails', 'runner', '-'], input);
}

async function ensureOAuth(admin, state, callback) {
  if (state.PRISM_TEST_MANAGED_OAUTH !== '1') return;
  const name = 'Prism Local Demo ' + state.PRISM_TEST_FIXTURE_ID;
  let application = (await admin.list('applications')).find(item => item.application_name === name);
  if (!application || application.application_id !== state.PRISM_TEST_CLIENT_ID || !state.PRISM_TEST_CLIENT_SECRET) {
    application = application
      ? await admin.post(`applications/${application.id}/renew-secret`, {})
      : await admin.post('applications', { name, redirect_uri: callback, scopes: 'api', confidential: true });
    state.PRISM_TEST_CLIENT_ID = application.application_id;
    state.PRISM_TEST_CLIENT_SECRET = application.secret;
    delete state.PRISM_TEST_OAUTH_TRUSTED;
    await saveState(state);
  }
  if (state.PRISM_TEST_OAUTH_TRUSTED !== '1' || application.callback_url !== callback) {
    await rails({ trust: true, name, client_id: application.application_id, callback });
    state.PRISM_TEST_OAUTH_TRUSTED = '1';
    await saveState(state);
  }
}

async function ensureDesktopOAuth(admin, state) {
  const name = 'Prism Local Desktop ' + state.PRISM_TEST_FIXTURE_ID;
  const existing = (await admin.list('applications')).find(item => item.application_name === name);
  const application = existing ?? await admin.post('applications', {
    name, redirect_uri: 'http://127.0.0.1:48173/auth/callback', scopes: 'api', confidential: false,
  });
  state.PRISM_TEST_DESKTOP_CLIENT_ID = application.application_id;
}

async function setup() {
  const state = await readState();
  const gitlabPort = port(state, 'GITLAB_TEST_PORT', 8929);
  const prismPort = port(state, 'PRISM_TEST_PORT', 3300);
  if (gitlabPort === prismPort || gitlabPort === 3000) throw new Error('Use distinct external ports and reserve port 3000 inside the stack for Prism.');
  const base = `http://127.0.0.1:${gitlabPort}`;
  const prism = `http://127.0.0.1:${prismPort}`;
  const callback = prism + '/api/auth/callback';
  const groups = JSON.parse(state.PRISM_TEST_GROUPS || '[]');
  if (!Array.isArray(groups)) throw new Error('PRISM_TEST_GROUPS must be a JSON array.');

  state.PRISM_TEST_DEMO_PASSWORD ||= random(16);
  state.PRISM_TEST_TEAMMATE_PASSWORD ||= random(16);
  state.PRISM_TEST_ENCRYPTION_KEY ||= randomBytes(32).toString('base64');
  state.PRISM_TEST_DB_PASSWORD ||= random();
  state.PRISM_TEST_FIXTURE_ID ||= random(6);
  if (!state.PRISM_TEST_CLIENT_ID || !state.PRISM_TEST_CLIENT_SECRET) state.PRISM_TEST_MANAGED_OAUTH = '1';
  await saveState(state);

  console.error('Starting GitLab CE. The first start may take several minutes.');
  compose(['up', '-d', '--wait', '--wait-timeout', '600', 'gitlab']);
  console.error('Creating the demo workspace and OAuth configuration.');
  const result = await rails({});
  const token = /^PRISM_FIXTURE_TOKEN=([\w-]+)$/m.exec(result)?.[1];
  if (!token) throw new Error('GitLab did not return the temporary setup token.');
  const admin = gitlab(base, token);
  try {
    if (!gitlabOnly) await ensureOAuth(admin, state, callback);
    await ensureDesktopOAuth(admin, state);
    const alex = await ensureUser(admin, demo, state.PRISM_TEST_DEMO_PASSWORD);
    const sam = await ensureUser(admin, teammate, state.PRISM_TEST_TEAMMATE_PASSWORD);
    const group = await ensureGroup(admin);
    await ensureMembership(admin, group, alex, 50);
    await ensureMembership(admin, group, sam, 30);
    const platform = await ensureProject(admin, group, 'platform', 'Platform API');
    const web = await ensureProject(admin, group, 'web', 'Web Experience');
    const milestones = await ensurePlanning(admin, group);
    const issues = await ensureIssues(admin, platform, web, alex, sam, milestones, state.PRISM_TEST_FIXTURES_READY !== '1');
    await ensureEpics(admin, platform, web, issues);
    await ensureLink(admin, issues['rate-limit'], issues['login-timeout']);
    await ensureActivity(admin, base, sam, alex, platform, issues['audit-log']);
    state.PRISM_TEST_DEMO_TOKEN = await ensureDemoToken(admin, base, alex, state.PRISM_TEST_DEMO_TOKEN, 'read_api');
    state.PRISM_TEST_DESKTOP_TOKEN = await ensureDemoToken(admin, base, alex, state.PRISM_TEST_DESKTOP_TOKEN, 'api');
    if (!groups.some(item => item.id === group.id)) groups.push({ id: group.id });
    state.PRISM_TEST_GROUPS = JSON.stringify(groups);
    state.PRISM_TEST_FIXTURES_READY = '1';
    await saveState(state);
  } finally {
    await admin.revoke().catch(() => console.error('The temporary setup token will expire tomorrow.'));
  }

  if (!gitlabOnly) {
    console.error('Starting Prism with the seeded GitLab instance.');
    compose(['--profile', 'prism', 'up', '-d', '--build', '--wait', '--wait-timeout', '180']);
  }
  console.log(`\n${gitlabOnly ? '' : `Prism      ${prism}\n`}GitLab     ${base}\nUsername   ${demo.username}\nPassword   ${state.PRISM_TEST_DEMO_PASSWORD}\nDesktop token (api)   ${state.PRISM_TEST_DESKTOP_TOKEN}\nDesktop token (read_api)   ${state.PRISM_TEST_DEMO_TOKEN}\nDesktop OAuth application ID   ${state.PRISM_TEST_DESKTOP_CLIENT_ID}\n\nSaved locally in ${envFile}.`);
}

try {
  const lock = await open(lockFile, 'wx', 0o600);
  await lock.close();
  process.on('exit', () => rmSync(lockFile, { force: true }));
  process.on('SIGINT', () => process.exit(130));
  process.on('SIGTERM', () => process.exit(143));
  await setup();
} catch (error) {
  console.error(error.code === 'EEXIST' && error.path === lockFile
    ? 'Another GitLab setup is running. If it was interrupted, remove .env.gitlab-test-setup.lock.local and retry.'
    : error.message);
  process.exitCode = 1;
}
