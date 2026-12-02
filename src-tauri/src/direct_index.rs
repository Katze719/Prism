use super::{Connection, Desktop};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use rusqlite::{
    CachedStatement, Connection as Sqlite, OpenFlags, functions::FunctionFlags, params,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest as _, Sha256};
use std::{
    fs,
    path::{Path, PathBuf},
};
use tauri::{AppHandle, Manager as _};

#[path = "direct_index_workspace.rs"]
mod workspace;

const DIRECTORY: &str = "direct-index-v1";
const UNAVAILABLE: &str = "The local GitLab index is unavailable.";

type StoreResult<T> = Result<T, Box<dyn std::error::Error>>;

pub(super) struct Index {
    scope: String,
    db: Sqlite,
    path: PathBuf,
    key: String,
    _temporary: Option<tempfile::TempDir>,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Parent {
    Issue,
    MergeRequest,
}

impl Parent {
    const fn name(self) -> &'static str {
        match self {
            Self::Issue => "issue",
            Self::MergeRequest => "merge_request",
        }
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Document {
    iid: i64,
    kind: String,
    updated: String,
    title: String,
    content: String,
    #[serde(default)]
    removed: bool,
    note_count: Option<i64>,
    issue: Option<Value>,
    metadata: Option<Value>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Note {
    #[serde(rename = "noteId")]
    id: i64,
    thread: String,
    content: String,
    updated: String,
    author: Option<i64>,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Filters {
    project: Option<i64>,
    projects: Option<Vec<i64>>,
    state: Option<String>,
    assignee: Option<i64>,
    assignees: Option<Vec<i64>>,
    #[serde(default)]
    any_assignee: bool,
    milestone: Option<i64>,
    milestones: Option<Vec<i64>>,
    label: Option<String>,
    q: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlanFilters {
    mode: String,
    completed_since: Option<String>,
    #[serde(default)]
    recent: Vec<String>,
    team: Option<String>,
    author: Option<i64>,
    #[serde(default)]
    teams: Vec<String>,
    #[serde(default)]
    states: Vec<String>,
    #[serde(default)]
    labels: Vec<String>,
    #[serde(default)]
    any_label: bool,
    #[serde(default)]
    include_epics: bool,
    lane: Option<String>,
}

#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum Query {
    Checkpoints {
        projects: Vec<i64>,
    },
    Batch {
        project: i64,
        parent: Parent,
        docs: Vec<Document>,
        scan: Value,
        reconcile: Option<String>,
    },
    RemoveScope {
        project: i64,
        parent: Parent,
    },
    PrivateRefs {
        project: i64,
        after: i64,
    },
    RemovePrivate {
        project: i64,
        iids: Vec<i64>,
    },
    RemoveRecord {
        project: i64,
        parent: Parent,
        iid: i64,
        note: Option<i64>,
    },
    PendingNotes {
        projects: Vec<i64>,
    },
    Notes {
        project: i64,
        parent: Parent,
        iid: i64,
        stamp: String,
        notes: Vec<Note>,
    },
    Invalidate {
        project: i64,
        parent: Parent,
        iid: i64,
    },
    Search {
        projects: Vec<i64>,
        kind: Option<String>,
        reference: Option<(Parent, i64)>,
        terms: Vec<String>,
        phrase: String,
        offset: u32,
        size: u8,
        filters: Option<Value>,
    },
    Workspace {
        projects: Vec<i64>,
        verified: Vec<i64>,
        filters: Filters,
        plan: Option<PlanFilters>,
        offset: u32,
        size: u8,
    },
    Overview {
        projects: Vec<i64>,
        verified: Vec<i64>,
        filters: Filters,
        from: String,
        today: String,
    },
}

const SCHEMA: &str = include_str!("direct_index.sql");

impl Index {
    fn open(
        app: &AppHandle,
        connection: &Connection,
        user: u64,
        scope: String,
    ) -> StoreResult<Self> {
        let seed = STANDARD.decode(connection.cache_key.as_deref().ok_or(UNAVAILABLE)?)?;
        let key = hex::encode(
            Sha256::new()
                .chain_update(seed)
                .chain_update(&scope)
                .finalize(),
        );
        let (directory, temporary) = if connection.persisted {
            (root(app).ok_or(UNAVAILABLE)?, None)
        } else {
            let directory = tempfile::tempdir()?;
            (directory.path().to_owned(), Some(directory))
        };
        fs::create_dir_all(&directory)?;
        let path = directory.join(format!("{user}-{scope}.db"));
        let db = open_db(&path, &key)?;
        Ok(Self {
            scope,
            db,
            path,
            key,
            _temporary: temporary,
        })
    }

    fn reader(&self) -> StoreResult<Self> {
        let db = Sqlite::open_with_flags(
            &self.path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        configure_db(&db, &self.key)?;
        Ok(Self {
            scope: self.scope.clone(),
            db,
            path: self.path.clone(),
            key: self.key.clone(),
            _temporary: None,
        })
    }

    #[allow(
        clippy::too_many_lines,
        reason = "Keep typed IPC dispatch with the statement for simple operations"
    )]
    fn query(&mut self, query: Query) -> StoreResult<Value> {
        match query {
            Query::Checkpoints { projects } => checkpoints(&self.db, &projects),
            Query::Batch {
                project,
                parent,
                docs,
                scan,
                reconcile,
            } => self.batch(project, parent, &docs, &scan, reconcile.as_deref()),
            Query::RemoveScope { project, parent } => {
                let tx = self.db.transaction()?;
                tx.execute(
                    "DELETE FROM records WHERE project=?1 AND parent=?2",
                    params![project, parent.name()],
                )?;
                tx.execute(
                    "DELETE FROM scans WHERE project=?1 AND parent=?2",
                    params![project, parent.name()],
                )?;
                tx.commit()?;
                Ok(Value::Null)
            }
            Query::PrivateRefs { project, after } => {
                let mut sql = self.db.prepare_cached("SELECT iid FROM records WHERE project=?1 AND iid>?2
                    AND parent='issue' AND note=0 AND issue IS NOT NULL AND json_extract(issue,'$.confidential')=1 ORDER BY iid LIMIT 50")?;
                rows(&mut sql, params![project, after], |row| {
                    Ok(json!(row.get::<_, i64>(0)?))
                })
            }
            Query::RemovePrivate { project, iids } => {
                self.db.execute("DELETE FROM records WHERE project=?1 AND parent='issue' AND iid IN (SELECT value FROM json_each(?2))",
                    params![project, json!(iids)])?;
                Ok(Value::Null)
            }
            Query::RemoveRecord {
                project,
                parent,
                iid,
                note,
            } => {
                self.db.execute("DELETE FROM records WHERE project=?1 AND parent=?2 AND iid=?3 AND (?4 IS NULL OR note=?4)",
                    params![project, parent.name(), iid, note])?;
                Ok(Value::Null)
            }
            Query::PendingNotes { projects } => {
                let mut sql = self.db.prepare_cached(
                    "SELECT project,parent,iid,stamp FROM records
                    WHERE note=0 AND pending=1 AND project IN (SELECT value FROM json_each(?1))
                    ORDER BY updated DESC, project, parent, iid LIMIT 24",
                )?;
                rows(&mut sql, params![json!(projects)], |row| {
                    Ok(json!({
                        "projectId": row.get::<_, i64>(0)?, "kind": row.get::<_, String>(1)?,
                        "iid": row.get::<_, i64>(2)?, "stamp": row.get::<_, String>(3)?
                    }))
                })
            }
            Query::Notes {
                project,
                parent,
                iid,
                stamp,
                notes,
            } => self.notes(project, parent, iid, &stamp, &notes),
            Query::Invalidate {
                project,
                parent,
                iid,
            } => {
                self.db.execute("UPDATE records SET pending=1, stamp='' WHERE project=?1 AND parent=?2 AND iid=?3 AND note=0",
                    params![project, parent.name(), iid])?;
                Ok(Value::Null)
            }
            Query::Search {
                projects,
                kind,
                reference,
                terms,
                phrase,
                offset,
                size,
                filters,
            } => {
                if let Some(filters) = filters {
                    filtered_search(
                        &self.db,
                        &projects,
                        kind.as_deref(),
                        reference,
                        &terms,
                        &phrase,
                        offset,
                        size,
                        &filters,
                    )
                } else {
                    search(
                        &self.db,
                        &projects,
                        kind.as_deref(),
                        reference,
                        &terms,
                        &phrase,
                        offset,
                        size,
                    )
                }
            }
            Query::Workspace {
                projects,
                verified,
                filters,
                plan,
                offset,
                size,
            } => self.workspace(&projects, &verified, &filters, plan.as_ref(), offset, size),
            Query::Overview {
                projects,
                verified,
                filters,
                from,
                today,
            } => self.overview(&projects, &verified, &filters, &from, &today),
        }
    }

    fn batch(
        &mut self,
        project: i64,
        parent: Parent,
        docs: &[Document],
        scan: &Value,
        reconcile: Option<&str>,
    ) -> StoreResult<Value> {
        if docs.len() > 100 || !scan.is_object() {
            return Err("Invalid GitLab index batch.".into());
        }
        let tx = self.db.transaction()?;
        let stamp = scan
            .get("before")
            .or_else(|| scan.get("updatedAt"))
            .and_then(Value::as_str)
            .ok_or("Missing scan timestamp.")?;
        {
            let mut upsert = tx.prepare_cached("INSERT INTO records(project,parent,iid,kind,note,title,content,updated,seen,stamp,note_count,pending,issue,metadata)
                VALUES(?1,?2,?3,?4,0,?5,?6,?7,?8,?8,?9,?9 IS NULL OR ?9>0,?10,?12)
                ON CONFLICT(project,parent,iid,note) DO UPDATE SET
                    title=excluded.title, content=excluded.content, kind=excluded.kind, issue=excluded.issue, metadata=excluded.metadata,
                    seen=excluded.seen, stamp=excluded.stamp, updated=excluded.updated, note_count=excluded.note_count,
                    pending=CASE WHEN excluded.note_count=0 THEN 0 WHEN records.stamp='' OR records.updated<>excluded.updated
                        OR records.note_count IS NOT excluded.note_count OR ?11 THEN 1 ELSE records.pending END
                WHERE excluded.updated>=records.updated")?;
            let mut delete = tx.prepare_cached(
                "DELETE FROM records WHERE project=?1 AND parent=?2 AND iid=?3 AND (?4 OR note<>0)",
            )?;
            let full =
                reconcile.is_some() || scan.get("full").and_then(Value::as_bool).unwrap_or(false);
            for doc in docs {
                if doc.removed || doc.note_count == Some(0) {
                    delete.execute(params![project, parent.name(), doc.iid, doc.removed])?;
                }
                if !doc.removed {
                    upsert.execute(params![
                        project,
                        parent.name(),
                        doc.iid,
                        doc.kind,
                        doc.title,
                        doc.content,
                        doc.updated,
                        stamp,
                        doc.note_count,
                        doc.issue,
                        full,
                        doc.metadata
                    ])?;
                }
            }
        }
        if let Some(reconciled) = reconcile {
            tx.execute(
                "DELETE FROM records WHERE project=?1 AND parent=?2 AND iid IN (
                SELECT iid FROM records WHERE project=?1 AND parent=?2 AND note=0 AND seen<>?3)",
                params![project, parent.name(), reconciled],
            )?;
        }
        tx.execute(
            "INSERT INTO scans(project,parent,state) VALUES(?1,?2,?3)
            ON CONFLICT(project,parent) DO UPDATE SET state=excluded.state",
            params![project, parent.name(), scan],
        )?;
        tx.commit()?;
        Ok(Value::Null)
    }

    fn notes(
        &mut self,
        project: i64,
        parent: Parent,
        iid: i64,
        stamp: &str,
        notes: &[Note],
    ) -> StoreResult<Value> {
        let tx = self.db.transaction()?;
        let changed = tx.execute("UPDATE records SET pending=0 WHERE project=?1 AND parent=?2 AND iid=?3 AND note=0 AND stamp=?4 AND pending=1",
            params![project, parent.name(), iid, stamp])?;
        if changed != 0 {
            tx.execute(
                "DELETE FROM records WHERE project=?1 AND parent=?2 AND iid=?3 AND note<>0",
                params![project, parent.name(), iid],
            )?;
            {
                let mut insert = tx.prepare_cached("INSERT INTO records(project,parent,iid,kind,note,thread,content,updated,metadata)
                    VALUES(?1,?2,?3,'comment',?4,?5,?6,?7,?8) ON CONFLICT(project,parent,iid,note) DO NOTHING")?;
                for note in notes {
                    insert.execute(params![
                        project,
                        parent.name(),
                        iid,
                        note.id,
                        note.thread,
                        note.content,
                        note.updated,
                        json!({"author": note.author})
                    ])?;
                }
            }
        }
        tx.commit()?;
        Ok(Value::Null)
    }
}

fn root(app: &AppHandle) -> Option<PathBuf> {
    Some(app.path().app_cache_dir().ok()?.join(DIRECTORY))
}

pub(super) fn purge(app: &AppHandle) {
    let state = app.state::<Desktop>();
    for reader in [&state.direct.index_queries, &state.direct.index_overviews] {
        if let Ok(mut slot) = reader.lock() {
            *slot = None;
        }
    }
    if let Ok(mut slot) = state.direct.index.lock() {
        *slot = None;
        if let Some(directory) = root(app) {
            let _ = fs::remove_dir_all(directory);
        }
    }
}

fn open_db(path: &Path, key: &str) -> StoreResult<Sqlite> {
    let db = Sqlite::open(path)?;
    configure_db(&db, key)?;
    db.execute_batch(SCHEMA)?;
    let version: u8 = db.pragma_query_value(None, "user_version", |row| row.get(0))?;
    if version == 0 {
        let tx = db.unchecked_transaction()?;
        tx.execute_batch("ALTER TABLE records ADD COLUMN metadata TEXT;
            CREATE INDEX search_recent ON records(updated DESC,project,parent,iid,note);
            CREATE INDEX search_author_recent ON records((metadata->>'$.author'),updated DESC,project,parent,iid,note)
                WHERE metadata->>'$.author' IS NOT NULL;
            CREATE INDEX search_kind_recent ON records(kind,updated DESC,project,parent,iid,note);
            CREATE INDEX search_project_recent ON records(project,updated DESC,parent,iid,note);
            PRAGMA user_version=1;")?;
        tx.commit()?;
    }
    Ok(db)
}

fn configure_db(db: &Sqlite, key: &str) -> StoreResult<()> {
    db.pragma_update(None, "key", format!("x'{key}'"))?;
    let cipher: String = db.pragma_query_value(None, "cipher_version", |row| row.get(0))?;
    if cipher.is_empty() {
        return Err(UNAVAILABLE.into());
    }
    db.busy_timeout(std::time::Duration::from_secs(2))?;
    db.pragma_update(None, "cache_size", -8192_i32)?;
    db.create_scalar_function(
        "prism_lower",
        1,
        FunctionFlags::SQLITE_DETERMINISTIC | FunctionFlags::SQLITE_UTF8,
        |ctx| {
            Ok(ctx
                .get::<Option<String>>(0)?
                .map(|text| text.to_lowercase()))
        },
    )?;
    db.create_scalar_function(
        "prism_similar",
        2,
        FunctionFlags::SQLITE_DETERMINISTIC | FunctionFlags::SQLITE_UTF8,
        |ctx| {
            Ok(similar(
                ctx.get::<String>(0)?.as_str(),
                ctx.get::<String>(1)?.as_str(),
            ))
        },
    )?;
    Ok(())
}

fn rows<P: rusqlite::Params>(
    sql: &mut CachedStatement<'_>,
    arguments: P,
    map: impl FnMut(&rusqlite::Row<'_>) -> rusqlite::Result<Value>,
) -> StoreResult<Value> {
    Ok(Value::Array(
        sql.query_map(arguments, map)?
            .collect::<rusqlite::Result<_>>()?,
    ))
}

fn checkpoints(db: &Sqlite, projects: &[i64]) -> StoreResult<Value> {
    rows(&mut db.prepare_cached("SELECT project,parent,state FROM scans WHERE project IN (SELECT value FROM json_each(?1))")?,
        params![json!(projects)], |row| Ok(json!({ "projectId": row.get::<_, i64>(0)?, "parent": row.get::<_, String>(1)?,
            "scan": row.get::<_, Value>(2)? })))
}

fn candidate(row: &rusqlite::Row<'_>) -> rusqlite::Result<Value> {
    let note = row.get::<_, i64>(3)?;
    Ok(
        json!({ "projectId": row.get::<_, i64>(0)?, "rank": row.get::<_, u32>(8)?,
        "doc": { "parent": row.get::<_, String>(1)?, "iid": row.get::<_, i64>(2)?, "noteId": (note != 0).then_some(note),
            "kind": row.get::<_, String>(4)?, "title": row.get::<_, String>(5)?, "content": row.get::<_, String>(6)?,
            "updated": row.get::<_, String>(7)?, "thread": row.get::<_, Option<String>>(9)? } }),
    )
}

fn match_expression(terms: &[Vec<String>]) -> String {
    terms
        .iter()
        .map(|words| {
            let group = words
                .iter()
                .enumerate()
                .map(|(index, word)| {
                    format!("\"{}\"", word.replace('"', "\"\"")) + if index == 0 { "*" } else { "" }
                })
                .collect::<Vec<_>>()
                .join(" OR ");
            format!("({group})")
        })
        .collect::<Vec<_>>()
        .join(" AND ")
}

fn similar(term: &str, word: &str) -> bool {
    let a: Vec<_> = term.chars().collect();
    let b: Vec<_> = word.chars().collect();
    let prefix = a.iter().zip(&b).take_while(|(x, y)| x == y).count();
    let a = a.get(prefix..).unwrap_or_default();
    let b = b.get(prefix..).unwrap_or_default();
    match a.len().cmp(&b.len()) {
        std::cmp::Ordering::Less => Some(a) == b.get(1..),
        std::cmp::Ordering::Greater => a.get(1..) == Some(b),
        std::cmp::Ordering::Equal => {
            a.get(1..) == b.get(1..)
                || match (a.split_first(), b.split_first()) {
                    (Some((x, rest_a)), Some((y, rest_b))) => {
                        rest_a.first() == Some(y)
                            && rest_b.first() == Some(x)
                            && rest_a.get(1..) == rest_b.get(1..)
                    }
                    _ => false,
                }
        }
    }
}

fn fuzzy_terms(db: &Sqlite, terms: &[String]) -> StoreResult<Vec<Vec<String>>> {
    let mut sql = db.prepare_cached(
        "SELECT term FROM vocabulary
        WHERE length(term) BETWEEN length(?1)-1 AND length(?1)+1 AND prism_similar(?1,term)
        AND substr(term,1,length(?1))<>?1 LIMIT 20",
    )?;
    let mut expanded = Vec::new();
    for term in terms {
        let mut matching = vec![term.clone()];
        if term.chars().count() >= 3 {
            matching.extend(
                sql.query_map([term], |row| row.get::<_, String>(0))?
                    .collect::<rusqlite::Result<Vec<_>>>()?,
            );
        }
        expanded.push(matching);
    }
    Ok(expanded)
}

#[allow(
    clippy::too_many_arguments,
    reason = "One typed search request and its SQLite connection"
)]
fn search(
    db: &Sqlite,
    projects: &[i64],
    kind: Option<&str>,
    reference: Option<(Parent, i64)>,
    terms: &[String],
    phrase: &str,
    offset: u32,
    size: u8,
) -> StoreResult<Value> {
    if size == 0 || size > 100 || terms.len() > 32 {
        return Err("Invalid search page.".into());
    }
    let projects = json!(projects);
    let limit = u16::from(size).saturating_add(1);
    let mut items = if let Some((parent, iid)) = reference {
        rows(
            &mut db.prepare_cached(
                "SELECT project,parent,iid,note,kind,title,content,updated,3,thread FROM records
            WHERE parent=?2 AND iid=?3 AND note=0 AND project IN (SELECT value FROM json_each(?1))
            AND (?4 IS NULL OR kind=?4) ORDER BY updated DESC, project, iid LIMIT ?5 OFFSET ?6",
            )?,
            params![projects, parent.name(), iid, kind, limit, offset],
            candidate,
        )?
    } else if terms.is_empty() {
        json!([])
    } else {
        let mut query = db.prepare_cached("SELECT project,parent,iid,note,kind,records.title,records.content,updated,
            CASE WHEN instr(records.title, ?3)>0 THEN 3 WHEN instr(records.content, ?3)>0 THEN 2 ELSE 0 END AS rank,thread
            FROM search_fts JOIN records ON records.id=search_fts.rowid
            WHERE search_fts MATCH ?1 AND project IN (SELECT value FROM json_each(?2)) AND (?4 IS NULL OR kind=?4)
            ORDER BY rank DESC, updated DESC, project, parent, iid, note LIMIT ?5 OFFSET ?6")?;
        let primary = match_expression(
            &terms
                .iter()
                .map(|term| vec![term.clone()])
                .collect::<Vec<_>>(),
        );
        let exact = rows(
            &mut query,
            params![primary, projects, phrase, kind, limit, offset],
            candidate,
        )?;
        if exact.as_array().is_some_and(Vec::is_empty) && offset == 0 {
            let fuzzy = match_expression(&fuzzy_terms(db, terms)?);
            if fuzzy == primary {
                exact
            } else {
                rows(
                    &mut query,
                    params![fuzzy, projects, phrase, kind, limit, offset],
                    candidate,
                )?
            }
        } else {
            exact
        }
    };
    let items = items.as_array_mut().ok_or(UNAVAILABLE)?;
    let has_more = items.len() > usize::from(size);
    items.truncate(usize::from(size));
    Ok(json!({ "items":items, "hasMore":has_more }))
}

#[allow(
    clippy::too_many_arguments,
    clippy::too_many_lines,
    reason = "The index selection and query bindings depend on the same search request"
)]
fn filtered_search(
    db: &Sqlite,
    projects: &[i64],
    kind: Option<&str>,
    reference: Option<(Parent, i64)>,
    terms: &[String],
    phrase: &str,
    offset: u32,
    size: u8,
    filters: &Value,
) -> StoreResult<Value> {
    if size == 0 || size > 100 || terms.len() > 32 {
        return Err("Invalid search page.".into());
    }
    if projects.is_empty() || reference.is_none() && terms.is_empty() && !phrase.is_empty() {
        return Ok(json!({ "items": [], "hasMore": false }));
    }
    let text = reference.is_none() && !terms.is_empty();
    let author = filters.get("author").and_then(Value::as_i64);
    let single = projects.len() == 1;
    let prefix = if text {
        "search_fts JOIN records AS hit ON hit.id=search_fts.rowid"
    } else if reference.is_some() {
        "records AS hit INDEXED BY records_ref"
    } else if author.is_some() {
        "records AS hit INDEXED BY search_author_recent"
    } else if single {
        "records AS hit INDEXED BY search_project_recent"
    } else if kind.is_some() {
        "records AS hit INDEXED BY search_kind_recent"
    } else {
        "records AS hit INDEXED BY search_recent"
    };
    let match_clause = if text { "AND search_fts MATCH ?9" } else { "" };
    let reference_clause = if reference.is_some() {
        "AND hit.parent=?4 AND hit.iid=?5 AND hit.note=0"
    } else {
        ""
    };
    let kind_clause = if kind.is_some() {
        "AND hit.kind=?2"
    } else {
        ""
    };
    let author_clause = if author.is_some() {
        "AND hit.metadata->>'$.author'=?8->>'$.author'"
    } else {
        ""
    };
    let project_clause = if single {
        "hit.project=?1"
    } else {
        "hit.project IN (SELECT value FROM json_each(?1))"
    };
    let has_parent_filters = ["state", "states", "assignee", "label"]
        .into_iter()
        .any(|key| filters.get(key).is_some_and(|value| !value.is_null()));
    let include_comments = kind.is_none() || kind == Some("comment");
    let join_parent = has_parent_filters && include_comments && reference.is_none();
    let join = if join_parent {
        "LEFT JOIN records AS parent ON hit.note<>0 AND parent.project=hit.project AND parent.parent=hit.parent AND parent.iid=hit.iid AND parent.note=0"
    } else {
        ""
    };
    let metadata = if join_parent {
        "coalesce(parent.metadata,hit.metadata)"
    } else {
        "hit.metadata"
    };
    let rank = if text {
        "CASE WHEN instr(hit.title,?3)>0 THEN 3 WHEN instr(hit.content,?3)>0 THEN 2 ELSE 0 END"
    } else {
        "0"
    };
    let order = if text { "rank DESC, " } else { "" };
    let sql = format!("SELECT hit.project,hit.parent,hit.iid,hit.note,hit.kind,hit.title,hit.content,hit.updated,
        {rank} AS rank,hit.thread
        FROM {prefix} {join}
        WHERE {project_clause} {kind_clause} {reference_clause} {author_clause}
        AND CASE WHEN json_type(?8,'$.states')='array'
            THEN json_array_length(?8,'$.states')=0 OR {metadata}->>'$.state' IN (SELECT value FROM json_each(?8,'$.states'))
            ELSE ?8->>'$.state' IS NULL OR {metadata}->>'$.state'=?8->>'$.state'
        END
        AND (?8->>'$.assignee' IS NULL OR EXISTS (SELECT 1 FROM json_each({metadata},'$.assignees') WHERE value=?8->>'$.assignee'))
        AND (?8->>'$.label' IS NULL OR EXISTS (SELECT 1 FROM json_each({metadata},'$.labels') WHERE value=?8->>'$.label'))
        AND (?8->>'$.updatedFrom' IS NULL OR julianday(hit.updated)>=julianday(?8->>'$.updatedFrom'))
        AND (?8->>'$.updatedTo' IS NULL OR julianday(hit.updated)<julianday(?8->>'$.updatedTo'))
        {match_clause} ORDER BY {order}hit.updated DESC,hit.project,hit.parent,hit.iid,hit.note
        LIMIT ?6 OFFSET ?7");
    let mut statement = db.prepare_cached(&sql)?;
    let projects = if single {
        json!(projects.first())
    } else {
        json!(projects)
    };
    let parent = reference.map(|(kind, _)| kind.name());
    let iid = reference.map(|(_, id)| id);
    let limit = u16::from(size).saturating_add(1);
    let mut items = if text {
        let primary = match_expression(
            &terms
                .iter()
                .map(|term| vec![term.clone()])
                .collect::<Vec<_>>(),
        );
        let exact = rows(
            &mut statement,
            params![
                projects, kind, phrase, parent, iid, limit, offset, filters, primary
            ],
            candidate,
        )?;
        if exact.as_array().is_some_and(Vec::is_empty) && offset == 0 {
            let fuzzy = match_expression(&fuzzy_terms(db, terms)?);
            if fuzzy == primary {
                exact
            } else {
                rows(
                    &mut statement,
                    params![
                        projects, kind, phrase, parent, iid, limit, offset, filters, fuzzy
                    ],
                    candidate,
                )?
            }
        } else {
            exact
        }
    } else {
        rows(
            &mut statement,
            params![projects, kind, phrase, parent, iid, limit, offset, filters],
            candidate,
        )?
    };
    let items = items.as_array_mut().ok_or(UNAVAILABLE)?;
    let has_more = items.len() > usize::from(size);
    items.truncate(usize::from(size));
    Ok(json!({"items":items,"hasMore":has_more}))
}

#[tauri::command]
pub async fn prism_direct_index(
    app: AppHandle,
    generation: u64,
    query: Query,
) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Desktop>();
        let separate = match query {
            Query::Overview { .. } => Some(&state.direct.index_overviews),
            Query::Workspace { .. } | Query::Search { .. } => Some(&state.direct.index_queries),
            _ => None,
        };
        let mut slot = separate
            .unwrap_or(&state.direct.index)
            .lock()
            .map_err(|_| UNAVAILABLE)?;
        let connection = state
            .direct
            .get()?
            .filter(|entry| entry.generation == generation)
            .ok_or("The GitLab connection changed.")?;
        let user = connection
            .verified_user
            .ok_or("Verify the GitLab connection before reading its index.")?;
        let scope = hex::encode(Sha256::digest(format!("{user}:{}", connection.base)));
        if slot.as_ref().is_none_or(|index| index.scope != scope) {
            if separate.is_some() {
                let mut writer = state.direct.index.lock().map_err(|_| UNAVAILABLE)?;
                if writer.as_ref().is_none_or(|index| index.scope != scope) {
                    *writer =
                        Some(Index::open(&app, &connection, user, scope).map_err(|_| UNAVAILABLE)?);
                }
                *slot = Some(
                    writer
                        .as_ref()
                        .ok_or(UNAVAILABLE)?
                        .reader()
                        .map_err(|_| UNAVAILABLE)?,
                );
            } else {
                *slot = Some(Index::open(&app, &connection, user, scope).map_err(|_| UNAVAILABLE)?);
            }
        }
        let result = slot
            .as_mut()
            .ok_or(UNAVAILABLE)?
            .query(query)
            .map_err(|_| UNAVAILABLE)?;
        drop(slot);
        if !state.direct.get()?.is_some_and(|entry| {
            entry.generation == generation && entry.verified_user == Some(user)
        }) {
            return Err("The GitLab connection changed.".into());
        }
        Ok(result)
    })
    .await
    .map_err(|_| UNAVAILABLE.to_owned())?
}

#[cfg(test)]
#[allow(
    clippy::panic_in_result_fn,
    reason = "Tests use assertions and propagate fixture setup errors"
)]
mod tests {
    use super::*;

    fn fixture() -> StoreResult<Index> {
        let directory = tempfile::tempdir()?;
        let path = directory.path().join("gitlab.db");
        let key = "a3".repeat(32);
        let db = open_db(&path, &key)?;
        Ok(Index {
            scope: String::new(),
            db,
            path,
            key,
            _temporary: Some(directory),
        })
    }

    fn doc(iid: i64, confidential: bool) -> Document {
        Document {
            iid,
            kind: "issue".into(),
            title: "cafe cache".into(),
            content: "cafe cache lookup".into(),
            updated: "2025-01-05T00:00:00Z".into(),
            removed: false,
            note_count: Some(1),
            metadata: None,
            issue: Some(json!({
                "projectId": 7, "iid": iid, "title": "Café cache", "project": "Team", "confidential": confidential,
                "state": "opened", "createdAt": "2025-01-03T00:00:00Z", "dueDate": "2025-01-04",
                "assignees": [{ "id": 23, "name": "Alex", "username": "alex" }],
                "labels": ["In progress"], "milestone": { "id": 17, "title": "Platform | Sprint" }
            })),
        }
    }

    #[test]
    fn index_scopes_pages_and_preserves_search_and_comment_checkpoints() -> StoreResult<()> {
        let mut index = fixture()?;
        let date = "2025-01-06T00:00:00Z";
        let scan = json!({"before":date,"next":"next-page","full":true});
        index.batch(
            7,
            Parent::Issue,
            &[doc(4, false), doc(5, true)],
            &scan,
            None,
        )?;
        index.notes(
            7,
            Parent::Issue,
            4,
            date,
            &[Note {
                id: 46,
                author: None,
                thread: "first".into(),
                content: "review follow up".into(),
                updated: date.into(),
            }],
        )?;
        let checkpoint = index.query(Query::Checkpoints { projects: vec![7] })?;
        assert_eq!(
            checkpoint.pointer("/0/scan/next"),
            Some(&json!("next-page"))
        );

        let page = index.workspace(&[7], &[], &Filters::default(), None, 0, 25)?;
        assert_eq!(page.pointer("/items/0/iid"), Some(&json!(4)));
        assert_eq!(page.pointer("/items/1"), None);
        let filters = Filters {
            assignee: Some(23),
            milestone: Some(17),
            q: Some("#5".into()),
            ..Filters::default()
        };
        let filtered = index.workspace(&[7], &[7], &filters, None, 0, 25)?;
        assert_eq!(filtered.pointer("/items/0/iid"), Some(&json!(5)));

        let stats = index.overview(&[7], &[], &Filters::default(), "2024-12-30", "2025-01-06")?;
        assert_eq!(stats.pointer("/counts/overdue"), Some(&json!(1)));
        assert_eq!(
            stats.pointer("/activity/0/week"),
            Some(&json!("2024-12-30"))
        );
        assert_eq!(stats.pointer("/workload/0/person/id"), Some(&json!(23)));

        let comment = search(
            &index.db,
            &[7],
            Some("comment"),
            None,
            &["folow".into()],
            "folow",
            0,
            20,
        )?;
        assert_eq!(comment.pointer("/items/0/doc/noteId"), Some(&json!(46)));
        let scoped = search(
            &index.db,
            &[8],
            None,
            None,
            &["cache".into()],
            "cache",
            0,
            20,
        )?;
        assert_eq!(scoped.pointer("/items"), Some(&json!([])));

        let reconcile = "2025-02-02T00:00:00Z";
        index.batch(
            7,
            Parent::Issue,
            &[doc(5, true)],
            &json!({"updatedAt":reconcile}),
            Some(reconcile),
        )?;
        let removed = search(
            &index.db,
            &[7],
            None,
            Some((Parent::Issue, 4)),
            &[],
            "#4",
            0,
            20,
        )?;
        assert_eq!(removed.pointer("/items"), Some(&json!([])));
        Ok(())
    }

    #[test]
    fn workspace_combines_multi_selection_before_paging() -> StoreResult<()> {
        let mut index = fixture()?;
        index.batch(
            7,
            Parent::Issue,
            &[doc(4, false), doc(5, true)],
            &json!({ "updatedAt": "2025-01-06T00:00:00Z" }),
            None,
        )?;
        let plan: PlanFilters = serde_json::from_value(json!({
            "mode": "all",
            "teams": ["Other", "Platform"],
            "states": ["opened", "closed"],
            "labels": ["Review", "In progress"],
            "anyLabel": true,
        }))?;
        let mut selections = Filters {
            projects: Some(vec![7, 8]),
            assignees: Some(vec![23, 81]),
            milestones: Some(vec![16, 17]),
            ..Filters::default()
        };
        let all = index.workspace(&[7], &[], &selections, Some(&plan), 0, 25)?;
        assert_eq!(all.pointer("/items"), Some(&json!([])));
        selections.any_assignee = true;
        let either = index.workspace(&[7], &[], &selections, Some(&plan), 0, 1)?;
        assert_eq!(either.pointer("/items/0/iid"), Some(&json!(4)));
        assert_eq!(either.pointer("/hasMore"), Some(&json!(false)));
        let stats = index.overview(&[7], &[], &selections, "2024-12-30", "2025-01-06")?;
        assert_eq!(stats.pointer("/counts/open"), Some(&json!(1)));
        Ok(())
    }

    #[test]
    fn advanced_search_filters_parents_and_comments_before_paging() -> StoreResult<()> {
        let mut index = fixture()?;
        let date = "2025-01-06T00:00:00Z";
        let mut matched = doc(4, false);
        matched.metadata = Some(json!({
            "state": "opened", "author": 11, "assignees": [23], "labels": ["Review"]
        }));
        let mut different = doc(5, false);
        different.metadata = Some(json!({
            "state": "closed", "author": 99, "assignees": [81], "labels": ["Review"]
        }));
        different.updated = date.into();
        let checkpoint = json!({"updatedAt":date});
        index.batch(7, Parent::Issue, &[matched, different], &checkpoint, None)?;
        index.notes(
            7,
            Parent::Issue,
            4,
            date,
            &[Note {
                id: 46,
                author: Some(31),
                thread: "first".into(),
                content: "release audit".into(),
                updated: date.into(),
            }],
        )?;
        let filters = json!({
            "state":"opened", "assignee":23, "label":"Review",
            "updatedFrom":"2025-01-05T00:00:00Z", "updatedTo":"2025-01-07T00:00:00Z"
        });
        let both = filtered_search(&index.db, &[7], None, None, &[], "", 0, 1, &filters)?;
        assert_eq!(both.pointer("/items/0/doc/noteId"), Some(&json!(46)));
        assert_eq!(both.pointer("/hasMore"), Some(&json!(true)));
        let next = filtered_search(&index.db, &[7], None, None, &[], "", 1, 1, &filters)?;
        assert_eq!(next.pointer("/items/0/doc/iid"), Some(&json!(4)));
        assert_eq!(next.pointer("/items/0/doc/noteId"), Some(&Value::Null));
        assert_eq!(next.pointer("/hasMore"), Some(&json!(false)));
        let combined = filtered_search(
            &index.db,
            &[7],
            Some("issue"),
            None,
            &[],
            "",
            0,
            10,
            &json!({ "states": ["opened", "closed"] }),
        )?;
        assert_eq!(combined.pointer("/items/0/doc/iid"), Some(&json!(5)));
        assert_eq!(combined.pointer("/items/1/doc/iid"), Some(&json!(4)));
        let comment = filtered_search(
            &index.db,
            &[7],
            Some("comment"),
            None,
            &["audit".into()],
            "audit",
            0,
            1,
            &json!({ "author":31, "assignee":23 }),
        )?;
        assert_eq!(comment.pointer("/items/0/doc/noteId"), Some(&json!(46)));
        let excluded = filtered_search(
            &index.db,
            &[7],
            Some("comment"),
            None,
            &["audit".into()],
            "audit",
            0,
            1,
            &json!({ "author":11, "updatedTo":date }),
        )?;
        assert_eq!(excluded.pointer("/items"), Some(&json!([])));
        let scope = filtered_search(
            &index.db,
            &[8],
            None,
            Some((Parent::Issue, 4)),
            &[],
            "#4",
            0,
            1,
            &filters,
        )?;
        assert_eq!(scope.pointer("/items"), Some(&json!([])));
        Ok(())
    }

    #[test]
    fn upgrades_legacy_search_without_losing_items_or_checkpoints() -> StoreResult<()> {
        let directory = tempfile::tempdir()?;
        let path = directory.path().join("legacy.db");
        let key = "a3".repeat(32);
        let legacy = Sqlite::open(&path)?;
        configure_db(&legacy, &key)?;
        legacy.execute_batch(SCHEMA)?;
        legacy.execute_batch(r#"INSERT INTO records(project,parent,iid,kind,title,updated)
            VALUES(7,'issue',4,'issue','legacy audit','2025-01-05T00:00:00Z');
            INSERT INTO scans(project,parent,state) VALUES(7,'issue','{"updatedAt":"2025-01-05T00:00:00Z"}');"#)?;
        drop(legacy);
        let current = open_db(&path, &key)?;
        let result = search(&current, &[7], None, None, &["audit".into()], "audit", 0, 1)?;
        assert_eq!(result.pointer("/items/0/doc/iid"), Some(&json!(4)));
        let checkpoint = checkpoints(&current, &[7])?;
        assert_eq!(
            checkpoint.pointer("/0/scan/updatedAt"),
            Some(&json!("2025-01-05T00:00:00Z"))
        );
        assert_eq!(checkpoint.pointer("/0/scan/metadataVersion"), None);
        drop(current);
        open_db(&path, &key)?;
        Ok(())
    }

    #[test]
    fn local_database_reopens_with_only_the_correct_key() -> StoreResult<()> {
        let directory = tempfile::tempdir()?;
        let path = directory.path().join("reopen.db");
        let key = "2b".repeat(32);
        let db = open_db(&path, &key)?;
        db.execute(
            "INSERT INTO scans VALUES(7,'issue','{\"updatedAt\":\"2025-01-01\"}')",
            [],
        )?;
        drop(db);
        let header = fs::read(&path)?;
        assert!(!header.starts_with(b"SQLite format 3"));
        assert!(open_db(&path, &"4b".repeat(32)).is_err());
        let db = open_db(&path, &key)?;
        assert_eq!(
            checkpoints(&db, &[7])?.pointer("/0/scan/updatedAt"),
            Some(&json!("2025-01-01"))
        );
        Ok(())
    }

    #[test]
    #[ignore = "Builds an encrypted 2.2 million item desktop index"]
    fn desktop_index_load() -> StoreResult<()> {
        let index = fixture()?;
        let began = std::time::Instant::now();
        for block in 0..44_i64 {
            index.db.execute("INSERT INTO records(project,parent,iid,kind,title,content,updated,issue,metadata)
                WITH RECURSIVE seq(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seq WHERE n<50000),
                    items AS (SELECT n+50000*?1 AS id,(n+50000*?1)%1200+1 AS project FROM seq)
                SELECT project, CASE WHEN id<=1200000 THEN 'issue' ELSE 'merge_request' END, id,
                    CASE WHEN id<=1200000 THEN 'issue' ELSE 'merge_request' END, 'fixture item '||id,
                    CASE WHEN id%50000=0 THEN 'quarterly release audit' ELSE 'planning and engineering backlog' END,
                    '2025-01-06T00:00:00Z',
                    CASE WHEN id<=1200000 THEN json_object('projectId', project, 'iid', id, 'state', 'opened',
                        'title','fixture item '||id,'project','fixture','labels',json('[]'),'assignees',json('[]'),'confidential',0) END,
                    json_object('state','opened','author',id%100+1,'assignees',json('[23]'),'labels',json('[\"Release\"]'))
                FROM items", [block])?;
        }
        let projects: Vec<i64> = (1..=1200).collect();
        let indexed_in = began.elapsed();
        let page_started = std::time::Instant::now();
        let page = index.workspace(&projects, &[], &Filters::default(), None, 0, 25)?;
        let page_took = page_started.elapsed();
        let search_started = std::time::Instant::now();
        let matched = search(
            &index.db,
            &projects,
            None,
            None,
            &["quarterly".into(), "audit".into()],
            "quarterly audit",
            0,
            20,
        )?;
        let search_took = search_started.elapsed();
        let filtered_started = std::time::Instant::now();
        let filtered = filtered_search(
            &index.db,
            &projects,
            Some("merge_request"),
            None,
            &[],
            "",
            0,
            20,
            &json!({ "state":"opened", "label":"Release", "author":1, "assignee":23 }),
        )?;
        let filtered_took = filtered_started.elapsed();
        assert_eq!(
            filtered
                .get("items")
                .and_then(Value::as_array)
                .map(Vec::len),
            Some(20)
        );
        assert_eq!(
            page.get("items").and_then(Value::as_array).map(Vec::len),
            Some(25)
        );
        assert_eq!(
            matched.get("items").and_then(Value::as_array).map(Vec::len),
            Some(20)
        );
        eprintln!(
            "indexing {indexed_in:?}, first page {page_took:?}, selective text query {search_took:?}, filters without text {filtered_took:?}"
        );
        Ok(())
    }
}
