import { GitLabError, GitLabReader, HttpError } from '../src/gitlab.ts';
import type { CherryPickResult, CherryPickTarget, IssueRef, WorkRef } from '../src/model.ts';
import type { Config } from './config.ts';
import { ganttArchiveLimit } from '../src/workspace-integrations.ts';
import { cherryPickCommit } from './cherry-pick.ts';

export type { SearchItem } from '../src/gitlab.ts';
export { GitLabError } from '../src/gitlab.ts';

export type Credential = { token: string; kind: 'oauth' | 'private' };

export async function limitedBody(response: Response, limit: number) {
  if (Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel();
    throw new HttpError(502, 'The response is too large.');
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  if (response.body) for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > limit) throw new HttpError(502, 'The response is too large.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, size);
}
type Bearer = Partial<{ access_token: string; refresh_token: string; expires_in: number; scope: string }>;
export type Grant = { access: string; refresh: string; expiresAt: number };
type TokenInfo = { id: number; user_id: number; scopes: string[]; active: boolean; revoked: boolean; access_level?: number };

function retrySeconds(value: string | null) {
  if (!value) return undefined;
  const seconds = Number(value);
  return Number.isFinite(seconds) ? Math.max(0, seconds) : Math.max(0, (Date.parse(value) - Date.now()) / 1000) || undefined;
}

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

  protected override async ganttArchive(target: URL) {
    const headers: Record<string, string> = { Accept: 'application/octet-stream' };
    if (this.credential?.kind === 'oauth') headers.Authorization = `Bearer ${this.credential.token}`;
    else if (this.credential) headers['PRIVATE-TOKEN'] = this.credential.token;
    let response: Response;
    try { response = await fetch(target, { headers, redirect: 'error', signal: AbortSignal.timeout(25_000) }); }
    catch { throw new GitLabError(503); }
    if (!response.ok) {
      await response.body?.cancel();
      throw new GitLabError(response.status, retrySeconds(response.headers.get('retry-after')));
    }
    return { archive: (await limitedBody(response, ganttArchiveLimit)).toString('base64') };
  }

  async cherryPickMerge(ref: WorkRef, target: CherryPickTarget): Promise<CherryPickResult> {
    const token = this.credential?.token;
    if (!token) throw new HttpError(401, 'Sign in with GitLab to continue.');
    const work = await this.workDetail(ref);
    if (!work.mergeCommit) throw new HttpError(422, 'This merge request has no merge commit to cherry-pick.');
    if (ref.projectId === target.projectId) throw new HttpError(422, 'Choose a different target project.');
    const project = (id: number) => this.rest<{ http_url_to_repo: string; web_url: string }>(`projects/${id}`);
    const [source, destination, person] = await Promise.all([project(ref.projectId), project(target.projectId),
      this.rest<{ name: string; commit_email?: string; email?: string }>('user')]);
    const repository = (value: string) => {
      const link = this.link(value);
      const url = link ? new URL(link) : undefined;
      if (!url || !url.pathname.toLowerCase().endsWith('.git') || url.search || url.hash) {
        throw new HttpError(422, 'The project has no usable Git URL on this GitLab instance.');
      }
      return link;
    };
    const email = person.commit_email || person.email;
    if (!email) throw new HttpError(422, 'Set a commit email in your GitLab profile and try again.');
    const sha = await cherryPickCommit({ source: repository(source.http_url_to_repo), target: repository(destination.http_url_to_repo),
      sha: work.mergeCommit, branch: target.branch, token, name: person.name, email });
    const url = this.link(destination.web_url);
    return { sha, url: url ? `${url.replace(/\/$/, '')}/-/commit/${sha}` : '' };
  }

  tokenInfo = () => this.rest<TokenInfo>('personal_access_tokens/self');
  groupToken = (group: number, token: number) => this.rest<TokenInfo>(`groups/${group}/access_tokens/${token}`);
}

export const glKey = (item: Pick<IssueRef, 'iid'> & { path: string }) => `${item.path}:${item.iid}`;
