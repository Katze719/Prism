use base64::Engine as _;
use futures_util::future::AbortHandle;
use reqwest::{Client, Method, Response, header::HeaderValue};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::sync::{
    Mutex, MutexGuard,
    atomic::{AtomicU64, Ordering},
};
use std::{collections::HashMap, io::Read as _};
use tauri::{AppHandle, State};
use url::Url;

use crate::Desktop;

#[path = "direct_cache.rs"]
pub mod cache;
#[path = "direct_cherry_pick.rs"]
pub mod cherry_pick;
#[path = "direct_index.rs"]
pub mod index;
#[path = "direct_oauth.rs"]
pub mod oauth;

const SERVICE: &str = "org.prismworkspace.desktop.gitlab";
const GANTT_LIMIT: usize = 12_000_000;
const JSON_LIMIT: usize = 64 * 1024 * 1024;

#[derive(Default)]
/// Owns the active GitLab connection and serializes credential changes.
pub struct Direct {
    connection: Mutex<ConnectionState>,
    generation: AtomicU64,
    oauth_attempt: Mutex<Option<oauth::Cancellation>>,
    oauth_refresh: tauri::async_runtime::Mutex<()>,
    requests: Mutex<HashMap<(u64, u64), AbortHandle>>,
    index: Mutex<Option<index::Index>>,
    index_queries: Mutex<Option<index::Index>>,
    index_overviews: Mutex<Option<index::Index>>,
}

#[derive(Default)]
enum ConnectionState {
    #[default]
    Unloaded,
    Disconnected,
    Connected(Box<Connection>),
}

#[derive(Clone)]
struct Connection {
    base: Url,
    token: String,
    persisted: bool,
    writable: bool,
    generation: u64,
    oauth: Option<oauth::Session>,
    cache_key: Option<String>,
    verified_user: Option<u64>,
}

#[derive(Serialize, Deserialize)]
struct StoredConnection {
    url: String,
    token: String,
    #[serde(default)]
    writable: bool,
    #[serde(default)]
    oauth: Option<oauth::Session>,
    #[serde(default)]
    cache_key: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
/// Connection metadata the desktop UI can read without retrieving credentials.
pub struct DirectInfo {
    gitlab_url: Option<String>,
    persisted: bool,
    writable: bool,
    generation: u64,
    oauth: bool,
    workspace_ai: Option<bool>,
}

#[derive(Serialize)]
/// GitLab response data and the headers the desktop reader uses for pagination and retries.
pub struct DirectResponse {
    status: u16,
    headers: Vec<(String, String)>,
    body: Value,
    bytes: usize,
}

#[derive(Deserialize)]
struct TokenInfo {
    user_id: u64,
    scopes: Vec<String>,
    active: bool,
    revoked: bool,
}

#[derive(Deserialize)]
struct Identity {
    id: u64,
    name: String,
    username: String,
    #[serde(default)]
    bot: bool,
}

impl Direct {
    fn entry() -> Result<keyring::Entry, keyring::Error> {
        keyring::Entry::new(SERVICE, "default")
    }

    fn load(&self) -> Option<Connection> {
        let stored = Self::entry().ok()?.get_password().ok()?;
        let stored: StoredConnection = serde_json::from_str(&stored).ok()?;
        let mut connection = Connection {
            base: instance(&stored.url).ok()?,
            token: stored.token,
            persisted: true,
            writable: stored.writable,
            generation: self.next_generation()?,
            oauth: stored.oauth,
            cache_key: stored.cache_key,
            verified_user: None,
        };
        if connection.cache_key.is_none() {
            connection.cache_key = cache::new_key();
            if !Self::persist(&connection) {
                connection.cache_key = None;
            }
        }
        Some(connection)
    }

    fn current(&self) -> Result<MutexGuard<'_, ConnectionState>, String> {
        let mut state = self
            .connection
            .lock()
            .map_err(|_| "GitLab connection unavailable.")?;
        if matches!(*state, ConnectionState::Unloaded) {
            *state = self
                .load()
                .map_or(ConnectionState::Disconnected, |connection| {
                    ConnectionState::Connected(Box::new(connection))
                });
        }
        Ok(state)
    }

    fn next_generation(&self) -> Option<u64> {
        self.generation
            .try_update(Ordering::Relaxed, Ordering::Relaxed, |value| {
                value.checked_add(1)
            })
            .ok()?
            .checked_add(1)
    }

    fn get(&self) -> Result<Option<Connection>, String> {
        Ok(match &*self.current()? {
            ConnectionState::Connected(value) => Some(value.as_ref().clone()),
            _ => None,
        })
    }

    /// Returns the active GitLab origin and base path, or an error if the connection lock is poisoned.
    pub fn base(&self) -> Result<Option<Url>, String> {
        Ok(self.get()?.map(|connection| connection.base))
    }

    pub fn developer_identity(&self) -> Result<(Url, u64, u64), String> {
        let connection = self.get()?.ok_or("Connect a GitLab account first.")?;
        let user = connection
            .verified_user
            .ok_or("Wait for GitLab to verify your account.")?;
        Ok((connection.base, user, connection.generation))
    }

    fn info(&self) -> Result<DirectInfo, String> {
        Ok(match self.get()? {
            Some(connection) => DirectInfo {
                gitlab_url: Some(connection.base.to_string()),
                persisted: connection.persisted,
                writable: connection.writable,
                generation: connection.generation,
                oauth: connection.oauth.is_some(),
                workspace_ai: ai_target().map(|_| true),
            },
            None => DirectInfo {
                gitlab_url: None,
                persisted: false,
                writable: false,
                generation: 0,
                oauth: false,
                workspace_ai: None,
            },
        })
    }

    fn save(
        &self,
        base: Url,
        token: String,
        writable: bool,
        oauth: Option<oauth::Session>,
    ) -> Result<DirectInfo, String> {
        let mut state = self.current()?;
        let gitlab_url = Some(base.to_string());
        let generation = self
            .next_generation()
            .ok_or("GitLab connection generation exhausted.")?;
        let has_oauth = oauth.is_some();
        let mut connection = Connection {
            base,
            token,
            persisted: false,
            writable,
            generation,
            oauth,
            cache_key: cache::new_key(),
            verified_user: None,
        };
        let persisted = Self::persist(&connection);
        if !persisted && matches!(&*state, ConnectionState::Connected(value) if value.persisted) {
            return Err(
                "Unlock your system keychain to replace the saved GitLab connection.".into(),
            );
        }
        connection.persisted = persisted;
        *state = ConnectionState::Connected(Box::new(connection));
        drop(state);
        Ok(DirectInfo {
            gitlab_url,
            persisted,
            writable,
            generation,
            oauth: has_oauth,
            workspace_ai: ai_target().map(|_| true),
        })
    }

    fn persist(connection: &Connection) -> bool {
        let stored = serde_json::to_string(&StoredConnection {
            url: connection.base.to_string(),
            token: connection.token.clone(),
            writable: connection.writable,
            oauth: connection.oauth.clone(),
            cache_key: connection.cache_key.clone(),
        });
        stored.is_ok_and(|data| {
            Self::entry()
                .and_then(|entry| entry.set_password(&data))
                .is_ok()
        })
    }

    fn disconnect(&self) -> Result<(), String> {
        let mut state = self.current()?;
        if matches!(&*state, ConnectionState::Connected(value) if value.persisted) {
            match Self::entry().and_then(|entry| entry.delete_credential()) {
                Ok(()) | Err(keyring::Error::NoEntry) => (),
                Err(_) => {
                    return Err(
                        "Unlock your system keychain to remove the GitLab connection.".into(),
                    );
                }
            }
        }
        *state = ConnectionState::Disconnected;
        drop(state);
        Ok(())
    }

    fn verify_cache_identity(&self, generation: u64, user: Option<u64>) -> Result<(), String> {
        let mut state = self.current()?;
        let ConnectionState::Connected(connection) = &mut *state else {
            return Ok(());
        };
        if connection.generation != generation {
            return Ok(());
        }
        connection.verified_user = user;
        if user.is_some() && connection.persisted && connection.cache_key.is_none() {
            connection.cache_key = cache::new_key();
            if !Self::persist(connection) {
                connection.cache_key = None;
            }
        }
        drop(state);
        Ok(())
    }
}

fn instance(value: &str) -> Result<Url, String> {
    let mut url = Url::parse(value.trim()).map_err(|_| "Enter the full GitLab URL.")?;
    let local_test = url.scheme() == "http"
        && matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
    if (url.scheme() != "https" && !local_test)
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(
            "Enter a GitLab HTTPS URL or a local loopback HTTP URL without credentials or query parameters."
                .into(),
        );
    }
    if !url.path().ends_with('/') {
        let mut segments = url
            .path_segments_mut()
            .map_err(|()| "Invalid GitLab URL.")?;
        segments.push("");
    }
    Ok(url)
}

fn positive_id(value: &str) -> bool {
    !value.is_empty()
        && value.bytes().all(|byte| byte.is_ascii_digit())
        && value.parse::<u64>().is_ok_and(|id| id > 0)
}

fn target_url(base: &Url, requested: &str) -> Result<(Url, String), String> {
    let invalid = "Invalid GitLab endpoint.";
    let target = Url::parse(requested).map_err(|_| invalid)?;
    let root = base.join("api/v4/").map_err(|_| invalid)?;
    if target.origin() != root.origin()
        || target.fragment().is_some()
        || !target.username().is_empty()
        || target.password().is_some()
    {
        return Err(invalid.into());
    }
    let graphql = base.join("api/graphql").map_err(|_| invalid)?;
    let path = if target.path() == graphql.path() {
        "graphql"
    } else {
        target.path().strip_prefix(root.path()).ok_or(invalid)?
    };
    let path = path.to_owned();
    Ok((target, path))
}

fn read_url(base: &Url, requested: &str) -> Result<Url, String> {
    let (target, path) = target_url(base, requested)?;
    let parts: Vec<_> = path.split('/').collect();
    let list = match parts.as_slice() {
        ["users"] => return username_lookup(target),
        ["issues" | "todos" | "merge_requests" | "groups" | "projects"] => true,
        ["groups", id, "projects"] if positive_id(id) => true,
        [
            "projects" | "groups",
            id,
            "issues" | "merge_requests" | "milestones",
        ] if positive_id(id) => true,
        ["projects", id, "users" | "labels" | "protected_branches"] if positive_id(id) => true,
        ["projects", id, "packages"] if positive_id(id) => true,
        ["projects", id, "repository", "branches"] if positive_id(id) => true,
        ["projects", id, "repository", "merge_base"] if positive_id(id) => {
            return if rebase_merge_base_query(&target) {
                Ok(target)
            } else {
                Err("Invalid GitLab merge base query.".into())
            };
        }
        ["projects", id, "issues", iid, "related_merge_requests"]
            if positive_id(id) && positive_id(iid) =>
        {
            true
        }
        [
            "projects",
            id,
            "issues" | "merge_requests",
            iid,
            "discussions" | "participants",
        ] if positive_id(id) && positive_id(iid) => true,
        [
            "projects",
            id,
            "merge_requests",
            iid,
            "versions" | "diffs" | "notes",
        ]
        | ["projects", id, "pipelines", iid, "jobs"]
            if positive_id(id) && positive_id(iid) =>
        {
            true
        }
        ["projects", id, "merge_requests", iid, "versions", version]
            if positive_id(id) && positive_id(iid) && positive_id(version) =>
        {
            false
        }
        ["projects", id, "jobs", job, "trace"] if positive_id(id) && positive_id(job) => false,
        ["user" | "notification_settings"] => false,
        ["projects", id] if positive_id(id) => false,
        ["projects" | "groups", id, "notification_settings"] if positive_id(id) => false,
        parts if package_download(parts) => false,
        ["groups", id] if positive_id(id) => false,
        ["projects" | "groups", id, "members", "all", user]
            if positive_id(id) && positive_id(user) =>
        {
            false
        }
        ["projects", id, "merge_requests", iid] if positive_id(id) && positive_id(iid) => {
            return match target.query() {
                None
                | Some(
                    "include_rebase_in_progress=true"
                    | "include_rebase_in_progress=true&include_diverged_commits_count=true",
                ) => Ok(target),
                _ => Err("Invalid GitLab read query.".into()),
            };
        }
        ["projects", id, "issues", iid]
        | ["projects" | "groups", id, "milestones", iid]
        | ["projects", id, "issues", iid, "links" | "time_stats"]
            if positive_id(id) && positive_id(iid) =>
        {
            false
        }
        [
            "projects",
            id,
            "issues" | "merge_requests",
            iid,
            "discussions",
            thread,
        ] if positive_id(id) && positive_id(iid) && discussion_id(thread) => false,
        _ => return Err("Invalid GitLab read endpoint.".into()),
    };
    if target
        .query_pairs()
        .any(|(key, _)| !list || !read_query_key(&key))
    {
        return Err("Invalid GitLab read query.".into());
    }
    Ok(target)
}

fn username_lookup(target: Url) -> Result<Url, String> {
    let exact = {
        let mut query = target.query_pairs();
        matches!((query.next(), query.next()), (Some((key, name)), None) if key == "username" && valid_username(&name))
    };
    if exact {
        Ok(target)
    } else {
        Err("Invalid GitLab username lookup.".into())
    }
}

fn read_query_key(key: &str) -> bool {
    matches!(
        key,
        "page"
            | "per_page"
            | "scope"
            | "state"
            | "non_archived"
            | "order_by"
            | "sort"
            | "search"
            | "iids[]"
            | "action"
            | "assignee_id"
            | "author_id"
            | "labels"
            | "archived"
            | "membership"
            | "min_access_level"
            | "all_available"
            | "pagination"
            | "cursor"
            | "id_after"
            | "id_before"
            | "updated_after"
            | "updated_before"
            | "created_after"
            | "created_before"
            | "milestone"
            | "issue_type"
            | "include_subgroups"
            | "with_shared"
            | "with_issues_enabled"
            | "include_ancestors"
            | "include_ancestor_groups"
            | "in"
            | "package_type"
            | "package_name"
    )
}

fn rebase_merge_base_query(target: &Url) -> bool {
    let mut query = target.query_pairs();
    matches!(
        (query.next(), query.next(), query.next()),
        (Some((first, sha)), Some((second, reference)), None)
            if first == "refs[]" && second == "refs[]" && git_sha(&sha)
                && reference.strip_prefix("refs/heads/").is_some_and(|branch|
                    repo_path(branch)
                        && !branch.contains("..")
                        && !branch.contains(['~', '^', '?', '*', '['])
                        && !branch.bytes().any(|byte| byte.is_ascii_control() || byte == b' ')
                )
    )
}

fn valid_username(name: &str) -> bool {
    (1..=255).contains(&name.len())
        && name
            .as_bytes()
            .first()
            .is_some_and(|byte| byte.is_ascii_alphanumeric() || *byte == b'_')
        && name
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"_.-".contains(&byte))
}

fn package_part(value: &str) -> bool {
    (1..=128).contains(&value.len())
        && value
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_alphanumeric)
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"_.-".contains(&byte))
}

fn package_download(parts: &[&str]) -> bool {
    matches!(parts, ["projects", id, "packages", "generic", name, version, file]
        if positive_id(id) && package_part(name) && package_part(version) && package_part(file))
}

fn discussion_id(value: &str) -> bool {
    (1..=128).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
}

fn only_fields(body: Option<&Value>, allowed: &[&str]) -> bool {
    body.and_then(Value::as_object).is_some_and(|object| {
        !object.is_empty() && object.keys().all(|key| allowed.contains(&key.as_str()))
    })
}

fn permission_query(body: Option<&Value>) -> bool {
    let Some(data) = body.filter(|data| only_fields(Some(data), &["query", "variables"])) else {
        return false;
    };
    let (Some(query), Some(variables)) = (
        data.get("query").and_then(Value::as_str),
        data.get("variables"),
    ) else {
        return false;
    };
    let query: String = query.chars().filter(|c| !c.is_ascii_whitespace()).collect();
    if !only_fields(Some(variables), &["path", "iid"])
        || !variables
            .get("path")
            .and_then(Value::as_str)
            .is_some_and(|value| !value.is_empty() && value.len() <= 1024)
        || !variables
            .get("iid")
            .and_then(Value::as_str)
            .is_some_and(positive_id)
    {
        return false;
    }
    [
        "queryPrismWorkPermissions($path:ID!,$iid:String!){project(fullPath:$path){item:issue(iid:$iid){userPermissions{updateIssuecreateNoteadminIssue}}}}",
        "queryPrismWorkPermissions($path:ID!,$iid:String!){project(fullPath:$path){item:mergeRequest(iid:$iid){userPermissions{updateMergeRequestcreateNote}}}}",
    ].contains(&query.as_str())
}

fn desktop_query(body: Option<&Value>) -> Option<Value> {
    let body = body.filter(|value| only_fields(Some(value), &["operation", "variables"]))?;
    let operation = body.get("operation")?.as_str()?;
    let variables = body.get("variables")?;
    let query = match operation {
        "review_roles" if variables.as_object().is_some_and(serde_json::Map::is_empty) => {
            "query PrismReviewRoles {
                currentUser {
                    authoredMergeRequests(first: 10, state: opened) { nodes { ...PrismReview } pageInfo { hasNextPage } }
                    assignedMergeRequests(first: 10, state: opened) { nodes { ...PrismReview } pageInfo { hasNextPage } }
                    reviewRequestedMergeRequests(first: 10, state: opened) { nodes { ...PrismReview } pageInfo { hasNextPage } }
                }
            }
            fragment PrismReview on MergeRequest { id iid title draft updatedAt webUrl project { id } }"
        }
        "index_merges" if only_fields(Some(variables), &["path", "cursor", "after", "before"])
            && variables.get("path").and_then(Value::as_str).is_some_and(|path| !path.is_empty() && path.len() <= 1024)
            && variables.as_object()?.iter().all(|(name, value)| match name.as_str() {
                "cursor" => value.is_null() || value.as_str().is_some_and(|cursor| cursor.len() <= 4096),
                "after" | "before" => value.is_null() || value.as_str().is_some_and(|time| time.len() <= 35),
                _ => true,
            }) => {
            "query PrismIndexMerges($path: ID!, $cursor: String, $after: Time, $before: Time) {
                project(fullPath: $path) {
                    mergeRequests(first: 50, after: $cursor, sort: CREATED_ASC, updatedAfter: $after, updatedBefore: $before) {
                        nodes { iid title description updatedAt webUrl userNotesCount state author { id } assignees { nodes { id } } labels { nodes { title } } }
                        pageInfo { hasNextPage endCursor }
                    }
                }
            }"
        }
        _ => return None,
    };
    Some(serde_json::json!({ "query": query, "variables": variables }))
}

fn request_url(
    base: &Url,
    requested: &str,
    method: &Method,
    body: Option<&Value>,
    writable: bool,
) -> Result<Url, String> {
    if method == Method::GET && body.is_none() {
        return read_url(base, requested);
    }
    let invalid = "Invalid GitLab write endpoint or payload.";
    let (target, path) = target_url(base, requested)?;
    if target.query().is_some() {
        return Err(invalid.into());
    }
    if method == Method::POST
        && (path == "graphql" && (permission_query(body) || desktop_query(body).is_some())
            || path == "glql" && only_fields(body, &["glql_yaml", "after"]))
    {
        return Ok(target);
    }
    if !writable {
        return Err("This GitLab connection is read-only. Connect with API write access.".into());
    }
    if body.is_some_and(|data| data.to_string().len() > 350_000) {
        return Err(invalid.into());
    }
    if allowed_write(method, &path, body) {
        Ok(target)
    } else {
        Err(invalid.into())
    }
}

// Keep methods, path shapes and mutable fields together so widening a write is visible in review.
fn allowed_write(method: &Method, path: &str, body: Option<&Value>) -> bool {
    let parts: Vec<_> = path.split('/').collect();
    match (method.as_str(), parts.as_slice()) {
        ("PUT", ["projects", id, "notification_settings"]) if positive_id(id) => {
            notification_write(body)
        }
        ("PUT", ["projects", id, "issues", iid]) if positive_id(id) && positive_id(iid) => {
            only_fields(
                body,
                &[
                    "title",
                    "description",
                    "due_date",
                    "state_event",
                    "milestone_id",
                    "assignee_ids",
                    "add_labels",
                    "remove_labels",
                ],
            )
        }
        (verb, ["projects", id, "merge_requests", iid, action @ ..])
            if positive_id(id) && positive_id(iid) =>
        {
            merge_request_write(verb, action, body) || allowed_discussion_write(verb, &parts, body)
        }
        ("PUT", ["projects" | "groups", id, "milestones", iid])
            if positive_id(id) && positive_id(iid) =>
        {
            only_fields(
                body,
                &[
                    "title",
                    "description",
                    "start_date",
                    "due_date",
                    "state_event",
                ],
            )
        }
        ("POST", ["projects", id, "issues"]) if positive_id(id) => only_fields(
            body,
            &[
                "title",
                "description",
                "due_date",
                "assignee_ids",
                "milestone_id",
                "labels",
            ],
        ),
        ("POST", ["projects", id, "issues", iid, "links"])
            if positive_id(id) && positive_id(iid) =>
        {
            only_fields(
                body,
                &["target_project_id", "target_issue_iid", "link_type"],
            ) && body
                .and_then(|data| data.get("link_type"))
                .and_then(Value::as_str)
                == Some("relates_to")
        }
        ("DELETE", ["projects", id, "issues", iid, "links", link])
            if positive_id(id) && positive_id(iid) && positive_id(link) =>
        {
            body.is_none()
        }
        ("POST", ["projects", id, "issues", iid, action])
            if positive_id(id) && positive_id(iid) =>
        {
            issue_action(action, body) || allowed_discussion_write("POST", parts.as_slice(), body)
        }
        (verb, parts) => allowed_discussion_write(verb, parts, body),
    }
}

fn merge_request_write(verb: &str, action: &[&str], body: Option<&Value>) -> bool {
    match (verb, action) {
        ("PUT", []) => only_fields(
            body,
            &[
                "title",
                "description",
                "state_event",
                "add_labels",
                "remove_labels",
                "assignee_ids",
                "reviewer_ids",
                "milestone_id",
            ],
        ),
        ("PUT", ["merge"]) => auto_merge_write(body),
        ("PUT", ["rebase"])
        | ("POST", ["cancel_auto_merge" | "cancel_merge_when_pipeline_succeeds"]) => body.is_none(),
        _ => false,
    }
}

fn auto_merge_write(body: Option<&Value>) -> bool {
    body.is_some_and(|body| {
        only_fields(
            Some(body),
            &["auto_merge", "merge_when_pipeline_succeeds", "sha"],
        ) && body.get("auto_merge").and_then(Value::as_bool) == Some(true)
            && body
                .get("merge_when_pipeline_succeeds")
                .and_then(Value::as_bool)
                == Some(true)
            && body.get("sha").and_then(Value::as_str).is_some_and(git_sha)
    })
}

fn issue_action(action: &str, body: Option<&Value>) -> bool {
    match action {
        "subscribe" | "unsubscribe" | "reset_time_estimate" => body.is_none(),
        "clone" => {
            only_fields(body, &["to_project_id"])
                && body
                    .and_then(|value| value.get("to_project_id"))
                    .and_then(Value::as_u64)
                    .is_some_and(|id| id > 0)
        }
        "time_estimate" | "add_spent_time" => {
            only_fields(body, &["duration"])
                && body
                    .and_then(|value| value.get("duration"))
                    .and_then(Value::as_str)
                    .is_some_and(|value| {
                        (2..=24).contains(&value.len())
                            && value
                                .bytes()
                                .all(|byte| byte.is_ascii_digit() || b"- ms".contains(&byte))
                    })
        }
        _ => false,
    }
}

fn notification_write(body: Option<&Value>) -> bool {
    const EVENTS: &[&str] = &[
        "approver",
        "change_reviewer_merge_request",
        "close_issue",
        "close_merge_request",
        "failed_pipeline",
        "fixed_pipeline",
        "issue_due",
        "merge_merge_request",
        "merge_when_pipeline_succeeds",
        "moved_project",
        "new_epic",
        "new_issue",
        "new_merge_request",
        "new_note",
        "new_release",
        "push_to_merge_request",
        "reassign_issue",
        "reassign_merge_request",
        "reopen_issue",
        "reopen_merge_request",
        "success_pipeline",
    ];
    body.and_then(Value::as_object).is_some_and(|fields| {
        match fields.get("level").and_then(Value::as_str) {
            Some("global") => fields.len() == 1,
            Some("custom") => fields.iter().all(|(key, value)| {
                key == "level" || EVENTS.contains(&key.as_str()) && value.is_boolean()
            }),
            _ => false,
        }
    })
}

fn allowed_discussion_write(verb: &str, path: &[&str], body: Option<&Value>) -> bool {
    let [
        "projects",
        project,
        kind @ ("issues" | "merge_requests"),
        work,
        "discussions",
        suffix @ ..,
    ] = path
    else {
        return false;
    };
    if !positive_id(project) || !positive_id(work) {
        return false;
    }
    if kind == &"merge_requests"
        && verb == "POST"
        && suffix.is_empty()
        && only_fields(body, &["body", "position"])
        && body
            .and_then(|payload| payload.get("body"))
            .is_some_and(Value::is_string)
        && body
            .and_then(|payload| payload.get("position"))
            .is_some_and(diff_position)
    {
        return true;
    }
    if !only_fields(body, &["body"]) {
        return false;
    }
    match (verb, suffix) {
        ("POST", []) => true,
        ("POST", [thread, "notes"]) => discussion_id(thread),
        ("PUT", [thread, "notes", note]) => discussion_id(thread) && positive_id(note),
        _ => false,
    }
}

pub fn git_sha(value: &str) -> bool {
    matches!(value.len(), 40 | 64) && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

pub fn repo_path(value: &str) -> bool {
    value.len() <= 4096
        && !value.contains(['\\', '\0', ':'])
        && value.split('/').all(|segment| {
            !matches!(segment, "" | "." | "..") && !segment.eq_ignore_ascii_case(".git")
        })
}

fn diff_position(position: &Value) -> bool {
    let Some(fields) = position.as_object() else {
        return false;
    };
    let valid_line = |key| {
        fields
            .get(key)
            .and_then(Value::as_u64)
            .is_some_and(|line| line > 0)
    };
    fields.get("position_type").and_then(Value::as_str) == Some("text")
        && ["base_sha", "start_sha", "head_sha"]
            .into_iter()
            .all(|key| fields.get(key).and_then(Value::as_str).is_some_and(git_sha))
        && ["old_path", "new_path"].into_iter().all(|key| {
            fields
                .get(key)
                .and_then(Value::as_str)
                .is_some_and(repo_path)
        })
        && (valid_line("old_line") || valid_line("new_line"))
        && fields.keys().all(|key| match key.as_str() {
            "position_type" | "base_sha" | "start_sha" | "head_sha" | "old_path" | "new_path" => {
                true
            }
            "old_line" | "new_line" => valid_line(key),
            _ => false,
        })
}

async fn trace_body(mut response: Response) -> Result<(Value, usize), String> {
    const LIMIT: usize = 256 * 1024;
    let mut buffer = Vec::new();
    let mut truncated = false;
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "Could not read the GitLab job log.")?
    {
        let remaining = LIMIT.saturating_sub(buffer.len());
        buffer.extend(chunk.iter().take(remaining));
        if chunk.len() > remaining {
            truncated = true;
            break;
        }
    }
    Ok((
        json!({ "text": String::from_utf8_lossy(&buffer), "truncated": truncated }),
        buffer.len(),
    ))
}

async fn authenticated_request(
    client: &Client,
    url: Url,
    token: &str,
    method: Method,
    body: Option<&Value>,
    oauth: bool,
    gzip: bool,
) -> Result<Response, String> {
    let bearer;
    let value = if oauth {
        bearer = format!("Bearer {token}");
        &bearer
    } else {
        token
    };
    let mut credential =
        HeaderValue::from_str(value).map_err(|_| "Enter a valid GitLab access token.")?;
    credential.set_sensitive(true);
    let request = client
        .request(method, url)
        .header("Accept", "application/json")
        .header(
            if oauth {
                "Authorization"
            } else {
                "PRIVATE-TOKEN"
            },
            credential,
        );
    let request = if gzip {
        request.header("Accept-Encoding", "gzip")
    } else {
        request
    };
    let request = match body {
        Some(data) => request.json(data),
        None => request,
    };
    request.send().await.map_err(|_| {
        "Could not reach GitLab. Check the address and your network connection.".to_owned()
    })
}

async fn limited_body(mut response: Response, limit: usize) -> Result<Vec<u8>, String> {
    let mut data = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "Could not read the response.")?
    {
        if chunk.len() > limit.saturating_sub(data.len()) {
            return Err("The response is too large.".into());
        }
        data.extend_from_slice(&chunk);
    }
    Ok(data)
}

async fn gitlab_json(response: Response) -> Result<(Value, usize), String> {
    let gzip = response
        .headers()
        .get("content-encoding")
        .is_some_and(|value| value == "gzip");
    let data = limited_body(response, JSON_LIMIT).await?;
    tauri::async_runtime::spawn_blocking(move || {
        let bytes = data.len();
        let value = if gzip {
            let mut decoder = flate2::read::GzDecoder::new(data.as_slice()).take(67_108_865);
            let mut json_bytes = Vec::new();
            decoder
                .read_to_end(&mut json_bytes)
                .map_err(|_| "GitLab returned an invalid response.")?;
            if json_bytes.len() > JSON_LIMIT {
                return Err("The GitLab response was too large.");
            }
            serde_json::from_slice(&json_bytes)
        } else {
            serde_json::from_slice(&data)
        }
        .map_err(|_| "GitLab returned an invalid response.")?;
        Ok((value, bytes))
    })
    .await
    .map_err(|_| "Could not read the GitLab response.")?
    .map_err(str::to_owned)
}

fn archive_url(target: &Url, base: &Url) -> bool {
    target_url(base, target.as_str())
        .is_ok_and(|(_, path)| package_download(&path.split('/').collect::<Vec<_>>()))
}

async fn archive_body(response: Response) -> Result<Value, String> {
    let bytes = limited_body(response, GANTT_LIMIT).await?;
    Ok(serde_json::json!({ "archive": base64::engine::general_purpose::STANDARD.encode(bytes) }))
}

fn ai_target() -> Option<(Url, String, String)> {
    let endpoint = instance(&std::env::var("PRISM_AI_URL").ok()?).ok()?;
    let key = std::env::var("PRISM_AI_API_KEY")
        .ok()
        .filter(|value| !value.is_empty())?;
    let model = std::env::var("PRISM_AI_MODEL").unwrap_or_else(|_| "fast-text-model".to_owned());
    Some((endpoint.join("chat/completions").ok()?, key, model))
}

async fn verify(client: &Client, base: &Url, token: &str) -> Result<bool, String> {
    let scope_error = "Use an active personal access token with api or read_api access.";
    let token_url = base
        .join("api/v4/personal_access_tokens/self")
        .map_err(|_| "Invalid GitLab URL.")?;
    let info =
        authenticated_request(client, token_url, token, Method::GET, None, false, false).await?;
    if matches!(info.status().as_u16(), 401 | 403 | 404) {
        return Err(scope_error.into());
    }
    if !info.status().is_success() {
        return Err("GitLab could not verify the access token. Try again shortly.".into());
    }
    let info: TokenInfo = info
        .json()
        .await
        .map_err(|_| "GitLab returned invalid token information.")?;
    let writable = info.scopes.iter().any(|scope| scope == "api");
    if !info.active
        || info.revoked
        || (!writable && !info.scopes.iter().any(|scope| scope == "read_api"))
    {
        return Err(scope_error.into());
    }
    let user_url = base
        .join("api/v4/user")
        .map_err(|_| "Invalid GitLab URL.")?;
    let user =
        authenticated_request(client, user_url, token, Method::GET, None, false, false).await?;
    if !user.status().is_success() {
        return Err(scope_error.into());
    }
    let user: Identity = user
        .json()
        .await
        .map_err(|_| "GitLab returned an invalid user profile.")?;
    if user.id == 0
        || user.id != info.user_id
        || user.name.is_empty()
        || user.username.is_empty()
        || user.bot
    {
        return Err(scope_error.into());
    }
    Ok(writable)
}

#[expect(
    clippy::unreachable,
    reason = "Tauri generates a Result-type assertion in a never-executed branch of an async command wrapper"
)]
pub mod commands {
    use super::{
        AppHandle, ConnectionState, Desktop, DirectInfo, DirectResponse, Method, State, Value,
        ai_target, archive_body, archive_url, authenticated_request, cache, desktop_query,
        gitlab_json, instance, limited_body, oauth, request_url, trace_body, verify,
    };
    use futures_util::future::{AbortHandle, Abortable};
    use tauri::Manager as _;

    /// Reads the saved connection status. Fails if the active connection cannot be locked.
    #[tauri::command]
    pub async fn prism_direct_info(app: AppHandle) -> Result<DirectInfo, String> {
        tauri::async_runtime::spawn_blocking(move || app.state::<Desktop>().direct.info())
            .await
            .map_err(|_| "GitLab connection unavailable.")?
    }

    /// Submits the selected workspace text to the configured AI service.
    ///
    /// Fails if the connection is unverified, configuration is missing, or the response is invalid.
    #[tauri::command]
    pub async fn prism_workspace_ai(
        state: State<'_, Desktop>,
        system: String,
        user: String,
    ) -> Result<String, String> {
        if state
            .direct
            .get()?
            .is_none_or(|connection| connection.verified_user.is_none())
        {
            return Err("Connect a GitLab account to continue.".into());
        }
        if system.len() > 1024 || user.len() > 320_000 {
            return Err("The selected workspace text is too large.".into());
        }
        let (target, key, model) = ai_target().ok_or("The optional AI service is disabled.")?;
        let response = state
            .client
            .post(target)
            .bearer_auth(key)
            .json(&serde_json::json!({ "model": model, "messages": [
                { "role": "system", "content": system }, { "role": "user", "content": user }
            ] }))
            .send()
            .await
            .map_err(|_| "The configured AI service did not return a response.")?
            .error_for_status()
            .map_err(|_| "The configured AI service did not return a response.")?;
        let body: Value = serde_json::from_slice(&limited_body(response, 250_000).await?)
            .map_err(|_| "The configured AI service returned an invalid response.")?;
        body.pointer("/choices/0/message/content")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|text| !text.is_empty())
            .map(|text| text.chars().take(25_000).collect())
            .ok_or_else(|| "The configured AI service returned an empty response.".into())
    }

    /// Verifies a personal GitLab token and replaces the connection after successful verification.
    ///
    /// Returns an error for an invalid instance or token, or when the saved credential cannot be replaced.
    #[tauri::command]
    pub async fn prism_direct_connect(
        app: AppHandle,
        state: State<'_, Desktop>,
        url: String,
        token: String,
    ) -> Result<DirectInfo, String> {
        let base = instance(&url)?;
        let token = token.trim();
        if !(12..=512).contains(&token.len()) || !token.bytes().all(|byte| byte.is_ascii_graphic())
        {
            return Err("Enter a valid GitLab access token.".into());
        }
        let writable = verify(&state.client, &base, token).await?;
        let info = state.direct.save(base, token.to_owned(), writable, None)?;
        cache::purge(&app);
        Ok(info)
    }

    /// Removes the saved connection and cache. Leaves the session intact if the keychain removal fails.
    #[tauri::command]
    pub async fn prism_direct_disconnect(
        app: AppHandle,
        state: State<'_, Desktop>,
    ) -> Result<(), String> {
        state.direct.disconnect()?;
        cache::purge(&app);
        Ok(())
    }

    /// Sends an allowed request with the active credential and rejects results from replaced sessions.
    ///
    /// Returns an error for denied request shapes, changed connections and transport failures.
    #[tauri::command]
    pub async fn prism_direct_request(
        state: State<'_, Desktop>,
        url: String,
        method: String,
        body: Option<Value>,
        generation: u64,
        request_id: u64,
    ) -> Result<DirectResponse, String> {
        let key = (generation, request_id);
        let (handle, registration) = AbortHandle::new_pair();
        {
            let mut requests = state
                .direct
                .requests
                .lock()
                .map_err(|_| "GitLab requests unavailable.")?;
            if requests.contains_key(&key) || requests.len() >= 32 {
                return Err("Too many GitLab requests.".into());
            }
            requests.insert(key, handle);
        }
        let result = Abortable::new(
            direct_request(&state, &url, &method, body.as_ref(), generation),
            registration,
        )
        .await;
        state
            .direct
            .requests
            .lock()
            .map_err(|_| "GitLab requests unavailable.")?
            .remove(&key);
        result.map_err(|_| "The GitLab request was cancelled.".to_owned())?
    }

    /// Cancels an in-flight read after its last desktop consumer leaves.
    #[tauri::command]
    #[allow(
        clippy::needless_pass_by_value,
        reason = "Tauri injects State as an owned command argument"
    )]
    pub fn prism_direct_cancel_request(
        state: State<'_, Desktop>,
        generation: u64,
        request_id: u64,
    ) {
        if let Ok(requests) = state.direct.requests.lock()
            && let Some(handle) = requests.get(&(generation, request_id))
        {
            handle.abort();
        }
    }

    async fn direct_request(
        state: &Desktop,
        url: &str,
        method: &str,
        body: Option<&Value>,
        generation: u64,
    ) -> Result<DirectResponse, String> {
        let connection = state
            .direct
            .get()?
            .ok_or("Connect a GitLab account to continue.")?;
        if connection.generation != generation {
            return Err("The GitLab connection changed.".into());
        }
        let method =
            Method::from_bytes(method.as_bytes()).map_err(|_| "Invalid GitLab request method.")?;
        let target = request_url(&connection.base, url, &method, body, connection.writable)?;
        let identity =
            method == Method::GET && connection.base.join("api/v4/user").as_ref() == Ok(&target);
        let archive = method == Method::GET && archive_url(&target, &connection.base);
        let trace = method == Method::GET && target.path().ends_with("/trace");
        let graphql = if method == Method::POST && target.path().ends_with("/api/graphql") {
            desktop_query(body)
        } else {
            None
        };
        let body = graphql.as_ref().or(body);
        let connection = match oauth::fresh(&state.direct, &state.client, connection).await {
            Ok(value) => value,
            Err(oauth::RefreshError::Expired) => {
                state.direct.verify_cache_identity(generation, None)?;
                return Ok(DirectResponse {
                    status: 401,
                    headers: vec![],
                    body: Value::Null,
                    bytes: 0,
                });
            }
            Err(oauth::RefreshError::Other(error)) => return Err(error),
        };
        let response = authenticated_request(
            &state.client,
            target,
            &connection.token,
            method,
            body,
            connection.oauth.is_some(),
            !archive && !trace,
        )
        .await?;
        let status = response.status().as_u16();
        let headers = ["link", "x-next-page", "x-total", "retry-after"]
            .into_iter()
            .filter_map(|name| {
                response
                    .headers()
                    .get(name)?
                    .to_str()
                    .ok()
                    .map(|value| (name.to_owned(), value.to_owned()))
            })
            .collect();
        let (body, bytes) = if response.status().is_success() && archive {
            (archive_body(response).await?, 0)
        } else if response.status().is_success() && trace {
            trace_body(response).await?
        } else if response.status().is_success() && status != 204 {
            gitlab_json(response).await?
        } else {
            (Value::Null, 0)
        };
        if identity || status == 401 {
            let user = body.get("id").and_then(Value::as_u64).filter(|id| *id > 0);
            state.direct.verify_cache_identity(generation, user)?;
        }
        if !matches!(&*state.direct.current()?, ConnectionState::Connected(entry) if entry.generation == generation)
        {
            return Err("The GitLab connection changed.".into());
        }
        Ok(DirectResponse {
            status,
            headers,
            body,
            bytes,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        io::{BufRead, BufReader, Write},
        net::TcpListener,
        thread,
    };

    #[test]
    #[expect(
        clippy::panic_in_result_fn,
        reason = "Assertions report fixture mismatches while URL errors propagate separately"
    )]
    fn scopes_issue_clone() -> Result<(), Box<dyn std::error::Error>> {
        let base = instance("https://gitlab.example.test/company")?;
        let endpoint = base.join("api/v4/projects/32/issues/4/clone")?;
        let payload = serde_json::json!({ "to_project_id": 55 });
        let post = |body: &Value, writable| {
            request_url(
                &base,
                endpoint.as_str(),
                &Method::POST,
                Some(body),
                writable,
            )
        };
        assert!(post(&payload, true).is_ok());
        assert!(post(&payload, false).is_err());
        for invalid in [
            serde_json::json!({ "to_project_id": 0 }),
            serde_json::json!({ "to_project_id": "55" }),
            serde_json::json!({ "to_project_id": 55, "with_notes": true }),
        ] {
            assert!(post(&invalid, true).is_err());
        }
        Ok(())
    }

    #[test]
    #[expect(
        clippy::panic_in_result_fn,
        reason = "Assertions report fixture mismatches while URL errors propagate separately"
    )]
    fn scopes_workspace_time_notifications_and_packages() -> Result<(), Box<dyn std::error::Error>>
    {
        let base = instance("https://gitlab.example.test/company")?;
        let time = base.join("api/v4/projects/32/issues/4/add_spent_time")?;
        let duration = serde_json::json!({ "duration": "-60m" });
        assert!(request_url(&base, time.as_str(), &Method::POST, Some(&duration), true).is_ok());
        assert!(request_url(&base, time.as_str(), &Method::POST, Some(&duration), false).is_err());
        let reset = base.join("api/v4/projects/32/issues/4/reset_spent_time")?;
        assert!(request_url(&base, reset.as_str(), &Method::POST, None, true).is_err());

        let project = base.join("api/v4/projects/32/notification_settings")?;
        let group = base.join("api/v4/groups/32/notification_settings")?;
        let change = serde_json::json!({ "level": "custom", "new_release": true });
        assert!(request_url(&base, group.as_str(), &Method::GET, None, false).is_ok());
        assert!(request_url(&base, project.as_str(), &Method::PUT, Some(&change), true).is_ok());
        assert!(request_url(&base, group.as_str(), &Method::PUT, Some(&change), true).is_err());
        let inherit = serde_json::json!({ "level": "global" });
        assert!(request_url(&base, project.as_str(), &Method::PUT, Some(&inherit), true).is_ok());
        assert!(request_url(&base, project.as_str(), &Method::PUT, Some(&inherit), false).is_err());
        assert!(request_url(&base, group.as_str(), &Method::PUT, Some(&inherit), true).is_err());
        let mixed = serde_json::json!({ "level": "global", "new_release": false });
        assert!(request_url(&base, project.as_str(), &Method::PUT, Some(&mixed), true).is_err());

        let archive =
            base.join("api/v4/projects/32/packages/generic/project-gantts/12/gantts.zip")?;
        assert!(request_url(&base, archive.as_str(), &Method::GET, None, false).is_ok());
        assert!(archive_url(&archive, &base));
        assert!(request_url(&base, archive.as_str(), &Method::DELETE, None, true).is_err());
        Ok(())
    }

    #[test]
    #[expect(
        clippy::panic_in_result_fn,
        reason = "Assertions report fixture mismatches"
    )]
    fn scopes_review_pipeline_and_trace_endpoints() -> Result<(), Box<dyn std::error::Error>> {
        let base = instance("https://gitlab.example.test/company")?;
        for path in [
            "projects/32/pipelines/4/jobs?scope=failed&per_page=25&page=1",
            "projects/32/jobs/5/trace",
            "projects/32/merge_requests/4/versions?page=1",
            "projects/32/merge_requests/4/versions/8",
            "projects/32/merge_requests/4/diffs?page=2",
            "projects/32/merge_requests/4/notes?sort=desc&order_by=created_at",
        ] {
            let url = base.join(&format!("api/v4/{path}"))?;
            assert!(request_url(&base, url.as_str(), &Method::GET, None, false).is_ok());
            assert!(request_url(&base, url.as_str(), &Method::POST, None, true).is_err());
        }
        let merge = base.join("api/v4/projects/32/merge_requests/4/discussions")?;
        let issue = base.join("api/v4/projects/32/issues/4/discussions")?;
        let sha = "1".repeat(40);
        let mut body = json!({ "body":"Test review", "position": {
            "position_type":"text","base_sha":sha,"start_sha":sha,"head_sha":sha,
            "old_path":"src/old.rs","new_path":"src/new.rs","new_line":2
        }});
        assert!(request_url(&base, merge.as_str(), &Method::POST, Some(&body), true).is_ok());
        assert!(request_url(&base, merge.as_str(), &Method::POST, Some(&body), false).is_err());
        assert!(request_url(&base, issue.as_str(), &Method::POST, Some(&body), true).is_err());
        *body
            .pointer_mut("/position/new_path")
            .ok_or("Missing fixture field.")? = json!("../outside");
        assert!(request_url(&base, merge.as_str(), &Method::POST, Some(&body), true).is_err());
        Ok(())
    }

    #[test]
    #[expect(
        clippy::panic_in_result_fn,
        reason = "Assertions report fixture mismatches"
    )]
    fn scopes_merge_request_rebase() -> Result<(), Box<dyn std::error::Error>> {
        let base = instance("https://gitlab.example.test/company")?;
        let rebase = base.join("api/v4/projects/32/merge_requests/4/rebase")?;
        assert!(request_url(&base, rebase.as_str(), &Method::PUT, None, true).is_ok());
        assert!(request_url(&base, rebase.as_str(), &Method::PUT, None, false).is_err());
        let body = json!({ "skip_ci": true });
        assert!(request_url(&base, rebase.as_str(), &Method::PUT, Some(&body), true).is_err());

        let query = "include_rebase_in_progress=true";
        let status = base.join(&format!("api/v4/projects/32/merge_requests/4?{query}"))?;
        assert!(request_url(&base, status.as_str(), &Method::GET, None, false).is_ok());
        let availability = base.join(&format!(
            "api/v4/projects/32/merge_requests/4?{query}&include_diverged_commits_count=true"
        ))?;
        assert!(request_url(&base, availability.as_str(), &Method::GET, None, false).is_ok());
        let status = base.join(&format!(
            "api/v4/projects/32/merge_requests/4?{query}&page=2"
        ))?;
        assert!(request_url(&base, status.as_str(), &Method::GET, None, false).is_err());
        let status = base.join(&format!("api/v4/projects/32/issues/4?{query}"))?;
        assert!(request_url(&base, status.as_str(), &Method::GET, None, false).is_err());
        let rules = base.join("api/v4/projects/33/protected_branches?per_page=100&page=1")?;
        assert!(request_url(&base, rules.as_str(), &Method::GET, None, false).is_ok());
        assert!(request_url(&base, rules.as_str(), &Method::POST, None, true).is_err());

        let endpoint = "api/v4/projects/32/repository/merge_base";
        let sha = "1".repeat(40);
        let mut merge_base = base.join(endpoint)?;
        merge_base
            .query_pairs_mut()
            .append_pair("refs[]", &sha)
            .append_pair("refs[]", "refs/heads/release/main");
        assert!(request_url(&base, merge_base.as_str(), &Method::GET, None, false).is_ok());
        assert!(request_url(&base, merge_base.as_str(), &Method::POST, None, true).is_err());
        merge_base.query_pairs_mut().append_pair("refs[]", &sha);
        assert!(request_url(&base, merge_base.as_str(), &Method::GET, None, false).is_err());
        let invalid = base.join(&format!(
            "{endpoint}?refs%5B%5D={sha}&refs%5B%5D=refs%2Ftags%2Fv1"
        ))?;
        assert!(request_url(&base, invalid.as_str(), &Method::GET, None, false).is_err());
        Ok(())
    }

    #[test]
    #[expect(
        clippy::panic_in_result_fn,
        reason = "Assertions report fixture mismatches"
    )]
    fn scopes_merge_request_auto_merge() -> Result<(), Box<dyn std::error::Error>> {
        let base = instance("https://gitlab.example.test/company")?;
        let merge = base.join("api/v4/projects/32/merge_requests/4/merge")?;
        let sha = "1".repeat(40);
        let body = json!({ "auto_merge": true, "merge_when_pipeline_succeeds": true, "sha": sha });
        assert!(request_url(&base, merge.as_str(), &Method::PUT, Some(&body), true).is_ok());
        assert!(request_url(&base, merge.as_str(), &Method::PUT, Some(&body), false).is_err());
        for invalid in [
            json!({ "sha": sha }),
            json!({ "auto_merge": true, "merge_when_pipeline_succeeds": false, "sha": sha }),
            json!({ "auto_merge": true, "merge_when_pipeline_succeeds": true }),
            json!({ "auto_merge": true, "merge_when_pipeline_succeeds": true, "sha": sha, "squash": true }),
        ] {
            assert!(
                request_url(&base, merge.as_str(), &Method::PUT, Some(&invalid), true).is_err()
            );
        }
        for action in ["cancel_auto_merge", "cancel_merge_when_pipeline_succeeds"] {
            let cancel = base.join(&format!("api/v4/projects/32/merge_requests/4/{action}"))?;
            assert!(request_url(&base, cancel.as_str(), &Method::POST, None, true).is_ok());
            assert!(request_url(&base, cancel.as_str(), &Method::POST, None, false).is_err());
            assert!(request_url(&base, cancel.as_str(), &Method::POST, Some(&body), true).is_err());
        }
        Ok(())
    }

    #[test]
    #[expect(
        clippy::panic_in_result_fn,
        reason = "Assertions report fixture mismatches while URL errors propagate separately"
    )]
    fn limits_direct_writes_and_preserves_read_only_permissions()
    -> Result<(), Box<dyn std::error::Error>> {
        let base = instance("https://gitlab.example.test/company")?;
        let discussion = base.join("api/v4/projects/32/issues/4/discussions/abcd123/notes")?;
        let body = serde_json::json!({"body": "Test reply"});
        assert!(request_url(&base, discussion.as_str(), &Method::POST, Some(&body), true).is_ok());
        assert!(
            request_url(
                &base,
                discussion.as_str(),
                &Method::POST,
                Some(&body),
                false
            )
            .is_err()
        );
        assert!(request_url(&base, discussion.as_str(), &Method::DELETE, None, true).is_err());
        let note = base.join("api/v4/projects/32/issues/4/discussions/abcd123/notes/57")?;
        assert!(request_url(&base, note.as_str(), &Method::PUT, Some(&body), true).is_ok());
        assert!(request_url(&base, note.as_str(), &Method::PUT, Some(&body), false).is_err());
        let labels = base.join("api/v4/projects/32/labels?include_ancestor_groups=true")?;
        assert!(request_url(&base, labels.as_str(), &Method::GET, None, false).is_ok());
        let merge = base.join("api/v4/projects/32/merge_requests/4")?;
        let metadata = serde_json::json!({
            "title": "Draft: Updated", "add_labels": "Review", "remove_labels": "Operations",
            "assignee_ids": [5], "reviewer_ids": [4], "milestone_id": 0
        });
        assert!(request_url(&base, merge.as_str(), &Method::PUT, Some(&metadata), true).is_ok());
        assert!(request_url(&base, merge.as_str(), &Method::PUT, Some(&metadata), false).is_err());
        let issue = base.join("api/v4/projects/32/issues/4")?;
        assert!(
            request_url(
                &base,
                issue.as_str(),
                &Method::PUT,
                Some(&serde_json::json!({"title": "Updated"})),
                true
            )
            .is_ok()
        );
        assert!(
            request_url(
                &base,
                issue.as_str(),
                &Method::PUT,
                Some(&serde_json::json!({"confidential": false})),
                true
            )
            .is_err()
        );
        let graphql = base.join("api/graphql")?;
        let query = serde_json::json!({
            "query": "query PrismWorkPermissions($path: ID!, $iid: String!) { project(fullPath: $path) { item: issue(iid: $iid) { userPermissions { updateIssue createNote adminIssue } } } }",
            "variables": {"path": "company/platform", "iid": "4"}
        });
        assert!(request_url(&base, graphql.as_str(), &Method::POST, Some(&query), false).is_ok());
        assert!(
            request_url(
                &base,
                graphql.as_str(),
                &Method::POST,
                Some(&serde_json::json!({"query": "mutation { todoMarkAllDone { errors } }"})),
                true
            )
            .is_err()
        );
        Ok(())
    }

    #[test]
    #[expect(
        clippy::panic_in_result_fn,
        reason = "Assertions report fixture mismatches while URL errors propagate separately"
    )]
    fn permits_only_the_configured_instance_and_personal_read_endpoints()
    -> Result<(), Box<dyn std::error::Error>> {
        let base = instance("https://gitlab.example.test/company")?;
        assert_eq!(base.as_str(), "https://gitlab.example.test/company/");
        for path in [
            "user",
            "users?username=17000358",
            "issues?scope=assigned_to_me&page=2",
            "merge_requests?scope=reviews_for_me",
            "todos?state=done",
            "projects?membership=true&order_by=id&sort=asc&per_page=100&pagination=keyset&id_after=42",
            "projects/32/issues?scope=all&order_by=created_at&sort=asc&per_page=100&pagination=keyset&cursor=opaque%2Bcursor%3D%3D",
            "projects/32/issues/4",
            "projects/32/merge_requests/4/discussions?per_page=100&page=2",
            "projects/32/merge_requests/4/participants?per_page=100&page=1",
            "projects/32/issues/4/participants?per_page=100&page=1",
            "projects/32/issues/4/related_merge_requests?per_page=100&page=2",
            "projects/32/repository/branches?per_page=100&page=2",
            "groups/12/milestones/3",
            "groups/12/merge_requests?milestone=Release+1&scope=all&page=1",
        ] {
            assert!(
                read_url(&base, &format!("{base}api/v4/{path}")).is_ok(),
                "{path}"
            );
        }
        for url in [
            "https://elsewhere.test/company/api/v4/user",
            "https://gitlab.example.test/api/v4/user",
            "https://gitlab.example.test/company/api/v4/projects/0/issues/4",
            "https://gitlab.example.test/company/api/v4/projects/32/issues/4/notes",
            "https://gitlab.example.test/company/api/v4/projects/32/issues?private_token=example",
            "https://gitlab.example.test/company/api/v4/projects/32/issues/4/discussions?access_token=example",
            "https://gitlab.example.test/company/api/v4/projects/32/issues/4/related_merge_requests?access_token=example",
            "https://gitlab.example.test/company/api/v4/personal_access_tokens/self",
            "https://gitlab.example.test/company/api/v4/issues?access_token=example",
            "https://user@gitlab.example.test/company/api/v4/user",
            "https://gitlab.example.test/company/api/v4/users",
            "https://gitlab.example.test/company/api/v4/users?search=alice",
            "https://gitlab.example.test/company/api/v4/users?username=alice&username=bob",
            "https://gitlab.example.test/company/api/v4/users?username=group%2Falice",
        ] {
            assert!(read_url(&base, url).is_err(), "{url}");
        }
        assert!(instance("http://gitlab.example.test/company").is_err());
        assert!(instance("http://127.0.0.1:8929").is_ok());
        assert!(instance("http://localhost:8929").is_ok());
        assert!(instance("http://[::1]:8929").is_ok());
        assert!(instance("https://gitlab.example.test/?token=example").is_err());
        Ok(())
    }

    type TestResult = Result<(), Box<dyn std::error::Error + Send + Sync>>;

    #[test]
    #[expect(
        clippy::panic_in_result_fn,
        reason = "Assertions report fixture mismatches while I/O errors propagate separately"
    )]
    fn detects_personal_gitlab_token_capabilities() -> TestResult {
        let server = TcpListener::bind("127.0.0.1:0")?;
        let base = Url::parse(&format!("http://{}/gitlab/", server.local_addr()?))?;
        let fixture = thread::spawn(move || -> TestResult {
            for (path, body) in [
                (
                    "/gitlab/api/v4/personal_access_tokens/self",
                    r#"{"user_id":42,"active":true,"revoked":false,"scopes":["read_api"]}"#,
                ),
                (
                    "/gitlab/api/v4/user",
                    r#"{"id":42,"name":"Alex","username":"alex"}"#,
                ),
                (
                    "/gitlab/api/v4/personal_access_tokens/self",
                    r#"{"user_id":42,"active":true,"revoked":false,"scopes":["api"]}"#,
                ),
                (
                    "/gitlab/api/v4/user",
                    r#"{"id":42,"name":"Alex","username":"alex"}"#,
                ),
            ] {
                let (mut connection, _) = server.accept()?;
                connection.set_read_timeout(Some(std::time::Duration::from_secs(5)))?;
                let mut lines = BufReader::new(&mut connection).lines();
                assert_eq!(
                    lines.next().transpose()?.ok_or("Request line missing")?,
                    format!("GET {path} HTTP/1.1")
                );
                let headers = lines
                    .take_while(|line| !line.as_ref().is_ok_and(String::is_empty))
                    .collect::<Result<Vec<_>, _>>()?;
                assert!(
                    headers
                        .iter()
                        .any(|line| line.eq_ignore_ascii_case("private-token: fixture-read-token"))
                );
                write!(
                    connection,
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                )?;
            }
            Ok(())
        });
        let client = Client::builder()
            .no_proxy()
            .timeout(std::time::Duration::from_secs(5))
            .redirect(reqwest::redirect::Policy::none())
            .build()?;
        let access = tauri::async_runtime::block_on(async {
            Ok::<_, String>([
                verify(&client, &base, "fixture-read-token").await?,
                verify(&client, &base, "fixture-read-token").await?,
            ])
        })?;
        fixture.join().map_err(|_| "GitLab fixture panicked")??;
        assert_eq!(access, [false, true]);
        Ok(())
    }
}
