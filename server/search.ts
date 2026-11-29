import type { Discussion, Person, Project, SearchHit, SearchKind, SearchPage, SearchParent } from '../src/model.ts';
import { epicMetadata } from '../src/epics.ts';
import { normalizeSearchText, searchReference, searchSnippet, searchTerms } from '../src/search.ts';
import { Recent } from '../src/recent.ts';
import { GitLab, GitLabError } from './gitlab.ts';
import type { SearchItem } from './gitlab.ts';
import { mapLimit } from '../src/concurrency.ts';
import type { Store } from './store.ts';

const minute = 60_000;
const syncInterval = 2 * minute;
const reconcileInterval = 60 * minute;
const pageSize = 20;
const parents = ['issue', 'merge_request'] as const;
const denied = (error: unknown) => error instanceof GitLabError && [403, 404].includes(error.status);

type Checkpoint = { scanned_at: Date; reconciled_at: Date };
type Scan = { viewer: number; projects: Project[]; gitlab: GitLab; force?: boolean };
type Document = { note_id: number; kind: SearchKind; title: string; content: string; updated_at: string; thread?: string | null };
type Row = Omit<Document, 'updated_at' | 'note_id'> & { project_id: string; parent: SearchParent; iid: string; note_id: string };
const kindOf = (parent: SearchParent, item: SearchItem) =>
  parent === 'issue' && epicMetadata(item.description) ? 'epic' : parent;
const contents = (item: SearchItem) => normalizeSearchText(`${item.title} ${item.description ?? ''}`);

export class Search {
  private readonly projects = new Recent<Project[]>(30_000);
  private readonly queue = new Map<number, Scan>();
  private readonly running = new Map<number, Promise<void>>();
  private readonly retryAt = new Map<number, number>();
  private stopped = false;

  constructor(private readonly store: Store, private readonly log: { warn: (details: object, message: string) => void }) {}

  async find(user: Person, gitlab: GitLab, query: string, kind: SearchKind | undefined, page: number): Promise<SearchPage> {
    const projects = await this.projects.get(`${user.id}:`, () => gitlab.searchProjects());
    const byId = new Map(projects.map(project => [project.id, project]));
    const checkpoints = await this.checkpoints(user.id);
    const indexedProjects = projects.filter(project => checkpoints.has(project.id)).length;
    if (projects.some(project => Date.now() - (checkpoints.get(project.id)?.scanned_at.getTime() ?? 0) >= syncInterval)) {
      this.schedule({ viewer: user.id, projects, gitlab });
    }
    const state = this.running.has(user.id) || this.queue.has(user.id) ? 'indexing'
      : indexedProjects === projects.length ? 'ready' : 'partial';
    const reference = searchReference(query);
    const terms = searchTerms(query);
    if (!projects.length || !reference && !terms.length) {
      return { items: [], total: 0, hasMore: false, state, indexedProjects, totalProjects: projects.length };
    }
    const rows = await this.candidates(user.id, [...byId.keys()], query, terms, reference, kind, page);
    const items = await this.visibleResults(gitlab, rows.slice(0, pageSize), byId, query);
    return { items, total: null, hasMore: rows.length > pageSize, state, indexedProjects, totalProjects: projects.length };
  }

  async refresh(user: Person, gitlab: GitLab) {
    const key = `${user.id}:`;
    this.projects.clear(key);
    const projects = await this.projects.get(key, () => gitlab.searchProjects());
    this.schedule({ viewer: user.id, projects, gitlab, force: true });
  }

  private async candidates(viewer: number, projects: number[], query: string, terms: string[],
    reference: ReturnType<typeof searchReference>, kind: SearchKind | undefined, page: number) {
    const client = await this.store.pool.connect();
    try {
      await client.query('BEGIN READ ONLY');
      await client.query("SET LOCAL pg_trgm.word_similarity_threshold = '0.35'");
      const { rows } = await client.query<Row>(`
        WITH query AS (SELECT to_tsquery('simple', $4) AS words)
        SELECT d.project_id,d.parent,d.iid,d.note_id,d.kind,d.title,d.content,d.thread
        FROM prism_search_documents d CROSS JOIN query
        WHERE d.viewer_id=$1 AND d.project_id=ANY($2::bigint[])
          AND ($8::text IS NULL OR d.kind=$8)
          AND CASE WHEN $7::bigint IS NOT NULL THEN d.parent=$6 AND d.iid=$7 AND d.note_id=0
            ELSE d.vector @@ query.words OR (
              d.content OPERATOR(public.%>) ANY($5::text[])
              AND NOT EXISTS (SELECT FROM unnest($5::text[]) AS term
                WHERE position(term in d.content)=0 AND public.word_similarity(term, d.content)<0.35)
            ) END
        ORDER BY (CASE WHEN position($3 in d.title)>0 THEN 8 WHEN position($3 in d.content)>0 THEN 4 ELSE 0 END
          + ts_rank_cd(d.vector, query.words)*3 + public.word_similarity($3, d.content)) DESC,
          d.updated_at DESC,d.project_id,d.parent,d.iid,d.note_id
        LIMIT $9 OFFSET $10`, [viewer, projects, normalizeSearchText(query), terms.map(term => term + ':*').join(' & '), terms,
          reference?.parent ?? null, reference?.iid ?? null, kind ?? null, pageSize + 1, (page - 1) * pageSize]);
      await client.query('COMMIT');
      return rows;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release(); }
  }

  private async visibleResults(gitlab: GitLab, rows: Row[], projects: Map<number, Project>, query: string) {
    const parents = new Map<string, Promise<SearchItem>>();
    const threads = new Map<string, Promise<Discussion>>();
    const items = await mapLimit(rows, 5, async (row): Promise<SearchHit | null> => {
      const projectId = Number(row.project_id);
      const iid = Number(row.iid);
      const noteId = Number(row.note_id);
      const project = projects.get(projectId)!;
      const key = `${projectId}:${row.parent}:${iid}`;
      try {
        let request = parents.get(key);
        if (!request) {
          request = gitlab.searchItem(projectId, row.parent, iid);
          parents.set(key, request);
        }
        const item = await request;
        const url = gitlab.link(item.web_url);
        if (!url || item.moved_to_id) return null;
        const hit = { projectId, iid, parent: row.parent, title: item.title, project: project.path };
        if (noteId) {
          let note;
          if (row.thread) {
            const threadKey = `${key}:${row.thread}`;
            let thread = threads.get(threadKey);
            if (!thread) {
              thread = gitlab.discussion({ kind: row.parent, projectId, iid }, row.thread);
              threads.set(threadKey, thread);
            }
            note = (await thread).notes.find(note => note.id === noteId);
          } else {
            note = await gitlab.searchNote(projectId, row.parent, iid, noteId);
          }
          if (!note || note.system || normalizeSearchText(note.body) !== row.content) return null;
          const link = new URL(url);
          link.hash = `note_${noteId}`;
          return { ...hit, kind: 'comment', noteId, url: link.href, snippet: searchSnippet(note.body, query) };
        }
        if (contents(item) !== row.content || kindOf(row.parent, item) !== row.kind) return null;
        return { ...hit, kind: row.kind, noteId: null, url, snippet: searchSnippet(item.description ?? '', query) };
      } catch (error) { if (!denied(error)) throw error; return null; }
    });
    return items.filter((item): item is SearchHit => item !== null);
  }

  private async checkpoints(viewer: number) {
    const result = await this.store.pool.query<Checkpoint & { project_id: string }>(
      'SELECT project_id,scanned_at,reconciled_at FROM prism_search_projects WHERE viewer_id=$1', [viewer]);
    return new Map(result.rows.map(row => [Number(row.project_id), row]));
  }

  private schedule(scan: Scan) {
    if (this.stopped || !scan.force &&
      (this.running.has(scan.viewer) || this.queue.has(scan.viewer) || (this.retryAt.get(scan.viewer) ?? 0) > Date.now())) return;
    this.retryAt.delete(scan.viewer);
    this.queue.set(scan.viewer, scan);
    this.drain();
  }

  private drain() {
    if (this.stopped) return;
    for (const [viewer, scan] of this.queue) {
      if (this.running.size >= 2) return;
      if (this.running.has(viewer)) continue;
      this.queue.delete(viewer);
      const running = this.sync(scan).catch(error => {
        const delay = error instanceof GitLabError ? error.retryAfter ?? 30 : 30;
        this.retryAt.set(viewer, Date.now() + Math.max(15, delay) * 1000);
        this.log.warn({ status: error instanceof GitLabError ? error.status : 'database' }, 'GitLab search indexing did not complete.');
      }).finally(() => { this.running.delete(viewer); this.drain(); });
      this.running.set(viewer, running);
    }
  }

  private async sync({ viewer, projects, gitlab, force }: Scan) {
    await this.store.lock(`search:${viewer}`, async () => {
      const existing = await this.checkpoints(viewer);
      const before = new Date().toISOString();
      await mapLimit(projects, 4, async project => {
        const previous = existing.get(project.id);
        if (this.stopped || !force && previous && Date.parse(before) - previous.scanned_at.getTime() < syncInterval) return;
        const full = force || !previous || Date.parse(before) - previous.reconciled_at.getTime() >= reconcileInterval;
        const after = full ? undefined : new Date(previous.scanned_at.getTime() - minute).toISOString();
        for (const parent of parents) {
          try {
            for await (const batch of gitlab.searchItems(project.id, parent, after, before)) {
              for (const item of batch) {
                if (this.stopped) return;
                if (!item.moved_to_id) await this.writeItem(viewer, project.id, parent, item, gitlab, before);
              }
            }
          } catch (error) { if (!denied(error)) throw error; }
          if (this.stopped) return;
        }
        if (full) await this.store.pool.query(
          'DELETE FROM prism_search_documents WHERE viewer_id=$1 AND project_id=$2 AND scanned_at<$3', [viewer, project.id, before]);
        await this.store.pool.query(`INSERT INTO prism_search_projects(viewer_id,project_id,scanned_at,reconciled_at)
          VALUES ($1,$2,$3,$4) ON CONFLICT (viewer_id,project_id) DO UPDATE SET scanned_at=$3,reconciled_at=$4`,
        [viewer, project.id, before, full ? before : previous.reconciled_at]);
      });
      if (this.retryAt.size > 500) {
        const now = Date.now();
        for (const [id, time] of this.retryAt) if (time < now) this.retryAt.delete(id);
      }
    }, false);
  }

  private async writeItem(viewer: number, project: number, parent: SearchParent, item: SearchItem, gitlab: GitLab, before: string) {
    const documents: Document[] = [{
      note_id: 0, kind: kindOf(parent, item), title: normalizeSearchText(item.title),
      content: contents(item), updated_at: item.updated_at,
    }];
    if (item.user_notes_count > 0) {
      try {
        for (const thread of await gitlab.discussions({ kind: parent, projectId: project, iid: item.iid })) {
          for (const note of thread.notes) {
            if (note.system) continue;
            documents.push({ note_id: note.id, kind: 'comment', title: '', content: normalizeSearchText(note.body), updated_at: note.updatedAt, thread: thread.id });
          }
        }
      } catch (error) { if (!denied(error)) throw error; }
    }
    await this.store.pool.query(`
      WITH incoming AS MATERIALIZED (
        SELECT * FROM jsonb_to_recordset($5::jsonb) AS doc(note_id bigint,kind text,title text,content text,updated_at timestamptz,thread text)
      ), stored AS (
        INSERT INTO prism_search_documents(viewer_id,project_id,parent,iid,note_id,kind,title,content,updated_at,scanned_at,thread)
        SELECT $1,$2,$3,$4,note_id,kind,title,content,updated_at,$6,thread FROM incoming
        ON CONFLICT(viewer_id,project_id,parent,iid,note_id) DO UPDATE SET kind=excluded.kind,title=excluded.title,
          content=excluded.content,updated_at=excluded.updated_at,scanned_at=excluded.scanned_at,thread=excluded.thread
      )
      DELETE FROM prism_search_documents d WHERE d.viewer_id=$1 AND d.project_id=$2 AND d.parent=$3 AND d.iid=$4
        AND NOT EXISTS (SELECT 1 FROM incoming WHERE note_id=d.note_id)`,
    [viewer, project, parent, item.iid, JSON.stringify(documents), before]);
  }

  async stop() {
    this.stopped = true;
    this.queue.clear();
    await Promise.allSettled(this.running.values());
  }
}
