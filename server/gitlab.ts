import type { Dependency, Group, IssueRef, Project } from '../src/model.ts';
import { asMilestone, asPerson, GitLabError, GitLabReader, HttpError } from '../src/gitlab.ts';
import type { RawIssue, RawMilestone, RawPerson } from '../src/gitlab.ts';
import type { Config } from './config.ts';

export { GitLabError } from '../src/gitlab.ts';

export type Credential = { token: string; kind: 'oauth' | 'private' };
type Bearer = Partial<{ access_token: string; refresh_token: string; expires_in: number; scope: string }>;
export type Grant = { access: string; refresh: string; expiresAt: number };
type RawProject = { id: number; name: string; path_with_namespace: string; archived?: boolean; issues_enabled?: boolean; issues_access_level?: string; namespace?: { full_path: string } };
type TokenInfo = { id: number; user_id: number; scopes: string[]; active: boolean; revoked: boolean; access_level?: number };

function retrySeconds(value: string | null) {
  if (!value) return undefined;
  const seconds = Number(value);
  return Number.isFinite(seconds) ? Math.max(0, seconds) : Math.max(0, (Date.parse(value) - Date.now()) / 1000) || undefined;
}

const asProject = ({ id, name, path_with_namespace }: RawProject): Project => ({ id, name, path: path_with_namespace });

const gqlPermission = `query PrismIssuePermissions($path: ID!, $iid: String!) {
  project(fullPath: $path) { issue(iid: $iid) { userPermissions { readIssue updateIssue adminIssue } } }
}`;

export class GitLab extends GitLabReader {
  constructor(readonly cfg: Config, readonly credential?: Credential) {
    super(cfg.gitlabUrl);
  }

  authorization(params: { state: string; challenge: string }) {
    const url = new URL('oauth/authorize', this.base);
    url.search = new URLSearchParams({
      client_id: this.cfg.gitlabClientId, redirect_uri: this.cfg.appUrl + '/api/auth/callback',
      response_type: 'code', scope: 'api', state: params.state,
      code_challenge: params.challenge, code_challenge_method: 'S256',
    }).toString();
    return url.toString();
  }

  async grant(parameters: Record<string, string>): Promise<Grant> {
    const raw = await this.http<Bearer>(new URL('oauth/token', this.base), 'POST', new URLSearchParams({
      ...parameters, client_id: this.cfg.gitlabClientId, client_secret: this.cfg.gitlabClientSecret,
      redirect_uri: this.cfg.appUrl + '/api/auth/callback',
    }), false);
    const { access_token, refresh_token, expires_in } = raw.data;
    if (!access_token || !refresh_token || !expires_in) throw new HttpError(502, 'GitLab returned an incomplete authorization.');
    return { access: access_token, refresh: refresh_token, expiresAt: Date.now() + expires_in * 1000 };
  }

  protected async http<T>(url: URL, method = 'GET', body?: unknown, authenticated = true) {
    const headers: Record<string, string> = { Accept: 'application/json' };
    if (authenticated && this.credential) {
      if (this.credential.kind === 'oauth') headers.Authorization = `Bearer ${this.credential.token}`;
      else headers['PRIVATE-TOKEN'] = this.credential.token;
    }
    if (body !== undefined && !(body instanceof URLSearchParams)) headers['Content-Type'] = 'application/json';
    let response: Response;
    try {
      response = await fetch(url, {
        method, headers, redirect: 'error', signal: AbortSignal.timeout(20_000),
        body: body instanceof URLSearchParams ? body : body === undefined ? undefined : JSON.stringify(body),
      });
    } catch { throw new GitLabError(503); }
    if (!response.ok) {
      await response.body?.cancel();
      throw new GitLabError(response.status, retrySeconds(response.headers.get('retry-after')));
    }
    try {
      return { data: response.status === 204 ? undefined as T : await response.json() as T, response };
    } catch { throw new GitLabError(502); }
  }

  tokenInfo = () => this.rest<TokenInfo>('personal_access_tokens/self');
  groupToken = (group: number, token: number) => this.rest<TokenInfo>(`groups/${group}/access_tokens/${token}`);

  async group(id: number): Promise<Pick<Group, 'id' | 'name' | 'path'>> {
    const group = await this.rest<{ id: number; name: string; full_path: string }>(`groups/${id}`);
    return { id: group.id, name: group.name, path: group.full_path };
  }

  async isOwner(group: number, user: number) {
    try {
      const value = await this.rest<{ access_level: number }>(`groups/${group}/members/all/${user}`);
      return value.access_level === 50;
    } catch (error) {
      if (error instanceof GitLabError && [403, 404].includes(error.status)) return false;
      throw error;
    }
  }

  async projects(group: Pick<Group, 'id' | 'path'>): Promise<Project[]> {
    const raw = await this.all<RawProject>(`groups/${group.id}/projects`, { include_subgroups: true, with_shared: false, archived: false, with_issues_enabled: true });
    return raw.filter(project => !project.archived && project.issues_enabled !== false && project.issues_access_level !== 'disabled' &&
      project.path_with_namespace.startsWith(group.path + '/')).map(asProject);
  }

  async fullAccessProjects(projects: Project[]): Promise<number[]> {
    const ids = new Set(projects.map(project => project.id));
    if (!ids.size) return [];
    const result: number[] = [];
    for await (const batch of this.batches<RawProject>('projects', { min_access_level: 15, archived: false, order_by: 'id', sort: 'asc' }, true)) {
      for (const project of batch) if (ids.has(project.id) && project.issues_enabled !== false && project.issues_access_level !== 'disabled') result.push(project.id);
    }
    return result;
  }

  async issuePermissions(project: Project, iid: number) {
    const result = await this.http<{
      data?: { project?: { issue?: { userPermissions: { readIssue: boolean; updateIssue: boolean; adminIssue: boolean } } } };
      errors?: object[];
    }>(new URL('api/graphql', this.base), 'POST', { query: gqlPermission, variables: { path: project.path, iid: String(iid) } });
    if (result.data.errors?.length) throw new HttpError(502, 'GitLab could not check issue permissions.');
    return result.data.data?.project?.issue?.userPermissions;
  }

  async *projectIssues(project: Project, options: { after?: string; before?: string; state?: 'opened' | 'closed' } = {}) {
    for await (const batch of this.batches<RawIssue>(`projects/${project.id}/issues`, {
      scope: 'all', issue_type: 'issue', order_by: 'created_at', sort: 'asc',
      updated_after: options.after, updated_before: options.before, state: options.state,
    }, true)) yield batch.map(raw => ({ issue: this.normalizeIssue(raw, project.name), moved: Boolean(raw.moved_to_id) }));
  }

  async *groupIssues(group: number, projects: Project[], after: string, before: string) {
    const byId = new Map(projects.map(project => [project.id, project]));
    for await (const batch of this.batches<RawIssue>(`groups/${group}/issues`, { scope: 'all', issue_type: 'issue', order_by: 'updated_at', sort: 'asc', updated_after: after, updated_before: before })) {
      yield batch.filter(raw => byId.has(raw.project_id)).map(raw => ({ issue: this.normalizeIssue(raw, byId.get(raw.project_id)?.name), moved: Boolean(raw.moved_to_id) }));
    }
  }

  async assignees(project: number) {
    return (await this.all<RawPerson>(`projects/${project}/users`)).filter(user => user.state !== 'blocked').map(asPerson);
  }

  async milestones(project: number) {
    return (await this.all<RawMilestone>(`projects/${project}/milestones`, { include_ancestors: true })).map(asMilestone);
  }

  async updateIssue(ref: IssueRef, fields: { assignee_ids?: number[]; milestone_id?: number }) {
    const result = await this.rest<RawIssue>(`projects/${ref.projectId}/issues/${ref.iid}`, {}, 'PUT', fields);
    return this.normalizeIssue(result);
  }

  async links(ref: IssueRef): Promise<Dependency[]> {
    const links = await this.all<RawIssue & { link_type: string }>(`projects/${ref.projectId}/issues/${ref.iid}/links`);
    return links.map(link => ({
      issue: this.normalizeIssue(link), local: false,
      kind: link.link_type === 'blocks' ? 'blocks' : link.link_type === 'is_blocked_by' ? 'blocked_by' : 'related',
    }));
  }

  async glqlRefs(groupPath: string, type: 'Issue' | 'MergeRequest', firstPage = false) {
    const query = `fields: id,title\nlimit: ${firstPage ? 25 : 100}\nsort: updated desc\nquery: type = ${type} AND group = ${JSON.stringify(groupPath)} AND state = opened`;
    const items: { id: number; iid: number; path: string; title: string; url: string }[] = [];
    let total: number | null = null;
    let hasMore = false;
    let after: string | undefined;
    const seen = new Set<string>();
    do {
      type GlqlResponse = { data?: { count?: number; nodes?: { id: string; iid: string; title: string; webUrl: string }[]; pageInfo?: { hasNextPage: boolean; endCursor: string } }; error?: string };
      const result = (await this.http<GlqlResponse>(this.url('glql'), 'POST', { glql_yaml: query, after })).data;
      if (result.error || !result.data?.nodes || !result.data.pageInfo) throw new HttpError(502, 'GitLab GLQL returned an invalid response.');
      for (const node of result.data.nodes) {
        const id = Number(node.id.split('/').at(-1));
        const iid = Number(node.iid);
        const path = this.workProjectPath(node.webUrl, type);
        if (!id || !iid || !path || !node.title) throw new HttpError(502, 'GitLab GLQL returned an incomplete item.');
        items.push({ id, iid, path, title: node.title, url: this.link(node.webUrl) });
      }
      const info = result.data.pageInfo;
      total = result.data.count ?? total;
      hasMore = info.hasNextPage;
      if (firstPage) break;
      after = info.hasNextPage ? info.endCursor : undefined;
      if (after) {
        if (seen.has(after)) throw new HttpError(502, 'GitLab GLQL returned an invalid cursor.');
        seen.add(after);
      }
    } while (after);
    return { items, total, hasMore };
  }

  async groupOpenPage(group: number, projects: Project[], options: { page?: number; q?: string } = {}) {
    const byId = new Map(projects.map(project => [project.id, project.name]));
    const response = await this.page<RawIssue>(`groups/${group}/issues`, {
      scope: 'all', issue_type: 'issue', state: 'opened', order_by: 'updated_at', sort: 'desc', search: options.q,
    }, options.page ?? 1);
    const items = response.items.filter(raw => byId.has(raw.project_id) && !raw.moved_to_id);
    return {
      ...response, total: items.length === response.items.length ? response.total : null,
      items: items.map(raw => this.normalizeIssue(raw, byId.get(raw.project_id))),
    };
  }

  private workProjectPath(url: string, type: 'Issue' | 'MergeRequest') {
    if (type === 'MergeRequest') return this.projectFromUrl(url, '/-/merge_requests/');
    return this.projectFromUrl(url, '/-/work_items/') || this.projectFromUrl(url, '/-/issues/');
  }

  async groupOpenRefs(group: number, type: 'Issue' | 'MergeRequest') {
    const path = `groups/${group}/${type === 'Issue' ? 'issues' : 'merge_requests'}`;
    const rows = await this.all<{ iid: number; web_url: string }>(path, { scope: 'all', state: 'opened', issue_type: type === 'Issue' ? 'issue' : undefined });
    return rows.map(row => `${this.workProjectPath(row.web_url, type)}:${row.iid}`).sort();
  }

  async matchedIssues(project: Project, iids: number[]) {
    if (!iids.length) return [];
    const query = new URLSearchParams({ scope: 'all', state: 'opened', per_page: '100' });
    for (const iid of iids) query.append('iids[]', String(iid));
    const url = this.url(`projects/${project.id}/issues`);
    url.search = query.toString();
    const { data } = await this.http<RawIssue[]>(url);
    return data.filter(raw => !raw.moved_to_id).map(raw => this.normalizeIssue(raw, project.name));
  }
}

export const glKey = (item: Pick<IssueRef, 'iid'> & { path: string }) => `${item.path}:${item.iid}`;
