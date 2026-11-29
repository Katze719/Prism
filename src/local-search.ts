import { mapLimit } from './concurrency.ts';
import { epicMetadata } from './epics.ts';
import { GitLabError, GitLabReader } from './gitlab.ts';
import type { SearchItem } from './gitlab.ts';
import type { Discussion, Project, SearchHit, SearchKind, SearchPage, SearchParent, WorkRef } from './model.ts';
import { matchSearchTerms, normalizeSearchText, searchReference, searchSnippet, searchTerms } from './search.ts';

const minute = 60_000;
const refreshAfter = 2 * minute;
const reconcileAfter = 60 * minute;
const pageSize = 20;
const parents = ['issue', 'merge_request'] as const;
const denied = (error: unknown) => error instanceof GitLabError && [403, 404].includes(error.status);
const parentKey = (ref: WorkRef) => `${ref.kind}:${ref.projectId}:${ref.iid}`;
const kindOf = (parent: SearchParent, raw: SearchItem) => parent === 'issue' && epicMetadata(raw.description) ? 'epic' : parent;
const contentOf = (raw: SearchItem) => normalizeSearchText(`${raw.title} ${raw.description ?? ''}`);

type IndexedDocument = {
  parent: SearchParent; iid: number; kind: SearchKind; noteId: number | null; thread?: string;
  title: string; content: string; terms: string[]; updated: string;
};
type ProjectIndex = { updated: number; reconciled: number; items: Map<string, IndexedDocument[]> };

export class LocalSearch {
  private readonly indexes = new Map<number, ProjectIndex>();
  private running?: Promise<void>;
  private forceNext = false;
  private readonly dirty = new Set<number>();
  private active = true;
  private retryAt = 0;
  private failed = false;

  constructor(private readonly client: GitLabReader, private readonly listProjects: () => Promise<Project[]>) {}

  stop() { this.active = false; this.indexes.clear(); }
  invalidate(project: number) { this.dirty.add(project); }

  async refresh() {
    this.schedule(await this.listProjects(), true);
  }

  async find(query: string, kind: SearchKind | undefined, page: number): Promise<SearchPage> {
    const projects = await this.listProjects();
    this.schedule(projects, false);
    const reference = searchReference(query);
    const terms = searchTerms(query);
    const phrase = normalizeSearchText(query);
    const indexedProjects = projects.filter(project => this.indexes.has(project.id)).length;
    const state = this.running ? 'indexing' : this.failed || indexedProjects !== projects.length ? 'partial' : 'ready';
    const candidates = projects.flatMap(project => [...(this.indexes.get(project.id)?.items.values() ?? [])].flat()
      .flatMap(doc => {
        if (kind && kind !== doc.kind) return [];
        if (reference ? doc.noteId !== null || doc.parent !== reference.parent || doc.iid !== reference.iid
          : !terms.length || !matchSearchTerms(doc.terms, terms)) return [];
        const rank = doc.title.includes(phrase) ? 3 : doc.content.includes(phrase) ? 2 :
          matchSearchTerms(searchTerms(doc.title), terms) ? 1 : 0;
        return [{ project, doc, rank }];
      })).sort((a, b) => b.rank - a.rank || b.doc.updated.localeCompare(a.doc.updated) ||
        a.project.id - b.project.id || a.doc.iid - b.doc.iid || (a.doc.noteId ?? 0) - (b.doc.noteId ?? 0));
    const offset = (page - 1) * pageSize;
    const work = new Map<string, Promise<SearchItem>>();
    const threads = new Map<string, Promise<Discussion>>();
    const verified = await mapLimit(candidates.slice(offset, offset + pageSize), 4, async ({ project, doc }): Promise<SearchHit | null> => {
      const ref = { kind: doc.parent, projectId: project.id, iid: doc.iid };
      const key = parentKey(ref);
      try {
        const parent = work.get(key) ?? this.client.searchItem(project.id, ref.kind, ref.iid);
        work.set(key, parent);
        const raw = await parent;
        const url = this.client.link(raw.web_url);
        if (!url || raw.moved_to_id) return null;
        let body = raw.description ?? '';
        if (doc.thread && doc.noteId) {
          const id = key + ':' + doc.thread;
          const request = threads.get(id) ?? this.client.discussion(ref, doc.thread);
          threads.set(id, request);
          const note = (await request).notes.find(note => note.id === doc.noteId);
          if (!note || note.system || normalizeSearchText(note.body) !== doc.content) return null;
          body = note.body;
        } else if (contentOf(raw) !== doc.content || kindOf(doc.parent, raw) !== doc.kind) return null;
        const link = new URL(url);
        if (doc.noteId) link.hash = `note_${doc.noteId}`;
        return { kind: doc.kind, parent: doc.parent, projectId: project.id, iid: doc.iid, title: raw.title,
          project: project.path, url: link.href, noteId: doc.noteId, snippet: searchSnippet(body, query) };
      } catch (error) { if (!denied(error)) throw error; return null; }
    });
    return { items: verified.filter(hit => hit !== null), total: null, hasMore: candidates.length > offset + pageSize,
      indexedProjects, totalProjects: projects.length, state };
  }

  private schedule(projects: Project[], force: boolean) {
    if (!this.active) return;
    if (this.running) { this.forceNext ||= force; return; }
    const current = new Set(projects.map(project => project.id));
    for (const id of this.indexes.keys()) if (!current.has(id)) this.indexes.delete(id);
    const now = Date.now();
    const todo = projects.filter(project => force || this.dirty.has(project.id) || now - (this.indexes.get(project.id)?.updated ?? 0) >= refreshAfter);
    if (!todo.length || (!force && now < this.retryAt)) return;
    this.running = mapLimit(todo, 4, async project => {
      const changed = this.dirty.delete(project.id);
      try { await this.indexProject(project, now, force || changed); }
      catch (error) { if (changed) this.dirty.add(project.id); throw error; }
    })
      .then(() => { this.failed = false; })
      .catch(error => {
        this.failed = true;
        this.retryAt = Date.now() + 1000 * (error instanceof GitLabError ? Math.max(error.retryAfter ?? 30, 5) : 30);
      }).finally(() => {
        this.running = undefined;
        if (this.forceNext) { this.forceNext = false; this.schedule(projects, true); }
      });
  }

  private async indexProject(project: Project, now: number, force: boolean) {
    const previous = this.indexes.get(project.id);
    const full = force || !previous || now - previous.reconciled >= reconcileAfter;
    const after = full ? undefined : new Date(previous.updated - minute).toISOString();
    const items = new Map(full ? [] : previous.items);
    const before = new Date(now).toISOString();
    for (const parent of parents) {
      try {
        for await (const batch of this.client.searchItems(project.id, parent, after, before)) {
          for (const raw of batch) {
            if (!this.active) return;
            const key = `${parent}:${raw.iid}`;
            if (raw.moved_to_id) { items.delete(key); continue; }
            const content = contentOf(raw);
            const docs: IndexedDocument[] = [{ parent, iid: raw.iid, kind: kindOf(parent, raw), noteId: null,
              title: normalizeSearchText(raw.title), content, terms: searchTerms(content), updated: raw.updated_at }];
            if (raw.user_notes_count > 0) {
              try {
                for (const thread of await this.client.discussions({ kind: parent, projectId: project.id, iid: raw.iid })) {
                  for (const note of thread.notes) {
                    if (note.system) continue;
                    const body = normalizeSearchText(note.body);
                    docs.push({ parent, iid: raw.iid, kind: 'comment', noteId: note.id, thread: thread.id,
                      title: '', content: body, terms: searchTerms(body), updated: note.updatedAt });
                  }
                }
              } catch (error) { if (!denied(error)) throw error; }
            }
            items.set(key, docs);
          }
        }
      } catch (error) { if (!denied(error)) throw error; }
    }
    if (this.active) this.indexes.set(project.id, { updated: now, reconciled: full ? now : previous.reconciled, items });
  }
}
