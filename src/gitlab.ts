import type { Issue, IssueRef, MergeRequest, Milestone, Page, Person, Todo } from './model.ts';

export class HttpError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

type Query = Record<string, string | number | boolean | undefined>;
export type RawPerson = Person & { state?: string; bot?: boolean };
export type RawMilestone = { id: number; title: string; start_date: string | null; due_date: string | null; state: string };
export type RawIssue = {
  id: number; iid: number; project_id: number; title: string; web_url: string;
  state: 'opened' | 'closed'; labels: string[]; assignees?: RawPerson[]; assignee?: RawPerson | null;
  milestone: RawMilestone | null; due_date: string | null; created_at: string; updated_at: string; closed_at: string | null;
  confidential: boolean; moved_to_id?: number | null; references?: { full: string };
};
type RawMerge = {
  id: number; iid: number; title: string; web_url: string; draft?: boolean; work_in_progress?: boolean;
  updated_at: string; references?: { full: string }; author?: RawPerson; assignees?: RawPerson[]; reviewers?: RawPerson[];
};
type RawTodo = {
  id: number; target: { title?: string; name?: string } | null; target_url: string; author: RawPerson;
  project: { name: string } | null; group?: { name: string }; action_name: string; state: 'pending' | 'done'; created_at: string;
};

export class GitLabError extends HttpError {
  readonly retryAfter?: number;

  constructor(status: number, retryAfter?: number) {
    const message: Record<number, string> = {
      400: 'GitLab rejected the request.',
      401: 'Your GitLab authorization expired. Sign in again.',
      403: 'Your GitLab permissions do not allow this action.',
      404: 'This GitLab item is unavailable.',
      409: 'GitLab reported a conflicting change. Reload and try again.',
      422: 'GitLab could not apply these values.',
      429: 'GitLab is rate-limiting requests. Try again shortly.',
    };
    super(status >= 500 ? 502 : status, message[status] ?? 'GitLab is unavailable. Try again shortly.');
    this.retryAfter = retryAfter;
  }
}

export const asPerson = ({ id, name, username }: RawPerson): Person => ({ id, name, username });
export const asMilestone = (raw: RawMilestone): Milestone => ({ id: raw.id, title: raw.title, startDate: raw.start_date, dueDate: raw.due_date });

function listHeaders(response: { headers: Headers }, length: number, size: number, keyset: boolean) {
  const next = response.headers.get('link')?.match(/<([^>]+)>;\s*rel="?next"?/)?.[1];
  const knownNext = response.headers.get('x-next-page');
  const rawTotal = response.headers.get('x-total');
  const total = rawTotal && /^\d+$/.test(rawTotal) ? Number(rawTotal) : null;
  return { next, nextPage: Number(knownNext) || undefined, total,
    hasMore: Boolean(next || Number(knownNext) || !keyset && knownNext === null && length === size) };
}

export abstract class GitLabReader {
  readonly base: URL;
  readonly apiRoot: string;

  constructor(gitlabUrl: string) {
    this.base = new URL(gitlabUrl.replace(/\/$/, '') + '/');
    this.apiRoot = this.base.pathname + 'api/v4/';
  }

  protected abstract http<T>(url: URL, method?: string, body?: unknown, authenticated?: boolean): Promise<{
    data: T; response: { headers: Headers };
  }>;

  protected url(path: string, query: Query = {}) {
    const url = new URL(this.apiRoot + path, this.base);
    for (const [name, value] of Object.entries(query)) if (value !== undefined) url.searchParams.set(name, String(value));
    return url;
  }

  async rest<T>(path: string, query: Query = {}, method = 'GET', body?: unknown) {
    return (await this.http<T>(this.url(path, query), method, body)).data;
  }

  async page<T>(path: string, query: Query, page: number, size = 25): Promise<Page<T>> {
    const { data, response } = await this.http<T[]>(this.url(path, { ...query, page, per_page: size }));
    const pagination = listHeaders(response, data.length, size, false);
    return { items: data, total: pagination.total, hasMore: pagination.hasMore };
  }

  async *batches<T>(path: string, query: Query = {}, keyset = false): AsyncGenerator<T[]> {
    const start = this.url(path, { ...query, per_page: 100, ...(keyset ? { pagination: 'keyset' } : { page: 1 }) });
    let url: URL | undefined = start;
    const visited = new Set<string>();
    while (url) {
      if (visited.has(url.href) || url.origin !== this.base.origin || !url.pathname.startsWith(this.apiRoot)) {
        throw new HttpError(502, 'GitLab returned an invalid pagination link.');
      }
      visited.add(url.href);
      const { data, response } = await this.http<T[]>(url);
      yield data;
      const cursorMode = url.searchParams.get('pagination') === 'keyset';
      const { next, nextPage, hasMore } = listHeaders(response, data.length, 100, cursorMode);
      if (next) {
        const link = new URL(next, url);
        if (link.origin !== start.origin || link.pathname !== start.pathname || link.username || link.password || link.hash) {
          throw new HttpError(502, 'GitLab returned an invalid pagination link.');
        }
        const cursorParams = ['cursor', 'id_after', 'id_before'];
        const nextUsesCursor = cursorMode && (link.searchParams.get('pagination') === 'keyset' ||
          cursorParams.some(name => link.searchParams.has(name)));
        const continuation = nextUsesCursor ? cursorParams : ['page'];
        const following = new URL(start);
        if (keyset && !nextUsesCursor) following.searchParams.delete('pagination');
        let hasPosition = false;
        // GitLab adds endpoint defaults and route parameters to its links.
        for (const name of continuation) {
          const value = link.searchParams.get(name);
          if (!value) continue;
          if (name !== 'cursor' && !/^[1-9]\d*$/.test(value)) {
            throw new HttpError(502, 'GitLab returned an invalid pagination link.');
          }
          following.searchParams.set(name, value);
          hasPosition = true;
        }
        if (!hasPosition) throw new HttpError(502, 'GitLab returned an invalid pagination link.');
        url = following;
      } else if (!cursorMode && hasMore) {
        const page = nextPage ?? Number(url.searchParams.get('page')) + 1;
        url = new URL(url);
        url.searchParams.set('page', String(page));
      } else url = undefined;
    }
  }

  async all<T>(path: string, query: Query = {}, keyset = false) {
    const items: T[] = [];
    for await (const batch of this.batches<T>(path, query, keyset)) items.push(...batch);
    return items;
  }

  link(value: string) {
    if (!value) return '';
    try {
      const parsed = new URL(value, this.base);
      return parsed.origin === this.base.origin && parsed.pathname.startsWith(this.base.pathname) &&
        !parsed.password && !parsed.username ? parsed.href : '';
    } catch { return ''; }
  }

  projectFromUrl(url: string, marker: string) {
    const safe = this.link(url);
    if (!safe) return '';
    const path = new URL(safe).pathname.slice(this.base.pathname.length);
    const at = path.lastIndexOf(marker);
    try { return at === -1 ? '' : decodeURIComponent(path.slice(0, at)); } catch { return ''; }
  }

  normalizeIssue(raw: RawIssue, projectName?: string): Issue {
    const project = projectName || raw.references?.full?.split('#')[0]?.split('/').at(-1) ||
      this.projectFromUrl(raw.web_url, '/-/issues/').split('/').at(-1) || String(raw.project_id);
    return {
      id: raw.id, iid: raw.iid, projectId: raw.project_id, project, title: raw.title, url: this.link(raw.web_url),
      state: raw.state, labels: raw.labels ?? [], assignees: (raw.assignees ?? (raw.assignee ? [raw.assignee] : [])).map(asPerson),
      milestone: raw.milestone ? asMilestone(raw.milestone) : null, dueDate: raw.due_date ?? null,
      createdAt: raw.created_at, updatedAt: raw.updated_at, closedAt: raw.closed_at ?? null,
      confidential: Boolean(raw.confidential),
    };
  }

  user = async () => asPerson(await this.rest<RawPerson>('user'));

  async issue(ref: IssueRef) {
    return this.normalizeIssue(await this.rest<RawIssue>(`projects/${ref.projectId}/issues/${ref.iid}`));
  }

  async personalIssues(options: { all: true }): Promise<Issue[]>;
  async personalIssues(options?: { q?: string; page?: number }): Promise<Page<Issue>>;
  async personalIssues(options: { q?: string; page?: number; all?: boolean } = {}) {
    const iid = options.q?.match(/^#(\d+)$/)?.[1];
    const query: Query = { scope: 'assigned_to_me', state: 'opened', non_archived: false, order_by: 'updated_at', sort: 'desc',
      search: iid ? undefined : options.q || undefined, 'iids[]': iid };
    if (options.all) return (await this.all<RawIssue>('issues', query)).map(raw => this.normalizeIssue(raw));
    const page = await this.page<RawIssue>('issues', query, options.page ?? 1);
    return { ...page, items: page.items.map(raw => this.normalizeIssue(raw)) };
  }

  async todos(state: 'pending' | 'done', action?: string) {
    const result = await this.all<RawTodo>('todos', { state, action });
    return result.flatMap(raw => {
      const title = raw.target?.title ?? raw.target?.name;
      const url = this.link(raw.target_url);
      return title && url ? [{
        id: raw.id, title, url, project: raw.project?.name ?? raw.group?.name ?? 'GitLab',
        author: asPerson(raw.author), action: raw.action_name, state: raw.state, createdAt: raw.created_at,
      } satisfies Todo] : [];
    });
  }

  async personalMerges() {
    const scopes = { created_by_me: 'Authored', assigned_to_me: 'Assigned', reviews_for_me: 'Review requested' };
    const items = new Map<number, MergeRequest>();
    await Promise.all(Object.entries(scopes).map(async ([scope, role]) => {
      for await (const batch of this.batches<RawMerge>('merge_requests', { state: 'opened', scope, order_by: 'updated_at', sort: 'desc', non_archived: false })) {
        for (const raw of batch) {
          const current = items.get(raw.id);
          if (current) { current.roles.push(role); continue; }
          items.set(raw.id, {
            id: raw.id, iid: raw.iid, title: raw.title, draft: raw.draft ?? Boolean(raw.work_in_progress),
            project: raw.references?.full?.split('!')[0].split('/').at(-1) || this.projectFromUrl(raw.web_url, '/-/merge_requests/').split('/').at(-1) || 'GitLab',
            updatedAt: raw.updated_at, url: this.link(raw.web_url), roles: [role],
          });
        }
      }
    }));
    for (const item of items.values()) item.roles.sort();
    return [...items.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id - a.id);
  }

}
