import { commentsFrom } from './comment-inbox.ts';
import { mapLimit } from './concurrency.ts';
import type { DirectCache } from './direct-cache.ts';
import { GitLabError, HttpError } from './gitlab.ts';
import type { GitLabReader } from './gitlab.ts';
import { activityKey } from './model.ts';
import type { Todo, WorkRef } from './model.ts';

const interval = 30_000;
const overlap = 120_000;
const day = 86_400_000;
const historyLimit = 5_000;
const targetKey = (ref: WorkRef) => `${ref.kind}:${ref.projectId}:${ref.iid}`;
const newest = (a: Todo, b: Todo) => b.createdAt.localeCompare(a.createdAt) || b.id - a.id;

function combine(todos: Todo[], comments: Todo[], issues: Todo[]) {
  const discussion = new Map(comments.map(comment => [activityKey(comment), comment]));
  const nativeNotes = new Set<string>();
  const items = todos.map<Todo>(todo => {
    const key = activityKey(todo);
    nativeNotes.add(key);
    const action = discussion.get(key)?.action;
    return action === 'commented' || action === 'comment_reply' ? { ...todo, commentAction: action } : todo;
  });
  return [...items, ...comments.filter(comment => !nativeNotes.has(activityKey(comment))), ...issues].sort(newest);
}

type WorkKind = WorkRef['kind'];
export type FollowedIssueProjects = Record<number, { since: number; path: string }>;
type ProjectActivity = { since: number; checkedAt: number; items: Todo[] };
type StoredActivity = {
  format: 'activity-v1'; todos: Todo[]; todosAt?: number; reconciledAt?: number;
  comments: Partial<Record<WorkKind, Todo[]>>; commentsAt: Partial<Record<WorkKind, number>>;
  newIssues: Record<number, ProjectActivity>;
};
const sourceNames = { todos: 'To-dos', issue: 'Issue discussions', merge_request: 'Merge request discussions' };
type Source = keyof typeof sourceNames | number;
export type ActivitySnapshot = { data?: Todo[]; loading: boolean; updatedAt?: string; error?: string };
type Listener = (snapshot: ActivitySnapshot) => void;
const empty = (): StoredActivity => ({ format: 'activity-v1', todos: [], comments: {}, commentsAt: {}, newIssues: {} });
const message = (error: unknown) => error instanceof Error ? error.message : 'GitLab could not synchronize activity.';

export class DesktopActivity {
  private state = empty();
  private data?: Todo[];
  private loaded?: Promise<void>;
  private preview?: Todo[];
  private timer?: ReturnType<typeof setInterval>;
  private stopped = false;
  private storageError?: string;
  private writes = Promise.resolve();
  private readonly listeners = new Set<Listener>();
  private readonly active = new Map<Source, Promise<void>>();
  private readonly errors = new Map<Source, string>();
  private readonly retry = new Map<Source, { after: number; rateLimited: boolean }>();
  private follows: FollowedIssueProjects = {};
  private readonly checkedProjects = new Set<number>();
  private epoch = 0;

  constructor(private readonly reader: GitLabReader, private readonly viewer: number, private readonly cache?: DirectCache) {}

  observe(listener: Listener, follows = this.follows) {
    const previous = this.follows;
    this.follows = follows;
    for (const id of Object.keys(previous).map(Number)) {
      if (previous[id].since === follows[id]?.since) continue;
      this.active.delete(id);
      this.retry.delete(id);
      this.errors.delete(id);
      this.checkedProjects.delete(id);
    }
    if (this.data) {
      const state = this.state;
      this.update({});
      if (Object.keys(state.newIssues).length > Object.keys(this.state.newIssues).length) this.save(this.state, this.epoch);
    }
    this.listeners.add(listener);
    this.emit();
    if (!this.timer) {
      this.timer = setInterval(() => void this.refresh(), interval);
      void this.refresh();
    }
    return () => {
      this.listeners.delete(listener);
      if (!this.listeners.size) { clearInterval(this.timer); this.timer = undefined; }
    };
  }

  stop() {
    this.stopped = true;
    clearInterval(this.timer);
    this.listeners.clear();
  }

  async items() {
    if (!this.data) await this.refresh();
    if (!this.data && this.errors.size) throw new Error(this.errors.values().next().value);
    return this.data ?? [];
  }

  private emit() {
    const last = Math.max(this.state.todosAt ?? 0, ...Object.values(this.state.commentsAt),
      ...Object.values(this.state.newIssues).map(project => project.checkedAt));
    const snapshot: ActivitySnapshot = {
      data: this.data,
      loading: !this.loaded || this.active.size > 0 || !this.data && !this.errors.size,
      updatedAt: last ? new Date(last).toISOString() : undefined,
      error: this.errors.values().next().value ?? this.storageError,
    };
    for (const listener of this.listeners) listener(snapshot);
  }

  private update(patch: Partial<StoredActivity>) {
    const newIssues = Object.fromEntries(Object.entries({ ...this.state.newIssues, ...patch.newIssues })
      .filter(([id, project]) => this.follows[Number(id)]?.since === project.since));
    this.state = { ...this.state, ...patch, comments: { ...this.state.comments, ...patch.comments },
      commentsAt: { ...this.state.commentsAt, ...patch.commentsAt }, newIssues };
    this.rebuild();
  }

  private rebuild() {
    const newIssues = Object.entries(this.state.newIssues)
      .flatMap(([id, project]) => this.checkedProjects.has(Number(id)) ? project.items : []);
    this.data = combine(this.preview ?? this.state.todos, Object.values(this.state.comments).flat(), newIssues);
  }

  async refresh(manual = false) {
    this.loaded ??= (async () => {
      const cached = await this.cache?.read<StoredActivity>('activity', 0).catch(() => undefined);
      if (cached?.format === 'activity-v1' && Array.isArray(cached.todos) && cached.comments && cached.commentsAt) this.update(cached);
    })();
    await this.loaded;
    if (this.stopped) return;
    const now = Date.now();
    const epoch = this.epoch;
    await Promise.all([
      this.run('todos', now, manual, () => this.collectTodos(now)),
      this.run('issue', now, manual, () => this.collectComments('issue', now)),
      this.run('merge_request', now, manual, () => this.collectComments('merge_request', now)),
      mapLimit(Object.keys(this.follows).map(Number), 2, async id => {
        const follow = this.follows[id];
        if (follow && !this.stopped && this.epoch === epoch && Number.isSafeInteger(id) && id > 0 && follow.since > 0 && follow.since <= now) {
          await this.run(id, now, manual, () => this.collectNewIssues(id, follow, now));
        }
      }),
    ]);
  }

  private run(source: Source, now: number, manual: boolean, collect: () => Promise<Partial<StoredActivity>>) {
    const active = this.active.get(source);
    const retry = this.retry.get(source);
    if (active || retry && retry.after > now && (!manual || retry.rateLimited)) return active;
    const epoch = this.epoch;
    const follow = typeof source === 'number' ? this.follows[source] : undefined;
    const current = () => !this.stopped && epoch === this.epoch && (typeof source !== 'number' || this.follows[source] === follow);
    const pending = Promise.resolve().then(collect).then(patch => {
      if (!current()) return;
      this.errors.delete(source);
      this.retry.delete(source);
      if (source === 'todos') this.preview = undefined;
      if (typeof source === 'number') this.checkedProjects.add(source);
      this.update(patch);
      this.save(this.state, epoch);
    }).catch(error => {
      if (!current()) return;
      if (error instanceof HttpError && error.status === 401) {
        this.epoch++;
        this.checkedProjects.clear();
        this.preview = undefined;
        this.state = empty();
        this.data = undefined;
        this.save(undefined, this.epoch);
      } else if (typeof source === 'number' && follow && error instanceof HttpError && [403, 404].includes(error.status)) {
        this.checkedProjects.delete(source);
        this.update({ newIssues: { [source]: { since: follow.since, checkedAt: follow.since, items: [] } } });
        this.save(this.state, epoch);
      }
      const seconds = error instanceof GitLabError ? error.retryAfter ?? 30 : 30;
      this.retry.set(source, { after: Date.now() + seconds * 1000, rateLimited: error instanceof HttpError && error.status === 429 });
      this.errors.set(source, `${typeof source === 'number' ? 'New issues in ' + follow?.path : sourceNames[source]}: ${message(error)}`);
    }).finally(() => {
      if (this.active.get(source) === pending) this.active.delete(source);
      this.emit();
    });
    this.active.set(source, pending);
    this.emit();
    return pending;
  }

  private save(state: StoredActivity | undefined, epoch: number) {
    const cache = this.cache;
    if (!cache) return;
    this.writes = this.writes.then(async () => {
      if (this.stopped || this.epoch !== epoch) return;
      if (!state) await cache.remove('activity', 0);
      else if (state === this.state) {
        await cache.write('activity', 0, state);
        if (this.storageError) { this.storageError = undefined; this.emit(); }
      }
    }).catch(error => {
      if (this.stopped || this.epoch !== epoch) return;
      this.storageError = message(error);
      this.emit();
    });
  }

  private async collectTodos(now: number): Promise<Partial<StoredActivity>> {
    const { todos, todosAt, reconciledAt } = this.state;
    const epoch = this.epoch;
    const pending = await this.reader.todos('pending');
    if (this.stopped || epoch !== this.epoch) return {};
    const pendingIds = new Set(pending.map(item => item.id));
    let since = (todosAt ?? 0) - overlap;
    // A long-standing pending To-do can be completed well after its creation date.
    for (const todo of todos) {
      if (todo.state === 'pending' && !pendingIds.has(todo.id)) since = Math.min(since, Date.parse(todo.createdAt));
    }
    const full = !reconciledAt || now - reconciledAt >= day;
    if (!todosAt) {
      this.preview = pending;
      this.rebuild();
      this.emit();
    }
    const done = full ? await this.reader.todos('done') : await this.reader.desktopTodos(Math.max(0, since), ['done']);
    const history = new Map(full ? [] : todos.filter(todo => todo.state === 'done').map(todo => [todo.id, todo]));
    for (const todo of done) {
      if (todo.title && todo.url) history.set(todo.id, todo);
      else history.delete(todo.id);
    }
    for (const id of pendingIds) history.delete(id);
    return { todos: [...pending, ...history.values()],
      todosAt: now, reconciledAt: full ? now : reconciledAt };
  }

  private async collectNewIssues(id: number, follow: FollowedIssueProjects[number], now: number): Promise<Partial<StoredActivity>> {
    const previous = this.state.newIssues[id];
    const since = Math.max(follow.since, (previous?.checkedAt ?? follow.since) - overlap);
    const items = new Map((previous?.items ?? []).filter(item => Date.parse(item.createdAt) < since).map(item => [item.id, item]));
    for await (const batch of this.reader.projectIssueActivity(id, follow.path, since, now)) {
      if (this.stopped || this.follows[id] !== follow) return {};
      for (const item of batch) items.set(item.id, item);
    }
    return { newIssues: { [id]: { since: follow.since, checkedAt: now, items: [...items.values()].sort(newest).slice(0, historyLimit) } } };
  }

  private async collectComments(kind: WorkKind, now: number): Promise<Partial<StoredActivity>> {
    const since = (this.state.commentsAt[kind] ?? now - day) - overlap;
    const after = new Date(since).toISOString();
    const before = new Date(now).toISOString();
    const changed = new Map<string, { items: Todo[]; notes: Set<number> } | null>();
    for await (const batch of this.reader.commentTargets(kind, this.viewer, after, before, true)) {
      if (this.stopped) return {};
      await mapLimit(batch, 2, async target => {
        const key = targetKey(target.ref);
        if (changed.has(key)) return;
        try {
          const follows = target.hasNotes !== false && (target.participant || target.subscribed ||
            await this.reader.hasParticipant(target.ref, this.viewer) ||
            (target.subscribed === undefined && await this.reader.workSubscribed(target.ref)));
          if (!follows) { changed.set(key, null); return; }
          const discussions = await this.reader.discussions(target.ref);
          const notes = new Set(discussions.flatMap(discussion => discussion.notes.filter(note => !note.system).map(note => note.id)));
          changed.set(key, { notes, items: commentsFrom(target, discussions, this.viewer, since).map(entry => entry.todo) });
        } catch (error) {
          if (error instanceof HttpError && [403, 404].includes(error.status)) changed.set(key, null);
          else throw error;
        }
      });
    }
    const retained = (this.state.comments[kind] ?? []).filter(todo => {
      if (!todo.ref) return false;
      const updates = changed.get(targetKey(todo.ref));
      return updates === undefined || todo.noteId !== undefined && Boolean(updates?.notes.has(todo.noteId)) && Date.parse(todo.createdAt) < since;
    });
    const items = [...retained, ...[...changed.values()].flatMap(update => update?.items ?? [])];
    return { comments: { [kind]: items.sort(newest).slice(0, historyLimit) }, commentsAt: { [kind]: now } };
  }
}
