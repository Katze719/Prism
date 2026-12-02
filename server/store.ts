import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { Pool } from 'pg';
import type { PoolClient } from 'pg';
import type { ActivityWeek, Filters, Issue, IssueRef, ManagementOverview, Milestone, Person, Workload } from '../src/model.ts';
import { issueKey, today } from '../src/model.ts';
import { recentWeeks } from '../src/metrics.ts';
import { filterSelection } from '../src/workspace-tools.ts';
import { HttpError } from './config.ts';
import type { Config } from './config.ts';
import type { Grant } from './gitlab.ts';

export const random = (bytes = 32) => randomBytes(bytes).toString('base64url');
export const digest = (value: string) => createHash('sha256').update(value).digest('base64url');
const sessionLifetime = '14 days';

export type IndexPart = { viewer: number; projectIds: number[] };
type TokenType = 'personal' | 'group';
export const workspaceIndexVersion = 2;
export type SyncStatus = { projects: number[]; elevated: number[]; updatedAt: string; reconciledAt: string | null; lastError: boolean; dataVersion: number };
type CredentialRow = { data: string };
type SyncRow = { project_ids: string[]; elevated_projects: string[]; updated_at: Date; reconciled_at: Date | null; last_error: boolean; data_version: number };
type PairRow = { code: string; user_id: string | null };

export class Store {
  readonly pool: Pool;
  constructor(readonly config: Config) { this.pool = new Pool({ connectionString: config.databaseUrl, max: 24, options: '-c timezone=UTC' }); }

  private seal(data: unknown, context: string) {
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.config.key, nonce);
    cipher.setAAD(Buffer.from(context));
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(data), 'utf8'), cipher.final()]);
    return Buffer.concat([nonce, cipher.getAuthTag(), encrypted]).toString('base64');
  }

  private open<T>(payload: string, context: string): T {
    const data = Buffer.from(payload, 'base64');
    const cipher = createDecipheriv('aes-256-gcm', this.config.key, data.subarray(0, 12));
    cipher.setAAD(Buffer.from(context));
    cipher.setAuthTag(data.subarray(12, 28));
    return JSON.parse(Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString('utf8')) as T;
  }

  async lock<T>(key: string, work: (client: PoolClient) => Promise<T>, wait = true): Promise<T | undefined> {
    const client = await this.pool.connect();
    let acquired = false;
    try {
      if (wait) {
        await client.query('SELECT pg_advisory_lock(hashtextextended($1, 0))', [key]);
        acquired = true;
      } else {
        const result = await client.query<{ locked: boolean }>('SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS locked', [key]);
        acquired = result.rows[0].locked;
      }
      if (acquired) return await work(client);
    } finally {
      let discard = false;
      if (acquired) {
        try { await client.query('SELECT pg_advisory_unlock(hashtextextended($1, 0))', [key]); }
        catch { discard = true; }
      }
      client.release(discard);
    }
  }

  async migrate() {
    await this.lock('prism:migrate', client => client.query(`
      CREATE TABLE IF NOT EXISTS prism_users (
        user_id bigint PRIMARY KEY, user_data jsonb NOT NULL, data text NOT NULL
      );
      CREATE TABLE IF NOT EXISTS prism_sessions (
        hash text PRIMARY KEY, user_id bigint NOT NULL REFERENCES prism_users(user_id), expires timestamptz NOT NULL
      );
      CREATE TABLE IF NOT EXISTS prism_oauth (
        hash text PRIMARY KEY, verifier text NOT NULL, pair text, expires timestamptz NOT NULL
      );
      CREATE TABLE IF NOT EXISTS prism_pairs (
        id text PRIMARY KEY, secret_hash text NOT NULL, code text NOT NULL,
        user_id bigint REFERENCES prism_users(user_id), expires timestamptz NOT NULL
      );
      CREATE TABLE IF NOT EXISTS prism_tokens (
        kind text NOT NULL, owner_id bigint NOT NULL, data text NOT NULL, PRIMARY KEY (kind, owner_id)
      );
      CREATE TABLE IF NOT EXISTS prism_issue_sync (
        group_id bigint NOT NULL, viewer_id bigint NOT NULL, project_ids bigint[] NOT NULL,
        updated_at timestamptz NOT NULL, reconciled_at timestamptz, last_error boolean NOT NULL DEFAULT false,
        PRIMARY KEY (group_id, viewer_id)
      );
      ALTER TABLE prism_issue_sync ADD COLUMN IF NOT EXISTS elevated_projects bigint[] NOT NULL DEFAULT '{}';
      ALTER TABLE prism_issue_sync ADD COLUMN IF NOT EXISTS data_version smallint NOT NULL DEFAULT 1;
      CREATE TABLE IF NOT EXISTS prism_issues (
        group_id bigint NOT NULL, viewer_id bigint NOT NULL, project_id bigint NOT NULL,
        iid bigint NOT NULL, issue_id bigint NOT NULL, title text NOT NULL, opened boolean NOT NULL,
        labels text[] NOT NULL, assignees bigint[] NOT NULL, milestone_id bigint, due_date date,
        created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL, closed_at timestamptz,
        generation text, issue jsonb NOT NULL,
        PRIMARY KEY (group_id, viewer_id, project_id, iid)
      );
      CREATE INDEX IF NOT EXISTS prism_issues_updated ON prism_issues (group_id, viewer_id, updated_at DESC, project_id, iid);
      CREATE INDEX IF NOT EXISTS prism_issues_open ON prism_issues (group_id, viewer_id, updated_at DESC, project_id, iid) WHERE opened;
      CREATE INDEX IF NOT EXISTS prism_issues_assignees ON prism_issues USING gin (assignees);
      CREATE INDEX IF NOT EXISTS prism_issues_labels ON prism_issues USING gin (labels);
      CREATE INDEX IF NOT EXISTS prism_issues_milestone ON prism_issues (group_id, viewer_id, milestone_id);
      CREATE TABLE IF NOT EXISTS prism_blockers (
        group_id bigint NOT NULL, source_project bigint NOT NULL, source_iid bigint NOT NULL,
        target_project bigint NOT NULL, target_iid bigint NOT NULL,
        PRIMARY KEY (group_id, source_project, source_iid, target_project, target_iid),
        CHECK ((source_project, source_iid) <> (target_project, target_iid))
      );
      CREATE INDEX IF NOT EXISTS prism_blockers_target ON prism_blockers (group_id, target_project, target_iid);
      CREATE TABLE IF NOT EXISTS prism_glql (
        group_id bigint NOT NULL, viewer_id bigint NOT NULL, type text NOT NULL, enabled boolean NOT NULL,
        checked_at timestamptz NOT NULL, PRIMARY KEY (group_id, viewer_id, type)
      );
      CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public;
      CREATE TABLE IF NOT EXISTS prism_search_projects (
        viewer_id bigint NOT NULL, project_id bigint NOT NULL,
        scanned_at timestamptz NOT NULL, reconciled_at timestamptz NOT NULL,
        PRIMARY KEY (viewer_id, project_id)
      );
      CREATE TABLE IF NOT EXISTS prism_search_documents (
        viewer_id bigint NOT NULL, project_id bigint NOT NULL, parent text NOT NULL, iid bigint NOT NULL, note_id bigint NOT NULL,
        kind text NOT NULL, title text NOT NULL, content text NOT NULL, updated_at timestamptz NOT NULL,
        scanned_at timestamptz NOT NULL,
        vector tsvector GENERATED ALWAYS AS
          (setweight(to_tsvector('simple', title), 'A') || setweight(to_tsvector('simple', content), 'B')) STORED,
        PRIMARY KEY (viewer_id, project_id, parent, iid, note_id)
      );
      ALTER TABLE prism_search_documents ADD COLUMN IF NOT EXISTS thread text;
      CREATE INDEX IF NOT EXISTS prism_search_text ON prism_search_documents USING gin (vector);
      CREATE INDEX IF NOT EXISTS prism_search_fuzzy ON prism_search_documents USING gin (content public.gin_trgm_ops);
      CREATE INDEX IF NOT EXISTS prism_search_reference ON prism_search_documents (viewer_id, parent, iid) WHERE note_id=0;
    `));
  }

  async saveGrant(user: Person, grant: Grant) {
    await this.lock(`oauth:${user.id}`, async client => {
      await client.query(`INSERT INTO prism_users (user_id,user_data,data) VALUES ($1,$2,$3)
        ON CONFLICT (user_id) DO UPDATE SET user_data=EXCLUDED.user_data,data=EXCLUDED.data`,
        [user.id, JSON.stringify(user), this.seal(grant, `oauth:${user.id}`)]);
    });
  }

  async grant(user: number, client: Pool | PoolClient = this.pool) {
    const result = await client.query<CredentialRow>('SELECT data FROM prism_users WHERE user_id=$1', [user]);
    return result.rows[0] ? this.open<Grant>(result.rows[0].data, `oauth:${user}`) : undefined;
  }

  async rotateGrant(user: number, exchange: (grant: Grant) => Promise<Grant>) {
    return this.lock(`oauth:${user}`, async client => {
      const current = await this.grant(user, client);
      if (!current) return;
      if (current.expiresAt > Date.now() + 60_000) return current;
      const grant = await exchange(current);
      await client.query('UPDATE prism_users SET data=$2 WHERE user_id=$1', [user, this.seal(grant, `oauth:${user}`)]);
      return grant;
    });
  }

  async newSession(user: number, client: Pool | PoolClient = this.pool) {
    const value = random();
    await client.query(`INSERT INTO prism_sessions VALUES ($1,$2,now()+interval '${sessionLifetime}')`, [digest(value), user]);
    return value;
  }

  async session(token: string): Promise<Person | undefined> {
    const result = await this.pool.query<{ user_data: Person }>(`SELECT user_data FROM prism_sessions
      JOIN prism_users USING (user_id) WHERE hash=$1 AND expires>now()`, [digest(token)]);
    return result.rows[0]?.user_data;
  }

  async logout(token: string) { await this.pool.query('DELETE FROM prism_sessions WHERE hash=$1', [digest(token)]); }

  async saveState(state: string, verifier: string, pair: string | null) {
    await this.pool.query(`INSERT INTO prism_oauth VALUES ($1,$2,$3,now()+interval '10 minutes')`, [digest(state), verifier, pair]);
  }

  async takeState(state: string) {
    const result = await this.pool.query<{ verifier: string; pair: string | null }>(
      'DELETE FROM prism_oauth WHERE hash=$1 AND expires>now() RETURNING verifier,pair', [digest(state)]);
    return result.rows[0];
  }

  async startPair(id: string, secret: string, code: string) {
    await this.pool.query(`INSERT INTO prism_pairs (id,secret_hash,code,expires) VALUES ($1,$2,$3,now()+interval '5 minutes')`,
      [id, digest(secret), code]);
  }

  async pair(id: string): Promise<PairRow | undefined> {
    const result = await this.pool.query<PairRow>('SELECT code,user_id FROM prism_pairs WHERE id=$1 AND expires>now()', [id]);
    return result.rows[0];
  }

  async authorizePair(id: string, user: number) {
    const result = await this.pool.query('UPDATE prism_pairs SET user_id=$2 WHERE id=$1 AND user_id IS NULL AND expires>now()', [id, user]);
    return result.rowCount === 1;
  }

  async claimPair(id: string, secret: string) {
    return this.lock(`pair:${id}`, async client => {
      await client.query('BEGIN');
      try {
        const result = await client.query<{ user_id: string | null }>(`SELECT user_id FROM prism_pairs
          WHERE id=$1 AND secret_hash=$2 AND expires>now() FOR UPDATE`, [id, digest(secret)]);
        const row = result.rows[0];
        if (!row) throw new HttpError(404, 'Desktop sign-in expired.');
        if (!row.user_id) { await client.query('COMMIT'); return null; }
        const session = await this.newSession(Number(row.user_id), client);
        await client.query('DELETE FROM prism_pairs WHERE id=$1', [id]);
        await client.query('COMMIT');
        return session;
      } catch (error) { await client.query('ROLLBACK'); throw error; }
    });
  }

  async putToken(type: TokenType, owner: number, token: string) {
    await this.pool.query(`INSERT INTO prism_tokens VALUES ($1,$2,$3)
      ON CONFLICT (kind,owner_id) DO UPDATE SET data=EXCLUDED.data`, [type, owner, this.seal(token, `${type}:${owner}`)]);
  }

  async token(type: TokenType, owner: number) {
    const result = await this.pool.query<CredentialRow>('SELECT data FROM prism_tokens WHERE kind=$1 AND owner_id=$2', [type, owner]);
    return result.rows[0] ? this.open<string>(result.rows[0].data, `${type}:${owner}`) : undefined;
  }

  async tokens(type: TokenType, owners: number[]) {
    if (!owners.length) return new Set<number>();
    const result = await this.pool.query<{ owner_id: string }>('SELECT owner_id FROM prism_tokens WHERE kind=$1 AND owner_id=ANY($2::bigint[])', [type, owners]);
    return new Set(result.rows.map(row => Number(row.owner_id)));
  }

  async removeToken(type: TokenType, owner: number) {
    await this.pool.query('DELETE FROM prism_tokens WHERE kind=$1 AND owner_id=$2', [type, owner]);
    if (type === 'personal') await this.pool.query('DELETE FROM prism_glql WHERE viewer_id=$1', [owner]);
  }

  async glqlEnabled(group: number, user: number, type: string) {
    const result = await this.pool.query<{ enabled: boolean }>(`SELECT enabled FROM prism_glql WHERE group_id=$1 AND viewer_id=$2 AND type=$3
      AND checked_at > now()-interval '7 days'`, [group, user, type]);
    return Boolean(result.rows[0]?.enabled);
  }

  async recordGlql(group: number, user: number, type: string, enabled: boolean) {
    await this.pool.query(`INSERT INTO prism_glql VALUES ($1,$2,$3,$4,now()) ON CONFLICT (group_id,viewer_id,type)
      DO UPDATE SET enabled=EXCLUDED.enabled, checked_at=EXCLUDED.checked_at`, [group, user, type, enabled]);
  }

  async status(group: number, viewer: number, client: Pool | PoolClient = this.pool): Promise<SyncStatus | undefined> {
    const result = await client.query<SyncRow>('SELECT * FROM prism_issue_sync WHERE group_id=$1 AND viewer_id=$2', [group, viewer]);
    const row = result.rows[0];
    return row ? { projects: row.project_ids.map(Number), elevated: row.elevated_projects.map(Number),
      updatedAt: row.updated_at.toISOString(), reconciledAt: row.reconciled_at?.toISOString() ?? null,
      lastError: row.last_error, dataVersion: row.data_version } : undefined;
  }

  async syncFinished(client: PoolClient, group: number, viewer: number, ids: number[], elevated: number[], timestamp: string, reconciled: boolean) {
    await client.query(`INSERT INTO prism_issue_sync (group_id,viewer_id,project_ids,updated_at,reconciled_at,last_error,elevated_projects,data_version)
      VALUES ($1,$2,$3,$4,CASE WHEN $5 THEN $4::timestamptz END,false,$6,$7)
      ON CONFLICT (group_id,viewer_id) DO UPDATE SET project_ids=EXCLUDED.project_ids,updated_at=EXCLUDED.updated_at,
      reconciled_at=COALESCE(EXCLUDED.reconciled_at,prism_issue_sync.reconciled_at),last_error=false,elevated_projects=EXCLUDED.elevated_projects,
      data_version=EXCLUDED.data_version`, [group, viewer, ids, timestamp, reconciled, elevated, workspaceIndexVersion]);
    await client.query('DELETE FROM prism_issues WHERE group_id=$1 AND viewer_id=$2 AND NOT (project_id=ANY($3::bigint[]))', [group, viewer, ids]);
  }

  async markSyncError(group: number, viewer: number, client: PoolClient) {
    await client.query('UPDATE prism_issue_sync SET last_error=true WHERE group_id=$1 AND viewer_id=$2', [group, viewer]);
  }

  clearIndex(group: number, viewer: number) {
    return this.lock(`sync:${group}:${viewer}`, async client => {
      await client.query('DELETE FROM prism_issue_sync WHERE group_id=$1 AND viewer_id=$2', [group, viewer]);
      await client.query('DELETE FROM prism_issues WHERE group_id=$1 AND viewer_id=$2', [group, viewer]);
    });
  }

  async writeIssues(client: Pool | PoolClient, group: number, viewer: number, issues: Issue[], generation: string | null = null) {
    if (!issues.length) return;
    await client.query(`INSERT INTO prism_issues AS existing
      (group_id,viewer_id,project_id,iid,issue_id,title,opened,labels,assignees,milestone_id,due_date,created_at,updated_at,closed_at,generation,issue)
      SELECT $1,$2, (row->>'projectId')::bigint,(row->>'iid')::bigint,(row->>'id')::bigint,
        row->>'title',row->>'state'='opened',ARRAY(SELECT jsonb_array_elements_text(row->'labels')),
        ARRAY(SELECT (member->>'id')::bigint FROM jsonb_array_elements(row->'assignees') AS member),
        (row->'milestone'->>'id')::bigint,(row->>'dueDate')::date,(row->>'createdAt')::timestamptz,
        (row->>'updatedAt')::timestamptz,(row->>'closedAt')::timestamptz,$4,row
      FROM jsonb_array_elements($3::jsonb) AS row
      ON CONFLICT (group_id,viewer_id,project_id,iid) DO UPDATE SET
      issue_id=EXCLUDED.issue_id,title=EXCLUDED.title,opened=EXCLUDED.opened,labels=EXCLUDED.labels,assignees=EXCLUDED.assignees,
      milestone_id=EXCLUDED.milestone_id,due_date=EXCLUDED.due_date,created_at=EXCLUDED.created_at,
      updated_at=EXCLUDED.updated_at,closed_at=EXCLUDED.closed_at,
      generation=COALESCE(EXCLUDED.generation,existing.generation),issue=EXCLUDED.issue
      WHERE existing.updated_at <= EXCLUDED.updated_at`, [group, viewer, JSON.stringify(issues), generation]);
    if (generation) {
      // A concurrent planning write can be newer than the scan and still belongs in this generation.
      await client.query(`UPDATE prism_issues AS target SET generation=$4
        FROM jsonb_to_recordset($3::jsonb) AS source("projectId" bigint,iid bigint)
        WHERE target.group_id=$1 AND target.viewer_id=$2 AND target.project_id=source."projectId"
        AND target.iid=source.iid AND target.generation IS DISTINCT FROM $4`, [group, viewer, JSON.stringify(issues), generation]);
    }
  }

  async removeMoved(client: Pool | PoolClient, group: number, viewer: number, issues: IssueRef[], cutoff: string) {
    if (!issues.length) return;
    await client.query(`DELETE FROM prism_issues AS target USING jsonb_to_recordset($3::jsonb) AS source("projectId" bigint,iid bigint)
      WHERE target.group_id=$1 AND target.viewer_id=$2 AND target.project_id=source."projectId"
      AND target.iid=source.iid AND target.updated_at <= $4`, [group, viewer, JSON.stringify(issues), cutoff]);
  }

  async pruneProject(client: Pool | PoolClient, group: number, viewer: number, project: number, generation: string, startedAt: string) {
    await client.query(`DELETE FROM prism_issues WHERE group_id=$1 AND viewer_id=$2 AND project_id=$3
      AND generation IS DISTINCT FROM $4 AND updated_at <= $5`,
      [group, viewer, project, generation, startedAt]);
  }

  async amendIssue(group: number, viewer: number, issue: Issue, indexed: boolean) {
    const client = await this.pool.connect();
    try {
      await this.writeIssues(client, group, viewer, [issue]);
      if (indexed) await this.writeIssues(client, group, 0, [issue]);
    } finally { client.release(); }
  }

  private authorized(group: number, parts: IndexPart[], filters: Filters, state?: 'opened' | 'closed', includeEpics = false) {
    const args: unknown[] = [group];
    const where = ['i.group_id=$1'];
    if (!includeEpics) where.push("NOT (i.issue ? 'epic')");
    const access = parts.map(({ viewer, projectIds }) => {
      args.push(viewer, projectIds);
      return `(i.viewer_id=$${args.length - 1} AND i.project_id=ANY($${args.length}::bigint[]))`;
    });
    where.push(access.length ? `(${access.join(' OR ')})` : 'false');
    const add = (format: (parameter: string) => string, value: unknown) => {
      args.push(value); where.push(format('$' + args.length));
    };
    if (state) add(parameter => 'i.opened=' + parameter, state === 'opened');
    const projects = filterSelection(filters.projects, filters.project);
    const assignees = filterSelection(filters.assignees, filters.assignee);
    const people = assignees.filter(id => id !== 0);
    const unassigned = assignees.includes(0);
    const milestones = filterSelection(filters.milestones, filters.milestone);
    if (projects.length) add(parameter => `i.project_id=ANY(${parameter}::bigint[])`, projects);
    if (unassigned && !people.length) where.push('cardinality(i.assignees)=0');
    else if (unassigned && !filters.anyAssignee) where.push('false');
    else if (people.length && filters.anyAssignee) add(parameter => unassigned ?
      `(cardinality(i.assignees)=0 OR i.assignees && ${parameter}::bigint[])` : `i.assignees && ${parameter}::bigint[]`, people);
    else if (people.length) add(parameter => `i.assignees @> ${parameter}::bigint[]`, people);
    if (milestones.length) add(parameter => `coalesce(i.milestone_id,0)=ANY(${parameter}::bigint[])`, milestones);
    if (filters.label) add(parameter => `i.labels @> ARRAY[${parameter}::text]`, filters.label);
    if (filters.q) {
      const iid = filters.q.match(/^#(\d+)$/)?.[1];
      if (iid) add(parameter => 'i.iid=' + parameter, iid);
      else add(parameter => `position(lower(${parameter}::text) in lower(i.title))>0`, filters.q);
    }
    const from = `FROM prism_issues i WHERE ${where.join(' AND ')}`;
    return { from, args };
  }

  async issues(group: number, parts: IndexPart[], filters: Filters, state: 'opened' | 'closed' | undefined, page: number) {
    if (!parts.some(part => part.projectIds.length)) return { items: [], total: 0, hasMore: false };
    const { from, args } = this.authorized(group, parts, filters, state);
    const { rows } = await this.pool.query<{ issue: Issue }>(`SELECT i.issue ${from}
      ORDER BY i.updated_at DESC,i.project_id,i.iid LIMIT 26 OFFSET $${args.length + 1}`, [...args, (page - 1) * 25]);
    const hasMore = rows.length > 25;
    return { items: rows.slice(0, 25).map(row => row.issue), total: page === 1 && !hasMore ? rows.length : null, hasMore };
  }

  async workspaceIssues(group: number, parts: IndexPart[], page: number) {
    const { from, args } = this.authorized(group, parts, {}, undefined, true);
    const { rows } = await this.pool.query<{ issue: Issue }>(`SELECT i.issue ${from}
      ORDER BY i.project_id,i.iid LIMIT 501 OFFSET $${args.length + 1}`, [...args, (page - 1) * 500]);
    return { issues: rows.slice(0, 500).map(row => row.issue), hasMore: rows.length > 500 };
  }

  async overview(group: number, parts: IndexPart[], filters: Filters): Promise<Omit<ManagementOverview, 'projects' | 'sync'>> {
    const activity = recentWeeks();
    const { from, args } = this.authorized(group, parts, filters);
    const todayParam = '$' + (args.length + 1);
    const sinceParam = '$' + (args.length + 2);
    const result = await this.pool.query<{
      counts: ManagementOverview['counts']; workload: Workload[]; activity: ActivityWeek[];
      median: number | null; milestones: Milestone[];
    }>(`WITH matching AS MATERIALIZED (
      SELECT opened,assignees,milestone_id,due_date,created_at,closed_at,issue ${from}
    ), counts AS (
      SELECT jsonb_build_object('open',count(*) FILTER (WHERE opened),'overdue',count(*) FILTER (WHERE opened AND due_date<${todayParam}::date),
      'unassigned',count(*) FILTER (WHERE opened AND cardinality(assignees)=0),'closed',count(*) FILTER (WHERE NOT opened)) AS data FROM matching
    ), workload AS (
      SELECT (array_agg(member) FILTER (WHERE member IS NOT NULL))[1] AS person,count(*) AS open,
        count(*) FILTER (WHERE due_date<${todayParam}::date) AS overdue
      FROM matching LEFT JOIN LATERAL jsonb_array_elements(issue->'assignees') AS member ON true
      WHERE opened GROUP BY member->>'id' ORDER BY open DESC,member->>'id'
    ), weekly AS (
      SELECT to_char(week,'YYYY-MM-DD') AS week,sum(opened)::int AS opened,sum(closed)::int AS closed FROM (
        SELECT date_trunc('week',created_at) AS week,count(*) AS opened,0 AS closed FROM matching WHERE created_at >= ${sinceParam}::date GROUP BY 1
        UNION ALL
        SELECT date_trunc('week',closed_at) AS week,0 AS opened,count(*) AS closed FROM matching WHERE NOT opened AND closed_at >= ${sinceParam}::date GROUP BY 1
      ) AS dates GROUP BY week
    ), available_milestones AS (
      SELECT DISTINCT ON (milestone_id) issue->'milestone' AS milestone FROM matching WHERE milestone_id IS NOT NULL ORDER BY milestone_id
    )
    SELECT (SELECT data FROM counts) AS counts,
      COALESCE((SELECT jsonb_agg(workload) FROM workload),'[]') AS workload,
      COALESCE((SELECT jsonb_agg(weekly) FROM weekly),'[]') AS activity,
      (SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY extract(epoch FROM closed_at-created_at)/86400)
        FROM matching WHERE NOT opened AND closed_at >= ${sinceParam}::date) AS median,
      COALESCE((SELECT jsonb_agg(milestone ORDER BY milestone->>'title') FROM available_milestones),'[]') AS milestones`,
    [...args, today(), activity[0].week]);
    const row = result.rows[0];
    const weeks = new Map(row.activity.map(week => [week.week, week]));
    return { counts: row.counts, workload: row.workload, milestones: row.milestones,
      medianDays: row.median === null ? null : Number(row.median),
      activity: activity.map(week => weeks.get(week.week) ?? week) };
  }

  async blockers(group: number, ref: IssueRef) {
    const result = await this.pool.query<{ source_project: string; source_iid: string; target_project: string; target_iid: string }>(`SELECT * FROM prism_blockers
      WHERE group_id=$1 AND ((source_project=$2 AND source_iid=$3) OR (target_project=$2 AND target_iid=$3))`, [group, ref.projectId, ref.iid]);
    return result.rows.map(row => ({ source: { projectId: Number(row.source_project), iid: Number(row.source_iid) },
      target: { projectId: Number(row.target_project), iid: Number(row.target_iid) } }));
  }

  async setBlocker(group: number, source: IssueRef, target: IssueRef, remove: boolean) {
    if (issueKey(source) === issueKey(target)) throw new HttpError(409, 'An issue cannot block itself.');
    const args = [group, source.projectId, source.iid, target.projectId, target.iid];
    await this.lock(`blockers:${group}`, async client => {
      if (remove) {
        await client.query(`DELETE FROM prism_blockers WHERE (group_id,source_project,source_iid,target_project,target_iid)=($1,$2,$3,$4,$5)`, args);
        return;
      }
      const result = await client.query<{ cycle: boolean }>(`WITH RECURSIVE chain(project,iid) AS (
        VALUES ($4::bigint,$5::bigint)
        UNION
        SELECT edge.target_project,edge.target_iid FROM prism_blockers edge JOIN chain
        ON edge.source_project=chain.project AND edge.source_iid=chain.iid WHERE edge.group_id=$1
      ) SELECT EXISTS(SELECT 1 FROM chain WHERE project=$2 AND iid=$3) AS cycle`, args);
      if (result.rows[0].cycle) throw new HttpError(409, 'This blocker cannot be added.');
      await client.query('INSERT INTO prism_blockers VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING', args);
    });
  }

  async cleanup() {
    await this.pool.query(`DELETE FROM prism_oauth WHERE expires<=now();
      DELETE FROM prism_pairs WHERE expires<=now();
      DELETE FROM prism_sessions WHERE expires<=now();
      DELETE FROM prism_issues WHERE viewer_id<>0 AND EXISTS (
        SELECT 1 FROM prism_issue_sync s WHERE s.group_id=prism_issues.group_id AND s.viewer_id=prism_issues.viewer_id AND s.updated_at<now()-interval '1 day'
      );
      DELETE FROM prism_issue_sync WHERE viewer_id<>0 AND updated_at<now()-interval '1 day';
      DELETE FROM prism_search_documents WHERE scanned_at<now()-interval '7 days';
      DELETE FROM prism_search_projects WHERE scanned_at<now()-interval '7 days';
    `);
  }
}
