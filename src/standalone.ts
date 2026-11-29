import { invoke } from '@tauri-apps/api/core';
import { GitLabError, GitLabReader, HttpError } from './gitlab.ts';
import type { Issue, IssueDetail, IssueRef, MergeRequest, Todo, Viewer } from './model.ts';
import { isMention, pageOf, personalOverview } from './model.ts';
import { Recent } from './recent.ts';

type DirectInfo = { gitlabUrl: string | null; persisted: boolean; writable: boolean; generation: number; oauth?: boolean };
type DirectResponse = { status: number; headers: [string, string][]; body: unknown };

class DirectReader extends GitLabReader {
  private readonly issues = new Recent<Issue[]>(25_000);
  private readonly mergeList = new Recent<MergeRequest[]>(25_000);
  private readonly todoLists = new Recent<Todo[]>(25_000);

  constructor(readonly info: DirectInfo) { super(info.gitlabUrl!); }

  protected async http<T>(url: URL, method = 'GET', body?: unknown) {
    const response = await invoke<DirectResponse>('prism_direct_request', { url: url.href, method, body, generation: this.info.generation });
    if (response.status >= 400) throw new GitLabError(response.status);
    if (response.status < 200 || response.status >= 300) throw new GitLabError(502);
    return { data: response.body as T, response: { headers: new Headers(response.headers) } };
  }

  async overview(refresh: boolean) {
    if (refresh) {
      this.issues.clear();
      this.todoLists.clear();
      this.mergeList.clear();
    }
    const [issues, todos, merges] = await Promise.all([this.assigned(), this.myTodos('pending'), this.myMerges()]);
    return personalOverview(issues, todos, merges);
  }

  assigned() { return this.issues.get('assigned', () => this.personalIssues({ all: true })); }
  myMerges() { return this.mergeList.get('open', () => this.personalMerges()); }
  myTodos(state: 'pending' | 'done') { return this.todoLists.get(state, () => this.todos(state)); }
}

let active: Promise<{ info: DirectInfo; reader?: DirectReader }> | undefined;
const connection = (info: DirectInfo) => ({ info, reader: info.gitlabUrl ? new DirectReader(info) : undefined });
function getConnection() {
  active ??= invoke<DirectInfo>('prism_direct_info').then(connection).catch(error => { active = undefined; throw error; });
  return active;
}

async function reader() {
  const { reader } = await getConnection();
  if (!reader) throw new HttpError(401, 'Connect a GitLab account to continue.');
  return reader;
}

export const standalone = {
  async viewer(): Promise<Viewer> {
    const { info, reader } = await getConnection();
    const value = { user: null, groups: [], personalToken: false, gitlabUrl: info.gitlabUrl, direct: { persisted: info.persisted, writable: info.writable, oauth: info.oauth } };
    if (!reader) return value;
    try { return { ...value, user: await reader.user() }; }
    catch (error) {
      if (error instanceof HttpError && [401, 403].includes(error.status)) {
        active = Promise.resolve(connection(info));
        return value;
      }
      throw error;
    }
  },

  async connect(url: string, token: string) {
    const info = await invoke<DirectInfo>('prism_direct_connect', { url, token });
    active = Promise.resolve(connection(info));
  },

  async connectOauth(url: string, clientId: string) {
    const info = await invoke<DirectInfo>('prism_direct_oauth', { url, clientId });
    active = Promise.resolve(connection(info));
  },

  async cancelOauth() { await invoke('prism_direct_cancel_oauth'); },

  async logout() {
    await invoke('prism_direct_disconnect');
    active = undefined;
  },

  async personal(refresh: boolean) { return (await reader()).overview(refresh); },
  async personalIssues(page: number, q: string) {
    const client = await reader();
    return q ? client.personalIssues({ page, q }) : pageOf(await client.assigned(), page);
  },
  async todos(view: 'mentions' | 'inbox', state: 'pending' | 'done', page: number) {
    const items = await (await reader()).myTodos(state);
    return pageOf(view === 'mentions' ? items.filter(isMention) : items, page);
  },
  async merges(page: number) { return pageOf(await (await reader()).myMerges(), page); },
  async detail(ref: IssueRef): Promise<IssueDetail> {
    return { issue: await (await reader()).issue(ref), editable: false, assignees: [], milestones: [] };
  },
};
