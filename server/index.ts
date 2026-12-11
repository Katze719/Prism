import { timingSafeEqual, randomInt } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import fastify from 'fastify';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { Issue, MergeRequest, MergeState, Person, Todo, Viewer } from '../src/model.ts';
import { canEditMetadata, issueDateOrders, issueKey, issueStates, mergePage, mergeRoles, mergeStates, pageOf, personalOverview, todoPage } from '../src/model.ts';
import { avatarOrigins, isCommitSha } from '../src/gitlab.ts';
import { CommentInbox } from '../src/comment-inbox.ts';
import { configuration, HttpError } from './config.ts';
import type { Config } from './config.ts';
import { GitLab, GitLabError, limitedBody } from './gitlab.ts';
import { Management } from './management.ts';
import { Search } from './search.ts';
import { Recent } from '../src/recent.ts';
import { reviewUsername } from '../src/review-checklist.ts';
import { digest, random, Store } from './store.ts';
import { durationLimit } from '../src/workspace-tools.ts';
import { packagePart, workspaceAIPrompt } from '../src/workspace-integrations.ts';

const id = z.coerce.number().int().positive().safe();
const optionalId = z.coerce.number().int().nonnegative().safe().optional();
const pageNumber = z.coerce.number().int().min(1).max(100_000);
const pagination = pageNumber.default(1);
const filterIds = z.string().regex(/^\d+(?:,\d+)*$/).transform(value => value.split(',').map(Number))
  .pipe(z.array(z.number().int().nonnegative().safe())).optional();
const filters = z.object({
  project: id.optional(), assignee: optionalId, milestone: optionalId,
  projects: filterIds, assignees: filterIds, milestones: filterIds,
  anyAssignee: z.enum(['true', 'false']).transform(value => value === 'true').optional(),
  label: z.string().trim().min(1).max(255).optional(), q: z.string().trim().max(200).optional(),
});
const scopeParams = z.object({ group: id });
const issueParams = z.object({ projectId: id, iid: id });
const issueChange = issueParams.extend({
  expectedUpdatedAt: z.iso.datetime({ offset: true }),
  assigneeId: id.nullable().optional(), milestoneId: id.nullable().optional(),
  estimate: z.number().int().min(0).max(durationLimit).optional(),
  spent: z.number().int().min(0).max(durationLimit).optional(),
  expectedSpent: z.number().int().nonnegative().safe().optional(),
  completed: z.literal(true).optional(),
}).refine(value => value.spent === undefined || value.expectedSpent !== undefined);
const issueDraft = z.object({
  id: z.uuid(), projectId: id, title: z.string().trim().min(1).max(255), description: z.string().max(50_000),
  epic: z.boolean(), dueDate: z.iso.date().nullable().optional(), startDate: z.iso.date().nullable().optional(),
  assigneeIds: z.array(id).max(100).optional(), milestoneId: id.nullable().optional(),
  labels: z.array(z.string().trim().min(1).max(255)).max(100).optional(),
});
const scopedRef = scopeParams.extend(issueParams.shape);
const workParams = issueParams.extend({ kind: z.enum(['issue', 'merge_request']) });
const discussionId = z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/);
const commentText = z.string().max(50_000).refine(value => value.trim().length > 0);
const milestoneParams = z.object({ namespace: z.enum(['project', 'group']), ownerId: id, id });
const timestamp = z.iso.datetime({ offset: true });
const detailsLimit = { bodyLimit: 350_000 };
const documentFields = {
  title: z.string().trim().min(1).max(255), description: z.string().max(50_000), expectedUpdatedAt: timestamp,
};
const epicInput = z.object({
  projectId: id, title: z.string().trim().min(1).max(255), description: z.string().max(50_000).default(''),
  startDate: z.iso.date().nullable().default(null), dueDate: z.iso.date().nullable().default(null),
}).refine(input => !input.startDate || !input.dueDate || input.startDate <= input.dueDate,
  { message: 'The due date must be on or after the start date.', path: ['dueDate'] });
const tokenBody = z.object({ token: z.string().trim().min(12).max(512) });
const opaque = z.string().regex(/^[a-zA-Z0-9_-]{32,100}$/);
const cookieName = 'prism_session';
const stateCookie = 'prism_oauth';
const distUrl = new URL('../dist/', import.meta.url);

const mime: Record<string, string> = {
  js: 'text/javascript', css: 'text/css', json: 'application/json', png: 'image/png', svg: 'image/svg+xml', woff2: 'font/woff2',
};

function cookie(request: FastifyRequest, name: string) {
  const value = request.headers.cookie?.split(';').map(item => item.trim()).find(item => item.startsWith(name + '='))?.slice(name.length + 1);
  return value && /^[a-zA-Z0-9_-]{32,100}$/.test(value) ? value : undefined;
}

function browserCookie(name: string, value: string, secure: boolean, maxAge: number) {
  return `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure ? '; Secure' : ''}`;
}

function compare(a: string, b: string) {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);
const pairHtml = (content: string) => `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <meta name="color-scheme" content="light dark"><title>Prism Desktop</title><style>:root{color-scheme:dark}
  body{margin:0;background:#101117;color:#e9eaf2;font:16px/1.5 system-ui;display:grid;place-items:center;min-height:100vh}
  main{max-width:29rem;margin:1rem;padding:1.5rem;border:1px solid #383b50;border-radius:.75rem;background:#191b26}h1{font-size:1.6rem}
  code{display:block;font-size:1.8rem;letter-spacing:.1em;color:#b8b1ff}button,a{font:inherit;display:inline-block;background:#a8a2ff;color:#191730;
  text-decoration:none;padding:.45rem .7rem;border:0;border-radius:.4rem;cursor:pointer}
  @media(prefers-color-scheme:light){:root{color-scheme:light}body{background:#f5f6fb;color:#22243a}
  main{background:#fff;border-color:#c4c8d9}code{color:#5545bd}button,a{background:#5848c4;color:#fff}}
  </style><main>${content}</main></html>`;

function readOnlyMissing(error: unknown) { return error instanceof GitLabError && [401, 403, 404].includes(error.status); }

export function createApp(cfg: Config, store = new Store(cfg)) {
  const app = fastify({
    logger: { level: process.env.LOG_LEVEL ?? 'info' },
    logController: new fastify.LogController({ disableRequestLogging: true }),
    bodyLimit: 16_384,
  });
  const management = new Management(cfg, store, app.log);
  const search = new Search(store, app.log);
  const assigned = new Recent<Issue[]>(25_000);
  const todoLists = new Recent<Todo[]>(25_000);
  const commentInboxes = new Map<number, CommentInbox>();
  const mergeLists = new Recent<MergeRequest[]>(25_000);
  const desktopAttempts = new Map<string, { count: number; until: number }>();

  function clearCommentInbox(viewer: number) {
    commentInboxes.get(viewer)?.stop();
    commentInboxes.delete(viewer);
  }

  function commentInbox(viewer: number) {
    const state = commentInboxes.get(viewer);
    if (state) return state;
    const oldest = commentInboxes.keys().next().value;
    if (commentInboxes.size >= 256 && oldest !== undefined) clearCommentInbox(oldest);
    const created = new CommentInbox();
    commentInboxes.set(viewer, created);
    return created;
  }

  app.addContentTypeParser('application/x-www-form-urlencoded', { parseAs: 'string' }, (_request, body, done) =>
    done(null, Object.fromEntries(new URLSearchParams(String(body)))));

  app.addHook('onRequest', async (request, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff').header('Referrer-Policy', 'no-referrer').header('X-Frame-Options', 'DENY');
    if (cfg.secure) reply.header('Strict-Transport-Security', 'max-age=31536000');
    if (request.url.startsWith('/api/')) reply.header('Cache-Control', 'no-store');
    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method) && !request.headers.authorization && cookie(request, cookieName) &&
      request.headers.origin !== cfg.appUrl) throw new HttpError(403, 'This request must originate from Prism.');
  });

  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof z.ZodError) return reply.code(400).send({ message: 'Some request fields are invalid.' });
    if (error instanceof HttpError) {
      if (error instanceof GitLabError && error.retryAfter !== undefined) reply.header('Retry-After', Math.ceil(error.retryAfter));
      return reply.code(error.status).send({ message: error.message });
    }
    if (typeof error === 'object' && error && 'statusCode' in error && typeof error.statusCode === 'number' && error.statusCode < 500) {
      return reply.code(error.statusCode).send({ message: 'Prism could not read the request.' });
    }
    const code = typeof error === 'object' && error && 'code' in error ? String(error.code) : undefined;
    app.log.error({ code, type: error instanceof Error ? error.name : typeof error }, 'Prism request failed.');
    return reply.code(500).send({ message: 'Prism could not complete the request.' });
  });

  function sessionToken(request: FastifyRequest) {
    const bearer = request.headers.authorization?.match(/^Bearer ([a-zA-Z0-9_-]{32,100})$/)?.[1];
    return request.headers.authorization ? bearer : cookie(request, cookieName);
  }

  async function identity(request: FastifyRequest) {
    const token = sessionToken(request);
    return token ? store.session(token) : undefined;
  }

  async function authed(request: FastifyRequest) {
    const user = await identity(request);
    if (!user) throw new HttpError(401, 'Sign in with GitLab to continue.');
    return { user, gitlab: await management.gitlab(user.id) };
  }

  function forget(reply: FastifyReply) { reply.header('Set-Cookie', browserCookie(cookieName, '', cfg.secure, 0)); }

  function attempt(key: string, maximum: number, windowMs: number) {
    const now = Date.now();
    const known = desktopAttempts.get(key);
    if (!known || known.until <= now) {
      if (desktopAttempts.size >= 1500) {
        for (const [entry, value] of desktopAttempts) if (value.until <= now) desktopAttempts.delete(entry);
        if (desktopAttempts.size >= 2000) desktopAttempts.delete(desktopAttempts.keys().next().value!);
      }
      desktopAttempts.set(key, { count: 1, until: now + windowMs });
    } else if (++known.count > maximum) throw new HttpError(429, 'Too many sign-in requests. Try again shortly.');
  }

  app.get('/api/health', async (_request, reply) => {
    await store.pool.query('SELECT 1');
    return reply.send({ status: 'ok' });
  });

  app.get('/api/viewer', async (request, reply): Promise<Viewer> => {
    const user = await identity(request);
    const empty = { user: null, groups: [], personalToken: false, gitlabUrl: cfg.gitlabUrl };
    if (!user) return empty;
    try {
      const gitlab = await management.gitlab(user.id);
      // Always check the upstream identity, even when group discovery is cached.
      const profile = await gitlab.user();
      if (profile.id !== user.id) throw new HttpError(401, 'GitLab authorization changed.');
      const [groups, tokens] = await Promise.all([management.groups(profile, gitlab), store.tokens('personal', [user.id])]);
      return { user: profile, groups, personalToken: tokens.has(user.id), gitlabUrl: cfg.gitlabUrl, workspaceAI: Boolean(cfg.workspaceAI) };
    } catch (error) {
      if (error instanceof HttpError && error.status === 401) {
        clearCommentInbox(user.id);
        const token = sessionToken(request);
        if (token) await store.logout(token);
        forget(reply);
        return empty;
      }
      throw error;
    }
  });

  app.get('/api/auth/gitlab', async (request, reply) => {
    const { pair } = z.object({ pair: opaque.optional() }).parse(request.query);
    if (pair && !await store.pair(pair)) throw new HttpError(404, 'Desktop sign-in expired.');
    const state = random();
    const verifier = random(48);
    await store.saveState(state, verifier, pair ?? null);
    const gitlab = new GitLab(cfg);
    return reply.header('Set-Cookie', browserCookie(stateCookie, state, cfg.secure, 600))
      .redirect(gitlab.authorization({ state, challenge: digest(verifier) }));
  });

  app.get('/api/auth/callback', async (request, reply) => {
    const query = z.object({ state: opaque.optional(), code: z.string().min(1).max(1024).optional() }).safeParse(request.query);
    const browserState = cookie(request, stateCookie);
    if (!query.success || !query.data.state || !query.data.code || !browserState || !compare(browserState, query.data.state)) {
      return reply.redirect('/?auth_error=1');
    }
    const state = await store.takeState(query.data.state);
    if (!state) return reply.redirect('/?auth_error=1');
    try {
      const provider = new GitLab(cfg);
      const grant = await provider.grant({ grant_type: 'authorization_code', code: query.data.code, code_verifier: state.verifier });
      const gitlab = new GitLab(cfg, { kind: 'oauth', token: grant.access });
      const user = await gitlab.user();
      await store.saveGrant(user, grant);
      clearCommentInbox(user.id);
      management.invalidateViewer(user.id);
      const old = sessionToken(request);
      if (old) await store.logout(old);
      const session = await store.newSession(user.id);
      return reply.header('Set-Cookie', [
        browserCookie(cookieName, session, cfg.secure, 14 * 24 * 3600),
        browserCookie(stateCookie, '', cfg.secure, 0),
      ]).redirect(state.pair ? `/api/desktop/authorize/${state.pair}` : '/');
    } catch (error) {
      app.log.warn({ status: error instanceof HttpError ? error.status : undefined }, 'GitLab OAuth callback did not complete.');
      return reply.header('Set-Cookie', browserCookie(stateCookie, '', cfg.secure, 0)).redirect('/?auth_error=1');
    }
  });

  app.post('/api/logout', async (request, reply) => {
    const token = sessionToken(request);
    if (token) {
      const user = await store.session(token);
      await store.logout(token);
      if (user) {
        clearCommentInbox(user.id);
        management.invalidateViewer(user.id);
        assigned.clear(`${user.id}:`); todoLists.clear(`${user.id}:`); mergeLists.clear(`${user.id}:`);
      }
    }
    forget(reply);
    return reply.code(204).send();
  });

  app.post('/api/desktop/start', async request => {
    attempt(`start:${request.ip}`, 50, 60_000);
    const token = { id: random(), secret: random(), code: String(randomInt(100_000, 1_000_000)) };
    await store.startPair(token.id, token.secret, token.code);
    return { ...token, url: `${cfg.appUrl}/api/desktop/authorize/${token.id}` };
  });

  app.get('/api/desktop/authorize/:pair', async (request, reply) => {
    const { pair } = z.object({ pair: opaque }).parse(request.params);
    const data = await store.pair(pair);
    if (!data) throw new HttpError(404, 'Desktop sign-in expired.');
    const user = await identity(request);
    if (!user) return reply.redirect(`/api/auth/gitlab?pair=${pair}`);
    // The browser needs to send the same-origin Origin header when it submits the confirmation form.
    return reply.type('text/html; charset=utf-8').header('Referrer-Policy', 'same-origin')
      .header('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'")
      .send(pairHtml(`<h1>Connect Prism Desktop</h1><p>Check that Prism Desktop displays this code.</p>
      <code>${data.code}</code><p>Continue as <strong>${escapeHtml(user.name)}</strong>.</p>
      <form method="post"><input type="hidden" name="code" value="${data.code}"><button>Connect desktop</button></form>`));
  });

  app.post('/api/desktop/authorize/:pair', async (request, reply) => {
    const { pair } = z.object({ pair: opaque }).parse(request.params);
    const { code } = z.object({ code: z.string().regex(/^\d{6}$/) }).parse(request.body);
    const { user, gitlab } = await authed(request);
    const current = await gitlab.user();
    const data = await store.pair(pair);
    if (current.id !== user.id || !data || data.code !== code || !await store.authorizePair(pair, user.id)) {
      throw new HttpError(409, 'This desktop sign-in is no longer available.');
    }
    return reply.type('text/html; charset=utf-8').send(pairHtml('<h1>Desktop connected</h1><p>You can close this tab and return to Prism.</p>'));
  });

  app.post('/api/desktop/poll', async (request, reply) => {
    const { id: pair, secret } = z.object({ id: opaque, secret: opaque }).parse(request.body);
    attempt(`poll:${pair}`, 35, 60_000);
    const session = await store.claimPair(pair, secret);
    return session ? { session } : reply.code(202).send({ pending: true });
  });

  function myIssues(user: Person, gitlab: GitLab) {
    return assigned.get(`${user.id}:open`, () => gitlab.personalIssues({ all: true }));
  }
  function myTodos(user: Person, gitlab: GitLab, state: 'pending' | 'done') {
    return todoLists.get(`${user.id}:${state}`, () => gitlab.todos(state));
  }
  function myMerges(user: Person, gitlab: GitLab, state: MergeState = 'opened') {
    return mergeLists.get(`${user.id}:${state}`, () => gitlab.personalMerges(user.username, state));
  }

  app.get('/api/personal', async request => {
    const { user, gitlab } = await authed(request);
    if (z.object({ refresh: z.literal('true').optional() }).parse(request.query).refresh) {
      attempt(`personal:${user.id}`, 12, 60_000);
      assigned.clear(`${user.id}:`); todoLists.clear(`${user.id}:`); mergeLists.clear(`${user.id}:`);
    }
    const [issues, todos, merges] = await Promise.all([myIssues(user, gitlab), myTodos(user, gitlab, 'pending'), myMerges(user, gitlab)]);
    return personalOverview(issues, todos, merges);
  });

  app.get('/api/personal/issues', async request => {
    const { user, gitlab } = await authed(request);
    const { page, q, state, size, orderBy } = z.object({
      page: pagination, q: filters.shape.q, state: z.enum(issueStates).default('opened'),
      size: z.coerce.number().int().min(1).max(100).optional(), orderBy: z.enum(issueDateOrders).optional(),
    }).parse(request.query);
    if (q || state !== 'opened' || size !== undefined || orderBy) return gitlab.personalIssues({ q, page, state, size, orderBy });
    return pageOf(await myIssues(user, gitlab), page);
  });

  app.get('/api/personal/merges', async request => {
    const { user, gitlab } = await authed(request);
    const { page, role, state, q } = z.object({
      page: pagination, role: z.enum(mergeRoles).optional(), state: z.enum(mergeStates).default('opened'), q: filters.shape.q,
    }).parse(request.query);
    return mergePage(await myMerges(user, gitlab, state), page, role, q);
  });

  app.get('/api/users/profile', async request => {
    const { gitlab } = await authed(request);
    const { username } = z.object({ username: z.string().regex(reviewUsername) }).parse(request.query);
    return gitlab.userProfile(username);
  });

  app.get('/api/personal/desktop-notifications', async request => {
    const { user, gitlab } = await authed(request);
    attempt(`desktop-notifications:${user.id}`, 12, 60_000);
    const { since } = z.object({ since: z.coerce.number().int().nonnegative().safe() }).parse(request.query);
    return gitlab.desktopTodos(Math.max(since, Date.now() - 24 * 60 * 60_000));
  });

  for (const view of ['mentions', 'inbox'] as const) {
    app.get('/api/personal/' + view, async request => {
      const { user, gitlab } = await authed(request);
      const states = view === 'inbox' ? ['pending', 'done', 'all'] as const : ['pending', 'done'] as const;
      const { page, state, q } = z.object({ page: pagination, state: z.enum(states).default('pending'), q: filters.shape.q }).parse(request.query);
      const inbox = view === 'inbox' && state !== 'done' ? commentInbox(user.id) : undefined;
      void inbox?.refresh(gitlab, user.id);
      let items: Todo[];
      if (state === 'all') {
        const [done, pending] = await Promise.all([myTodos(user, gitlab, 'done'), myTodos(user, gitlab, 'pending')]);
        items = [...new Map([...done, ...pending].map(todo => [todo.id, todo])).values()]
          .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.id - a.id);
      } else items = await myTodos(user, gitlab, state);
      if (inbox?.hasComments) return inbox.page(gitlab, items, page, q ?? '', state === 'all');
      return todoPage(items, page, view === 'mentions', q ?? '');
    });
  }

  app.put('/api/settings/personal-token', async (request, reply) => {
    const { user } = await authed(request);
    const { token } = tokenBody.parse(request.body);
    try { await management.putPersonalToken(user, token); }
    catch (error) { if (readOnlyMissing(error)) throw new HttpError(422, 'GitLab could not verify this personal token.'); throw error; }
    return reply.code(204).send();
  });

  app.delete('/api/settings/personal-token', async (request, reply) => {
    const { user } = await authed(request);
    await store.removeToken('personal', user.id);
    return reply.code(204).send();
  });

  app.get('/api/groups/:group/overview', async request => {
    const { group } = scopeParams.parse(request.params);
    const { user, gitlab } = await authed(request);
    return management.overview(group, user, gitlab, filters.parse(request.query));
  });

  app.get('/api/groups/:group/issues', async request => {
    const { group } = scopeParams.parse(request.params);
    const { user, gitlab } = await authed(request);
    const { page, state, ...query } = filters.extend({ page: pagination, state: z.enum(['opened', 'closed']).optional() }).parse(request.query);
    return management.issues(group, user, gitlab, query, state, page);
  });

  app.get('/api/groups/:group/workspace', async request => {
    const { group } = scopeParams.parse(request.params);
    const { page } = z.object({ page: pagination }).parse(request.query);
    const { user, gitlab } = await authed(request);
    return management.workspace(group, user, gitlab, page);
  });

  app.get('/api/personal/notification-projects', async request => {
    const { gitlab } = await authed(request);
    const { q, page } = z.object({ q: z.string().trim().max(200).default(''), page: pagination }).parse(request.query);
    return gitlab.findProjects(q, page);
  });

  app.get('/api/personal/board', async request => {
    const { gitlab } = await authed(request);
    const { page } = z.object({ page: pageNumber.optional() }).parse(request.query);
    return page === undefined ? gitlab.personalBoardIssues() : gitlab.personalBoardPage(page);
  });

  app.get('/api/personal/notification-projects/:project', async request => {
    const { gitlab } = await authed(request);
    return gitlab.projectNotification(z.object({ project: id }).parse(request.params).project);
  });

  app.put('/api/personal/notification-projects/:project', async request => {
    const { gitlab, user } = await authed(request);
    const { project } = z.object({ project: id }).parse(request.params);
    const edit = z.object({ expectedVersion: z.string().min(1).max(10_000),
      event: z.enum(['merged', 'pipelines', 'releases']).optional(), enabled: z.boolean().optional(),
      inherit: z.literal(true).optional(),
    }).refine(({ event, enabled, inherit }) => Boolean(event) === (enabled !== undefined) && (!inherit || !event))
      .parse(request.body);
    return store.lock(`notification:${user.id}:${project}`, () => gitlab.editProjectNotification(project, edit));
  });

  app.get('/api/workspace/gantt', async request => {
    const { gitlab, user } = await authed(request);
    attempt(`workspace-gantt:${user.id}`, 12, 60_000);
    const source = z.object({ project: id, packageName: z.string().regex(packagePart), filename: z.string().regex(packagePart),
      directory: z.string().max(256) }).parse(request.query);
    return gitlab.workspaceGantt(source);
  });

  app.post('/api/workspace/ai', detailsLimit, async request => {
    const { user } = await authed(request);
    const config = cfg.workspaceAI;
    if (!config) throw new HttpError(404, 'The optional AI service is disabled.');
    attempt(`workspace-ai:${user.id}`, 12, 60_000);
    const { action, input } = z.object({ action: z.enum(['title', 'duplicates', 'report']), input: z.object({
      title: z.string().max(255), description: z.string().max(50_000), kind: z.string().max(30).optional(),
      candidates: z.array(z.object({ title: z.string().max(255), iid: id })).max(60).optional(),
    }) }).parse(request.body);
    const prompt = workspaceAIPrompt(action, input);
    try {
      const response = await fetch(`${config.url}/chat/completions`, { method: 'POST', signal: AbortSignal.timeout(25_000), redirect: 'error',
        headers: { Authorization: `Bearer ${config.key}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: config.model, messages: [{ role: 'system', content: prompt.system }, { role: 'user', content: prompt.user }] }),
      });
      if (!response.ok) { await response.body?.cancel(); throw new Error(); }
      const result = JSON.parse((await limitedBody(response, 250_000)).toString('utf8'));
      const text = result.choices?.[0]?.message?.content;
      if (typeof text !== 'string' || !text.trim()) throw new Error();
      return { text: text.trim().slice(0, 25_000) };
    } catch { throw new HttpError(502, 'The configured AI service did not return a response.'); }
  });

  app.get('/api/groups/:group/workspace/projects/:projectId', async request => {
    const { group, projectId } = scopeParams.extend({ projectId: id }).parse(request.params);
    const { user, gitlab } = await authed(request);
    await management.project(group, { projectId, iid: 0 }, user, gitlab);
    return gitlab.workOptions(projectId);
  });

  app.post('/api/groups/:group/workspace/changes', async request => {
    const { group } = scopeParams.parse(request.params);
    const { user, gitlab } = await authed(request);
    attempt(`workspace-edit:${user.id}`, 30, 60_000);
    const patches = z.array(issueChange).min(1).max(50)
      .refine(items => new Set(items.map(issueKey)).size === items.length).parse(request.body);
    const result = await management.changeWorkspaceIssues(group, user, gitlab, patches);
    assigned.clear();
    return result;
  });

  app.post('/api/groups/:group/workspace/issues', detailsLimit, async request => {
    const { group } = scopeParams.parse(request.params);
    const { user, gitlab } = await authed(request);
    attempt(`workspace-create:${user.id}`, 60, 60_000);
    const { draft, recoverOnly } = z.object({ draft: issueDraft, recoverOnly: z.boolean() }).parse(request.body);
    const result = await management.createWorkspaceIssue(group, user, gitlab, draft, recoverOnly);
    assigned.clear();
    return result;
  });

  app.get('/api/work/:kind/:projectId/:iid', async request => {
    const ref = workParams.parse(request.params);
    const { gitlab } = await authed(request);
    const work = await gitlab.workDetail(ref, true);
    return { ...work, ...await gitlab.workPermissions(work) };
  });

  app.get('/api/projects/:projectId/cherry-pick-branches', async request => {
    const { projectId } = z.object({ projectId: id }).parse(request.params);
    const { gitlab } = await authed(request);
    return gitlab.writableBranches(projectId);
  });

  app.post('/api/work/merge_request/:projectId/:iid/cherry-pick', { bodyLimit: 8192 }, async request => {
    const ref = issueParams.parse(request.params);
    const target = z.object({ projectId: z.number().int().positive().safe(), branch: z.string().min(1).max(1024).refine(value => !value.includes('\0')) }).parse(request.body);
    const { user, gitlab } = await authed(request);
    attempt(`cherry-pick:${user.id}`, 8, 60_000);
    return gitlab.cherryPickMerge({ ...ref, kind: 'merge_request' }, target);
  });

  app.put('/api/work/merge_request/:projectId/:iid/rebase', async (request, reply) => {
    const ref = issueParams.parse(request.params);
    const { gitlab } = await authed(request);
    await store.lock(`merge:${issueKey(ref)}`, () => gitlab.rebaseMerge(ref));
    return reply.code(204).send();
  });

  app.get('/api/work/merge_request/:projectId/:iid/rebase', async request => {
    const ref = issueParams.parse(request.params);
    const { gitlab, user } = await authed(request);
    const status = await gitlab.mergeRebaseStatus(ref);
    if (!status.inProgress) mergeLists.clear(`${user.id}:`);
    return status;
  });

  app.put('/api/work/merge_request/:projectId/:iid/auto-merge', async request => {
    const ref = issueParams.parse(request.params);
    const { gitlab } = await authed(request);
    const edit = z.discriminatedUnion('enabled', [
      z.strictObject({ enabled: z.literal(true), expectedHead: z.string().refine(isCommitSha), expectedTarget: z.string().min(1).max(1024) }),
      z.strictObject({ enabled: z.literal(false) }),
    ]).parse(request.body);
    const result = await store.lock(`merge:${issueKey(ref)}`, () => gitlab.editAutoMerge(ref, edit));
    mergeLists.clear();
    return { result };
  });

  app.get('/api/work/:kind/:projectId/:iid/edit-options', async request => {
    const ref = workParams.parse(request.params);
    const { gitlab } = await authed(request);
    const work = await gitlab.workDetail(ref);
    if (!canEditMetadata({ ...work, ...await gitlab.workPermissions(work) })) {
      throw new HttpError(403, 'Your GitLab role cannot edit this metadata.');
    }
    return gitlab.workOptions(ref.projectId);
  });

  app.put('/api/work/:kind/:projectId/:iid', detailsLimit, async request => {
    const ref = workParams.parse(request.params);
    const { user, gitlab } = await authed(request);
    const { group } = z.object({ group: id.optional() }).parse(request.query);
    const patch = z.object({
      title: documentFields.title.optional(), description: documentFields.description.optional(), expectedUpdatedAt: timestamp,
      state: z.enum(['opened', 'closed']).optional(), draft: z.boolean().optional(),
      dueDate: z.iso.date().nullable().optional(), startDate: z.iso.date().nullable().optional(),
      labels: z.array(z.string().min(1).max(255)).max(1000).optional(),
      assigneeIds: z.array(id).max(100).optional(), reviewerIds: z.array(id).max(100).optional(), milestoneId: id.nullable().optional(),
      reviewChecklist: z.array(z.object({ username: z.string().regex(reviewUsername), completed: z.boolean() })).max(1000).optional(),
    }).parse(request.body);
    const updated = await store.lock(ref.kind === 'issue' ? `plan:${issueKey(ref)}` : `merge:${issueKey(ref)}`, async () => {
      const current = await gitlab.workDetail(ref);
      return gitlab.editWork({ ...current, ...await gitlab.workPermissions(current) }, patch);
    });
    if (ref.kind === 'issue') assigned.clear(); else mergeLists.clear();
    if (group && ref.kind === 'issue') {
      await management.refresh(group, user, gitlab).catch(() => app.log.warn({ group }, 'GitLab saved the issue. The group index will refresh.'));
    }
    return updated;
  });

  app.get('/api/work/:kind/:projectId/:iid/discussions', async request => {
    const { gitlab } = await authed(request);
    return gitlab.discussions(workParams.parse(request.params));
  });

  app.post('/api/work/:kind/:projectId/:iid/discussions', detailsLimit, async (request, reply) => {
    const ref = workParams.parse(request.params);
    const { gitlab, user } = await authed(request);
    const { body, thread } = z.object({
      body: commentText,
      thread: discussionId.optional(),
    }).parse(request.body);
    attempt(`comment:${user.id}`, 60, 60_000);
    await gitlab.postComment(ref, body, thread);
    return reply.code(204).send();
  });

  app.put('/api/work/:kind/:projectId/:iid/discussions/:thread/notes/:note', detailsLimit, async (request, reply) => {
    const { thread, note, ...ref } = workParams.extend({ thread: discussionId, note: id }).parse(request.params);
    const { gitlab, user } = await authed(request);
    const { body } = z.object({ body: commentText }).parse(request.body);
    attempt(`comment:${user.id}`, 60, 60_000);
    await gitlab.editComment(ref, thread, note, body);
    return reply.code(204).send();
  });

  app.get('/api/groups/:group/milestones', async request => {
    const { group } = scopeParams.parse(request.params);
    const { gitlab, user } = await authed(request);
    return management.milestoneCatalog(group, user, gitlab);
  });

  app.get('/api/milestones/:namespace/:ownerId/:id', async request => {
    const ref = { kind: 'milestone' as const, ...milestoneParams.parse(request.params) };
    const { gitlab, user } = await authed(request);
    const [detail, editable] = await Promise.all([gitlab.milestoneDetail(ref), gitlab.canEditMilestone(ref, user.id)]);
    return { ...detail, editable };
  });

  app.get('/api/milestones/:namespace/:ownerId/:id/items', async request => {
    const ref = { kind: 'milestone' as const, ...milestoneParams.parse(request.params) };
    const { gitlab } = await authed(request);
    const detail = await gitlab.milestoneDetail(ref);
    return gitlab.milestoneItems(ref, detail.milestone.title);
  });

  app.put('/api/milestones/:namespace/:ownerId/:id', detailsLimit, async request => {
    const ref = { kind: 'milestone' as const, ...milestoneParams.parse(request.params) };
    const { gitlab, user } = await authed(request);
    const patch = z.object({ ...documentFields, startDate: z.iso.date().nullable(), dueDate: z.iso.date().nullable(),
      state: z.enum(['active', 'closed']),
    }).parse(request.body);
    if (patch.startDate && patch.dueDate && patch.startDate > patch.dueDate) throw new HttpError(422, 'The due date must be on or after the start date.');
    return store.lock(`milestone:${ref.namespace}:${ref.ownerId}:${ref.id}`, async () => {
      const [current, editable] = await Promise.all([gitlab.milestoneDetail(ref), gitlab.canEditMilestone(ref, user.id)]);
      if (!editable) throw new HttpError(403, 'Your GitLab role cannot edit this milestone.');
      if (Date.parse(current.updatedAt) !== Date.parse(patch.expectedUpdatedAt)) {
        throw new HttpError(409, 'This milestone changed in GitLab. Reload it before saving.');
      }
      const updated = await gitlab.editMilestone(ref, patch, current.milestone.state);
      assigned.clear();
      return { ...updated, editable };
    });
  });

  app.get('/api/search', async request => {
    const { user, gitlab } = await authed(request);
    const { q, kind, page } = z.object({
      q: z.string().trim().min(2).max(200),
      kind: z.enum(['issue', 'merge_request', 'comment', 'epic']).optional(), page: pagination.refine(value => value <= 1000),
    }).parse(request.query);
    attempt(`search:${user.id}`, 120, 60_000);
    return search.find(user, gitlab, q, kind, page);
  });

  app.post('/api/search/refresh', async (request, reply) => {
    const { user, gitlab } = await authed(request);
    attempt(`search-refresh:${user.id}`, 3, 60_000);
    await search.refresh(user, gitlab);
    return reply.code(202).send({ status: 'queued' });
  });

  app.get('/api/groups/:group/epics', async request => {
    const { group } = scopeParams.parse(request.params);
    const { user, gitlab } = await authed(request);
    return management.epics(group, user, gitlab);
  });

  app.post('/api/groups/:group/epics', { bodyLimit: 350_000 }, async (request, reply) => {
    const { group } = scopeParams.parse(request.params);
    const { user, gitlab } = await authed(request);
    attempt(`create-epic:${user.id}`, 30, 60_000);
    return reply.code(201).send(await management.createEpic(group, epicInput.parse(request.body), user, gitlab));
  });

  app.get('/api/groups/:group/epics/:projectId/:iid', async request => {
    const { group, ...ref } = scopedRef.parse(request.params);
    const { user, gitlab } = await authed(request);
    return management.epic(group, ref, user, gitlab);
  });

  app.route({
    method: ['PUT', 'DELETE'], url: '/api/groups/:group/epics/:projectId/:iid/members',
    handler: async (request, reply) => {
      const { group, ...ref } = scopedRef.parse(request.params);
      const { user, gitlab } = await authed(request);
      await management.setEpicMember(group, ref, issueParams.parse(request.body), user, gitlab, request.method === 'DELETE');
      return reply.code(204).send();
    },
  });

  app.post('/api/groups/:group/refresh', async (request, reply) => {
    const { user, gitlab } = await authed(request);
    const { group } = scopeParams.parse(request.params);
    attempt(`refresh:${group}:${user.id}`, 12, 60_000);
    const { full } = z.object({ full: z.boolean().optional() }).parse(request.body ?? {});
    await management.refresh(group, user, gitlab, full);
    return reply.code(202).send({ status: 'queued' });
  });

  app.get('/api/issues/:projectId/:iid', async request => {
    const { user, gitlab } = await authed(request);
    const ref = issueParams.parse(request.params);
    const { group } = z.object({ group: id.optional() }).parse(request.query);
    return group ? management.detail(group, ref, user, gitlab) : { issue: await gitlab.issue(ref), editable: false, assignees: [], milestones: [] };
  });

  app.get('/api/issues/:projectId/:iid/links', async request => {
    const { gitlab } = await authed(request);
    return gitlab.links(issueParams.parse(request.params));
  });

  app.get('/api/issues/:projectId/:iid/related-merge-requests', async request => {
    const { gitlab } = await authed(request);
    return gitlab.relatedMergeRequests(issueParams.parse(request.params));
  });

  app.post('/api/issues/:projectId/:iid/clone', async (request, reply) => {
    const { user, gitlab } = await authed(request);
    const ref = issueParams.parse(request.params);
    const { targetProjectId } = z.object({ targetProjectId: z.number().int().positive().safe() }).parse(request.body);
    const { group } = z.object({ group: id.optional() }).parse(request.query);
    const issue = await gitlab.cloneIssue(ref, targetProjectId);
    assigned.clear();
    if (group) {
      await management.refresh(group, user, gitlab).catch(() => app.log.warn({ group }, 'GitLab cloned the issue. The group index will refresh.'));
    }
    return reply.code(201).send(issue);
  });

  app.patch('/api/groups/:group/issues/:projectId/:iid/plan', async request => {
    const { user, gitlab } = await authed(request);
    const { group, ...ref } = scopedRef.parse(request.params);
    const update = await management.plan(group, ref, user, gitlab, z.object({
      assigneeId: id.nullable(), milestoneId: id.nullable(), expectedUpdatedAt: z.iso.datetime({ offset: true }),
    }).parse(request.body));
    assigned.clear();
    return update;
  });

  app.get('/api/groups/:group/issues/:projectId/:iid/dependencies', async request => {
    const { user, gitlab } = await authed(request);
    const { group, ...ref } = scopedRef.parse(request.params);
    return management.dependencies(group, ref, user, gitlab);
  });

  app.route({
    method: ['PUT', 'DELETE'], url: '/api/groups/:group/dependencies',
    handler: async (request, reply) => {
      const { group } = scopeParams.parse(request.params);
      const { user, gitlab } = await authed(request);
      const { source, target } = z.object({ source: issueParams, target: issueParams }).parse(request.body);
      await management.setDependency(group, source, target, user, gitlab, request.method === 'DELETE');
      return reply.code(204).send();
    },
  });

  app.put('/api/groups/:group/token', async (request, reply) => {
    const { user, gitlab } = await authed(request);
    const { group } = scopeParams.parse(request.params);
    const { token, tokenId } = tokenBody.extend({ tokenId: id }).parse(request.body);
    try { await management.putGroupToken(group, user, gitlab, token, tokenId); }
    catch (error) {
      if (error instanceof GitLabError && readOnlyMissing(error)) throw new HttpError(422, 'GitLab could not verify this group token.');
      throw error;
    }
    return reply.code(204).send();
  });

  app.delete('/api/groups/:group/token', async (request, reply) => {
    const { user, gitlab } = await authed(request);
    await management.removeGroupToken(scopeParams.parse(request.params).group, user, gitlab);
    return reply.code(204).send();
  });

  app.post('/api/groups/:group/glql-check', async request => {
    const { user, gitlab } = await authed(request);
    const { group } = scopeParams.parse(request.params);
    const { type } = z.object({ type: z.enum(['Issue', 'MergeRequest']) }).parse(request.body);
    attempt(`glql:${group}:${user.id}`, 3, 15 * 60_000);
    return management.validateGlql(group, user, gitlab, type);
  });

  app.get('/assets/:name', async (request, reply) => {
    const { name } = z.object({ name: z.string().regex(/^[a-zA-Z0-9_.-]+\.(js|css|json|png|svg|woff2)$/) }).parse(request.params);
    try {
      const data = await readFile(new URL('assets/' + name, distUrl));
      return reply.type(mime[name.split('.').at(-1)!]).header('Cache-Control', 'public, max-age=31536000, immutable').send(data);
    } catch { throw new HttpError(404, 'This asset is unavailable.'); }
  });

  app.get('/', async (_request, reply) => {
    try {
      const html = await readFile(new URL('index.html', distUrl), 'utf8');
      return reply.type('text/html; charset=utf-8').header('Cache-Control', 'no-cache')
        .header('Content-Security-Policy', `default-src 'self'; img-src 'self' data: ${new URL(cfg.gitlabUrl).origin} ${avatarOrigins.join(' ')}; object-src 'none'; style-src 'self' 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'`).send(html);
    } catch { throw new HttpError(503, 'Build the Prism frontend or start the Vite development server.'); }
  });

  app.addHook('onClose', async () => {
    for (const inbox of commentInboxes.values()) inbox.stop();
    commentInboxes.clear();
    await Promise.all([management.stop(), search.stop()]);
    await store.pool.end();
  });
  return { app, store, management };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const cfg = configuration();
  const { app, store, management } = createApp(cfg);
  await store.migrate();
  management.start();
  await app.listen({ host: cfg.host, port: cfg.port });
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => void app.close());
  app.log.info({ app: fileURLToPath(import.meta.url) }, 'Prism has started.');
}
