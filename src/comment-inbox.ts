import { mapLimit } from './concurrency.ts';
import { GitLabError, HttpError } from './gitlab.ts';
import type { CommentTarget, GitLabReader } from './gitlab.ts';
import { todoPage } from './model.ts';
import type { Discussion, Todo, WorkRef } from './model.ts';
import { Recent } from './recent.ts';

const lookback = 24 * 60 * 60_000;
const overlap = 120_000;
const refreshInterval = 25_000;
const missing = (error: unknown) => error instanceof HttpError && [403, 404].includes(error.status);
const workKey = (ref: WorkRef) => `${ref.kind}:${ref.projectId}:${ref.iid}`;

type Comment = { todo: Todo & { ref: WorkRef; noteId: number }; thread: string; checked: number };
type Target = { updatedAt: string; comments: Comment[] };

export function commentsFrom(target: CommentTarget, discussions: Discussion[], viewer: number, since: number): Comment[] {
  return discussions.flatMap(({ id, notes }) => {
    let followingOwnComment = false;
    return [...notes].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt) || a.id - b.id).flatMap(note => {
      if (!note.author || note.system) return [];
      if (note.author.id === viewer) { followingOwnComment = true; return []; }
      if (!(Date.parse(note.createdAt) >= since) || !Number.isSafeInteger(note.id) || note.id <= 0) return [];
      const url = new URL(target.url);
      url.hash = `note_${note.id}`;
      return [{ thread: id, checked: Date.now(), todo: {
        id: -note.id, noteId: note.id, ref: target.ref, title: target.title, project: target.project,
        author: note.author, action: followingOwnComment ? 'comment_reply' : 'commented', state: 'pending',
        url: url.href, createdAt: note.createdAt,
      } } satisfies Comment];
    });
  });
}

export class CommentInbox {
  private readonly targets = new Map<string, Target>();
  private readonly threads = new Recent<Discussion>(refreshInterval, 500);
  private readonly completed = new Recent<Todo[]>(refreshInterval);
  private cursor = 0;
  private next = 0;
  private running = false;
  private active = true;

  get hasComments() {
    for (const target of this.targets.values()) if (target.comments.length) return true;
    return false;
  }

  stop() { this.active = false; this.targets.clear(); this.threads.clear(); this.completed.clear(); }

  refresh(reader: GitLabReader, viewer: number) {
    const now = Date.now();
    if (!this.active || this.running || now < this.next) return;
    this.running = true;
    this.next = now + refreshInterval;
    const oldest = now - lookback;
    const start = Math.max(oldest, this.cursor - overlap);
    for (const [key, value] of this.targets) {
      if (Date.parse(value.updatedAt) < (value.comments.length ? oldest : start)) this.targets.delete(key);
    }
    const after = new Date(start).toISOString();
    const before = new Date(now).toISOString();
    const scan = async (kind: WorkRef['kind']) => {
      for await (const batch of reader.commentTargets(kind, viewer, after, before)) {
        if (!this.active) return;
        await mapLimit(batch, 2, async target => {
          const key = workKey(target.ref);
          if (!this.active || this.targets.get(key)?.updatedAt === target.updatedAt) return;
          let comments: Comment[] = [];
          try {
            if ((target.participant || await reader.hasParticipant(target.ref, viewer)) && this.active) {
              comments = commentsFrom(target, await reader.discussions(target.ref), viewer, oldest);
            }
          } catch (error) { if (!missing(error)) throw error; }
          if (this.active) this.targets.set(key, { updatedAt: target.updatedAt, comments });
        });
      }
    };
    return Promise.allSettled([scan('issue'), scan('merge_request')]).then(results => {
      if (results.every(result => result.status === 'fulfilled')) this.cursor = now;
      for (const result of results) if (result.status === 'rejected' && result.reason instanceof GitLabError && result.reason.status === 429) {
        this.next = Math.max(this.next, Date.now() + (result.reason.retryAfter ?? 30) * 1000);
      }
    }).finally(() => { this.running = false; });
  }

  async page(reader: GitLabReader, native: Todo[], page: number, query: string, nativeIncludesDone = false) {
    const oldest = Date.now() - lookback;
    const done = nativeIncludesDone ? [] : await this.completed.get('recent', () => reader.desktopTodos(oldest, ['done'])).catch(() => undefined);
    if (!this.active || !done) return todoPage(native, page, false, query);
    const known = new Set([...native, ...done].map(todo => todo.noteId));
    const comments = new Map<number, Comment>();
    for (const target of this.targets.values()) for (const comment of target.comments) {
      if (!known.has(comment.todo.noteId) && Date.parse(comment.todo.createdAt) >= oldest) comments.set(comment.todo.id, comment);
    }
    const data = todoPage([...native, ...Array.from(comments.values(), entry => entry.todo)]
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.id - a.id), page, false, query);
    const allowed = await mapLimit(data.items, 4, async todo => {
      const comment = comments.get(todo.id);
      if (!comment || Date.now() - comment.checked < refreshInterval) return true;
      const { ref, noteId } = comment.todo;
      const thread = comment.thread;
      try {
        const current = await this.threads.get(`${workKey(ref)}:${thread}`, () => reader.discussion(ref, thread));
        return current.notes.some(note => note.id === noteId && !note.system);
      } catch { return false; }
    });
    return { ...data, items: data.items.filter((_, index) => allowed[index]) };
  }
}
