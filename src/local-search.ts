import { mapLimit } from './concurrency.ts';
import type { DirectCache } from './direct-cache.ts';
import type { DesktopIndex } from './desktop-index.ts';
import { epicMetadata } from './epics.ts';
import { GitLabError, type GitLabReader, type SearchItem } from './gitlab.ts';
import { SearchCatalog, type Candidates, type IndexedDocument, type SearchQuery, type WorkerRequest } from './local-search-index.ts';
import type { Discussion, Project, SearchHit, SearchFilters, SearchKind, SearchPage, SearchParent, WorkRef } from './model.ts';
import { Recent } from './recent.ts';
import { normalizeSearchText, searchReference, searchSnippet, searchTerms } from './search.ts';
import { filterSelection, singleSelection } from './workspace-tools.ts';

const minute = 60_000;
const refreshAfter = 2 * minute;
const reconcileAfter = 24 * 60 * minute;
const checkpointInterval = 30_000;
const pageSize = 20;
const parents = ['issue', 'merge_request'] as const;
const denied = (error: unknown) => error instanceof GitLabError && [403, 404].includes(error.status);
const itemKey = (ref: WorkRef) => ref.kind + ':' + ref.iid;
const parentKey = (ref: WorkRef) => ref.projectId + ':' + itemKey(ref) + ':';
const kindOf = (parent: SearchParent, raw: SearchItem) => parent === 'issue' && epicMetadata(raw.description) ? 'epic' : parent;
const contentOf = (raw: SearchItem) => normalizeSearchText(raw.title + ' ' + (raw.description ?? ''));

type IndexedItem = { doc: IndexedDocument; notes: IndexedDocument[]; count: number; pending: boolean };
type ProjectIndex = { updated: number; reconciled: number; items: Map<string, IndexedItem> };
type StoredProject = Omit<ProjectIndex, 'items'> & { items: [string, IndexedItem][] };
type Preview = Awaited<ReturnType<GitLabReader['searchPreview']>>;
export type SearchUpdates = { signal?: AbortSignal; publish?: (page: SearchPage) => void };
export type SearchProjects = { projects: Project[]; complete: boolean };

const matchesParent = (item: SearchItem, filters: SearchFilters) => {
  const states = filterSelection(filters.states, filters.state);
  return (!states.length || Boolean(item.state && states.includes(item.state))) &&
  (!filters.label || item.labels?.includes(filters.label)) &&
    (filters.assignee === undefined || (item.assignees ?? (item.assignee ? [item.assignee] : [])).some(person => person.id === filters.assignee));
};

function matchesNoteOrParent(author: number | undefined, updated: string, filters: SearchFilters) {
  const timestamp = Date.parse(updated);
  return (filters.author === undefined || filters.author === author) &&
    (!filters.updatedFrom || timestamp >= Date.parse(filters.updatedFrom)) &&
    (!filters.updatedTo || timestamp < Date.parse(filters.updatedTo));
}

export class LocalSearch {
  private readonly indexes = new Map<number, ProjectIndex>();
  private readonly hydrated = new Set<number>();
  private readonly parents = new Recent<SearchItem>(minute, 2_000);
  private readonly threads = new Recent<Discussion>(minute, 2_000);
  private readonly previews = new Recent<Preview>(30_000, 64);
  private readonly projectPreviews = new Recent<Preview>(30_000, 32);
  private readonly referencePreviews = new Recent<SearchItem | null>(30_000, 64);
  private readonly changes = new Map<number, Map<string, WorkRef>>();
  private readonly queued = new Map<number, { resolve: (page: Candidates) => void; reject: () => void }>();
  private inline?: SearchCatalog;
  private worker?: Worker;
  private sequence = 0;
  private running?: Promise<void>;
  private timer?: ReturnType<typeof setInterval>;
  private scanNext?: SearchProjects & { force: boolean };
  private discovering?: Promise<void>;
  private priority = new Set<number>();
  private active = true;
  private retryAt = 0;
  private failed = false;
  private hasNativeResults = false;

  constructor(private readonly client: GitLabReader, private readonly background: GitLabReader,
    private readonly listProjects: () => Promise<Project[]>, private readonly availableProjects: () => Promise<SearchProjects>,
    private readonly cache?: DirectCache, private readonly reader = (_signal?: AbortSignal) => client,
    private readonly native?: DesktopIndex) {
    if (native) return;
    if (typeof Worker === 'undefined') return;
    try {
      this.worker = new Worker(new URL('./local-search-worker.ts', import.meta.url), { type: 'module' });
      this.worker.onmessage = ({ data }: MessageEvent<{ id: number; result: Candidates }>) => {
        this.queued.get(data.id)?.resolve(data.result);
        this.queued.delete(data.id);
      };
      this.worker.onerror = () => this.closeWorker();
    } catch {
      this.closeWorker();
    }
  }

  stop() {
    this.active = false;
    clearInterval(this.timer);
    this.closeWorker();
    this.indexes.clear();
    this.inline = undefined;
    this.changes.clear();
    this.hydrated.clear();
    this.scanNext = undefined;
    this.parents.clear();
    this.threads.clear();
    this.previews.clear();
    this.projectPreviews.clear();
    this.referencePreviews.clear();
  }

  prioritize(projects: Project[]) { this.priority = new Set(projects.map(project => project.id)); this.native?.prioritize(projects); }

  invalidate(ref: WorkRef) {
    if (!this.active) return;
    this.parents.clear(parentKey(ref));
    this.threads.clear(parentKey(ref));
    this.previews.clear();
    this.projectPreviews.clear();
    this.referencePreviews.clear(parentKey(ref));
    if (this.native) {
      this.native.invalidate(ref);
      void this.availableProjects().then(scope => this.native?.schedule(scope.projects.filter(project => project.id === ref.projectId), [ref.kind], true)).catch(() => undefined);
      return;
    }
    const updated = new Map(this.changes.get(ref.projectId));
    updated.set(itemKey(ref), ref);
    this.changes.set(ref.projectId, updated);
    if (this.timer || this.indexes.size) {
      void this.availableProjects().then(scope => this.schedule(scope, false, true)).catch(() => undefined);
    }
  }

  start() {
    if (this.timer || !this.active) return;
    const warm = () => { void this.availableProjects().then(scope => this.schedule(scope)).catch(() => undefined); };
    warm();
    this.timer = setInterval(warm, refreshAfter);
  }

  async refresh() { this.schedule(await this.availableProjects(), true); }

  async find(query: string, kind: SearchKind | undefined, page: number, { signal, publish }: SearchUpdates = {}, filters?: SearchFilters, groupProjects?: Project[]): Promise<SearchPage> {
    const reference = searchReference(query);
    const canPreview = !Object.values(filters ?? {}).some(value => value !== undefined) && page === 1 && kind !== 'comment' && (query.length >= 3 || reference);
    const preview = canPreview && reference?.parent !== 'merge_request' && this.indexes.size === 0 && !this.hasNativeResults ?
      this.previewRequests(query, kind, signal) : undefined;
    if (preview) void preview.catch(() => undefined);
    const scope = await this.availableProjects();
    const { complete } = scope;
    const group = groupProjects && new Set(groupProjects.map(project => project.id));
    const selected = filterSelection(filters?.projects, filters?.project);
    const projects = scope.projects.filter(project => (!group || group.has(project.id)) && (!selected.length || selected.includes(project.id)));
    signal?.throwIfAborted();
    const offset = (page - 1) * pageSize;
    const byId = new Map(projects.map(project => [project.id, project]));
    this.native?.prioritizeSearch(selected.length || filters?.group ? projects : []);
    const native = await this.native?.search(projects, query, kind, offset, pageSize, filters).catch(() => undefined);
    if (native?.indexed) this.hasNativeResults = true;
    const { items, hasMore } = native ??
      (this.native ? { items: [], hasMore: false } : await this.candidates({ projects: [...byId.keys()], query, kind, offset, pageSize }));
    signal?.throwIfAborted();
    const indexedProjects = native?.indexed ?? projects.filter(project => this.indexes.has(project.id)).length;
    const failed = native?.failed ?? (this.native ? true : this.failed);
    const state = failed && complete ? 'partial' : this.running || !complete || native?.syncing || indexedProjects !== projects.length ? 'indexing' : 'ready';
    const result = (items: SearchHit[], more = hasMore): SearchPage => ({
      items, total: null, hasMore: more, indexedProjects, totalProjects: projects.length, state,
      indexStage: native?.commentsPending && complete && indexedProjects === projects.length ? 'comments' :
        state === 'indexing' ? 'metadata' : undefined,
    });
    const project = singleSelection(filters?.projects, filters?.project);
    const scopedPreview = page === 1 && kind !== 'comment' && project !== undefined && byId.has(project);
    if (!items.length && (canPreview || scopedPreview) && state !== 'ready') {
      try {
        const items = await this.preview(query, kind, byId, signal, preview, scopedPreview ? filters : undefined);
        return result(this.active ? items : []);
      } finally { this.schedule(scope); }
    }
    this.schedule(scope);

    const verified: SearchHit[] = [];
    let next = 0;
    await mapLimit(items, 4, async ({ projectId, doc }) => {
      signal?.throwIfAborted();
      const index = next++;
      const hit = await this.verify(byId.get(projectId)!, doc, query, signal, filters);
      if (hit && this.active && !signal?.aborted) {
        verified[index] = hit;
        publish?.(result(verified.filter(Boolean)));
      }
    });
    signal?.throwIfAborted();
    return result(this.active ? verified.filter(Boolean) : []);
  }

  private previewRequests(query: string, kind: SearchKind | undefined, signal?: AbortSignal, projects?: Map<number, Project>, filters?: SearchFilters) {
    const reference = searchReference(query);
    const selected = parents.filter(parent => (!reference || reference.parent === parent) &&
      (kind === undefined || kind === parent || kind === 'epic' && parent === 'issue'));
    return Promise.all(selected.map(async parent => {
      try {
        const scoped = singleSelection(filters?.projects, filters?.project);
        let items: (SearchItem & { project_id: number })[];
        if (reference && (scoped || reference.parent === 'merge_request')) {
          items = await this.previewReference(parent, reference.iid, [...(projects?.values() ?? [])], signal);
        } else if (scoped && filters) {
          const fetch = () => this.reader(signal).projectSearchPreview(scoped, parent, query, filters);
          items = (await this.projectPreviews.get(JSON.stringify([parent, query, filters]), fetch, !signal)).items
            .map(item => ({ ...item, project_id: scoped }));
        } else {
          const fetch = () => this.reader(signal).searchPreview(parent, query, reference?.iid);
          items = (await (signal ? fetch() : this.previews.get(parent + ':' + query, fetch))).items;
        }
        return { parent, items };
      } catch (error) {
        if (error instanceof GitLabError && [400, 403, 404, 429].includes(error.status)) {
          return { parent, items: [], rateLimit: error.status === 429 ? error : undefined };
        }
        throw error;
      }
    }));
  }

  private async preview(query: string, kind: SearchKind | undefined, projects: Map<number, Project>, signal?: AbortSignal,
    pending?: ReturnType<LocalSearch['previewRequests']>, filters?: SearchFilters) {
    const reference = searchReference(query);
    const pages = await (pending ?? this.previewRequests(query, kind, signal, projects, filters));
    signal?.throwIfAborted();
    const hits = pages.flatMap(({ parent, items }) => items.flatMap(raw => {
      const project = projects.get(raw.project_id);
      const url = this.client.link(raw.web_url);
      const type = kindOf(parent, raw);
      if (!project || !url || raw.moved_to_id || kind && type !== kind || reference && raw.iid !== reference.iid) return [];
      if (filters && (!matchesParent(raw, filters) || !matchesNoteOrParent(raw.author?.id, raw.updated_at, filters))) return [];
      return [{ updated: raw.updated_at, hit: { kind: type, parent, projectId: project.id, iid: raw.iid, title: raw.title,
        project: project.path, url, noteId: null, snippet: searchSnippet(raw.description ?? '', query) } satisfies SearchHit }];
    })).sort((a, b) => b.updated.localeCompare(a.updated)).slice(0, pageSize).map(item => item.hit);
    const limited = pages.find(page => page.rateLimit)?.rateLimit;
    if (!hits.length && limited) throw limited;
    return hits;
  }

  private async previewReference(kind: SearchParent, iid: number, projects: Project[], signal?: AbortSignal) {
    const prioritized = projects.sort((a, b) => Number(this.priority.has(b.id)) - Number(this.priority.has(a.id))).slice(0, 4);
    const items = await Promise.all(prioritized.map(async project => {
      const ref: WorkRef = { kind, iid, projectId: project.id };
      const fetch = async () => {
        try { return await this.reader(signal).searchItem(project.id, ref.kind, iid); }
        catch (error) { if (!denied(error)) throw error; return null; }
      };
      const item = await (signal ? fetch() : this.referencePreviews.get(parentKey(ref), fetch));
      return item && { ...item, project_id: project.id };
    }));
    return items.filter(item => item !== null);
  }

  private async verify(project: Project, doc: IndexedDocument, query: string, signal?: AbortSignal, filters?: SearchFilters): Promise<SearchHit | null> {
    const ref = { kind: doc.parent, projectId: project.id, iid: doc.iid };
    const key = parentKey(ref);
    let raw: SearchItem;
    try { raw = await this.parents.get(key, () => this.reader(signal).searchItem(project.id, doc.parent, doc.iid), !signal); }
    catch (error) {
      if (!denied(error)) throw error;
      this.remove(ref);
      return null;
    }
    signal?.throwIfAborted();
    const url = this.client.link(raw.web_url);
    if (!url || raw.moved_to_id) {
      this.remove(ref);
      return null;
    }
    if (filters && !matchesParent(raw, filters)) return null;
    const link = new URL(url);
    let author = raw.author?.id;
    let updated = raw.updated_at;
    let body = raw.description ?? '';
    if (doc.thread && doc.noteId) {
      try {
        const thread = await this.threads.get(key + doc.thread, () => this.reader(signal).discussion(ref, doc.thread!), !signal);
        const note = thread.notes.find(note => note.id === doc.noteId);
        if (!note || note.system || normalizeSearchText(note.body) !== doc.content) {
          if (note && !note.system) this.invalidate(ref);
          this.remove(ref, doc.noteId);
          return null;
        }
        body = note.body;
        author = note.author?.id; updated = note.updatedAt;
        link.hash = 'note_' + doc.noteId;
      } catch (error) {
        if (!denied(error)) throw error;
        this.remove(ref, doc.noteId);
        return null;
      }
    } else if (contentOf(raw) !== doc.content || kindOf(doc.parent, raw) !== doc.kind) {
      this.invalidate(ref);
      this.remove(ref);
      return null;
    }
    if (filters && !matchesNoteOrParent(author, updated, filters)) return null;
    return { kind: doc.kind, parent: doc.parent, projectId: project.id, iid: doc.iid, title: raw.title,
      project: project.path, url: link.href, noteId: doc.noteId, snippet: searchSnippet(body, query) };
  }

  private remove(ref: WorkRef, note?: number) {
    if (this.native) { this.native.remove(ref, note); return; }
    const index = this.indexes.get(ref.projectId);
    const item = index?.items.get(itemKey(ref));
    if (!index || !item || !this.active) return;
    if (note === undefined) {
      index.items.delete(itemKey(ref));
      this.updateCatalog(ref.projectId, index);
    } else {
      item.notes = item.notes.filter(doc => doc.noteId !== note);
      this.updateNotes(ref, item.notes);
    }
  }

  private closeWorker() {
    this.worker?.terminate();
    this.worker = undefined;
    for (const job of this.queued.values()) job.reject();
    this.queued.clear();
  }

  private async candidates(query: SearchQuery): Promise<Candidates> {
    if (this.worker) {
      try {
        return await new Promise<Candidates>((resolve, reject) => {
          const id = ++this.sequence;
          this.queued.set(id, { resolve, reject });
          this.worker?.postMessage({ type: 'find', id, query });
        });
      } catch { this.closeWorker(); }
    }
    if (!this.active) return { items: [], hasMore: false };
    if (!this.inline) {
      this.inline = new SearchCatalog();
      for (const [project, index] of this.indexes) this.updateCatalog(project, index);
    }
    return this.inline.find(query);
  }

  private updateCatalog(project: number, index?: ProjectIndex) {
    if (!this.worker && !this.inline) return;
    const docs = index ? [...index.items.values()].flatMap(item => [item.doc, ...item.notes]) : [];
    this.worker?.postMessage({ type: 'replace', project, docs } satisfies WorkerRequest);
    this.inline?.replace(project, docs);
  }

  private updateNotes(ref: WorkRef, notes: IndexedDocument[]) {
    this.worker?.postMessage({ type: 'notes', project: ref.projectId, parent: ref.kind, iid: ref.iid, notes } satisfies WorkerRequest);
    this.inline?.replaceNotes(ref.projectId, ref.kind, ref.iid, notes);
  }

  private schedule(scope: SearchProjects, force = false, queue = force) {
    if (!this.active) return;
    const { projects, complete } = scope;
    if (!complete && !this.discovering) {
      this.discovering = this.listProjects().then(all => this.schedule({ projects: all, complete: true }, false, true))
        .catch(() => undefined).finally(() => { this.discovering = undefined; });
    }
    if (this.native) {
      void this.native.schedule(projects, parents, force).catch(() => undefined);
      return;
    }
    if (this.running) {
      if (queue && (complete || !this.scanNext?.complete)) this.scanNext = { ...scope, force: force || Boolean(this.scanNext?.force) };
      return;
    }
    if (Date.now() < this.retryAt) return;
    const allowed = new Set(projects.map(project => project.id));
    if (complete) for (const id of this.hydrated) {
      if (allowed.has(id)) continue;
      this.hydrated.delete(id);
      this.indexes.delete(id);
      this.changes.delete(id);
      this.parents.clear(id + ':');
      this.threads.clear(id + ':');
      this.updateCatalog(id);
      void this.cache?.remove('search', id);
    }
    const sorted = [...projects].sort((a, b) => Number(this.priority.has(b.id)) - Number(this.priority.has(a.id)));
    const work = complete ? sorted : sorted.slice(0, 12);
    if (!force && work.every(project => {
      const index = this.indexes.get(project.id);
      return index && Date.now() - index.updated < refreshAfter && !this.changes.has(project.id) &&
        ![...index.items.values()].some(item => item.pending);
    })) return;

    this.running = this.scan(work, force).then(() => { this.failed = false; }).catch(error => {
      this.failed = true;
      this.retryAt = Date.now() + 1000 * (error instanceof GitLabError ? Math.max(error.retryAfter ?? 30, 1) : 15);
    }).finally(() => {
      this.running = undefined;
      const next = this.scanNext;
      this.scanNext = undefined;
      if (next) this.schedule(next, next.force);
    });
  }

  private async scan(projects: Project[], force: boolean) {
    const now = Date.now();
    await mapLimit(projects, 4, async project => {
      if (!this.active || this.hydrated.has(project.id)) return;
      const stored = await this.cache?.read<StoredProject>('search', project.id);
      if (!this.active) return;
      this.hydrated.add(project.id);
      if (stored) {
        const index = { ...stored, items: new Map(stored.items) };
        this.indexes.set(project.id, index);
        this.updateCatalog(project.id, index);
      }
    });
    await mapLimit(projects, 2, async project => {
      if (!this.active) return;
      const previous = this.indexes.get(project.id);
      const changed = this.changes.get(project.id);
      if (force || changed || !previous || now - previous.updated >= refreshAfter) {
        await this.scanProject(project, previous, changed);
      }
    });
    // Metadata from every accessible project is searchable before starting the discussion backlog.
    await mapLimit(projects, 2, async project => {
      const index = this.indexes.get(project.id);
      if (!index || !this.active) return;
      let dirty = false;
      let checkpoint = performance.now() + checkpointInterval;
      try {
        const pendingNotes = [...index.items].filter(([, item]) => item.pending)
          .sort((a, b) => b[1].doc.updated.localeCompare(a[1].doc.updated));
        for (const [key, item] of pendingNotes) {
          if (!this.active || this.scanNext) break;
          const ref = { kind: item.doc.parent, projectId: project.id, iid: item.doc.iid };
          const docs = await this.notes(ref);
          if (!this.active || index.items.get(key) !== item) continue;
          item.notes = docs;
          item.pending = false;
          this.updateNotes(ref, docs);
          dirty = true;
          if (performance.now() >= checkpoint) {
            await this.save(project.id, index);
            checkpoint = performance.now() + checkpointInterval;
            dirty = false;
          }
        }
      } finally {
        if (dirty) await this.save(project.id, index);
      }
    });
  }

  private async scanProject(project: Project, previous: ProjectIndex | undefined, changed: Map<string, WorkRef> | undefined) {
    const now = Date.now();
    const full = !previous || now - previous.reconciled >= reconcileAfter;
    const after = full ? undefined : new Date(previous.updated - minute).toISOString();
    const items = new Map(full ? [] : previous.items);
    const before = new Date(now).toISOString();
    for (const parent of parents) {
      try {
        for await (const batch of this.background.searchItems(project.id, parent, after, before)) {
          if (!this.active) return;
          for (const raw of batch) this.updateItem(items, previous, parent, raw, full);
        }
      } catch (error) {
        if (!denied(error)) throw error;
        for (const [key, item] of items) if (item.doc.parent === parent) items.delete(key);
        this.parents.clear(project.id + ':' + parent + ':');
        this.threads.clear(project.id + ':' + parent + ':');
      }
    }
    for (const [key, ref] of changed ?? []) {
      try {
        const raw = await this.background.searchItem(project.id, ref.kind, ref.iid);
        this.updateItem(items, previous, ref.kind, raw, true);
      } catch (error) {
        if (!denied(error)) throw error;
        items.delete(key);
      }
    }
    if (!this.active) return;
    if (this.changes.get(project.id) === changed) this.changes.delete(project.id);
    const index = { updated: now, reconciled: full ? now : previous.reconciled, items };
    this.indexes.set(project.id, index);
    this.updateCatalog(project.id, index);
    await this.save(project.id, index);
  }

  private updateItem(items: ProjectIndex['items'], previous: ProjectIndex | undefined, parent: SearchParent, raw: SearchItem, full: boolean) {
    const key = parent + ':' + raw.iid;
    if (raw.moved_to_id) { items.delete(key); return; }
    const old = previous?.items.get(key);
    const content = contentOf(raw);
    const count = raw.user_notes_count ?? old?.count ?? 0;
    items.set(key, {
      doc: { parent, iid: raw.iid, kind: kindOf(parent, raw), noteId: null,
        title: normalizeSearchText(raw.title), content, terms: searchTerms(content), updated: raw.updated_at },
      count, notes: count > 0 ? old?.notes ?? [] : [],
      pending: count > 0 && (full || old?.pending === true || old?.count !== count || old.doc.updated !== raw.updated_at),
    });
  }

  private async notes(ref: WorkRef): Promise<IndexedDocument[]> {
    try {
      const discussions = await this.background.discussions(ref);
      return discussions.flatMap(thread => thread.notes.filter(note => !note.system).map(note => {
        const content = normalizeSearchText(note.body);
        return { parent: ref.kind, iid: ref.iid, kind: 'comment', noteId: note.id, thread: thread.id,
          title: '', content, terms: searchTerms(content), updated: note.updatedAt };
      }));
    } catch (error) {
      if (!denied(error)) throw error;
      return [];
    }
  }

  private async save(project: number, index: ProjectIndex) {
    if (!this.active || !this.cache) return;
    await this.cache.write('search', project, { ...index, items: [...index.items] } satisfies StoredProject);
  }
}
