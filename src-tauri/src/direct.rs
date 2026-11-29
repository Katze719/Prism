use reqwest::{header::HeaderValue, Client, Response};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::{Mutex, MutexGuard};
use tauri::State;
use url::Url;

use crate::Desktop;

const SERVICE: &str = "org.prismworkspace.desktop.gitlab";

#[derive(Default)]
pub(super) struct Direct {
    connection: Mutex<ConnectionState>,
}

#[derive(Default)]
enum ConnectionState {
    #[default]
    Unloaded,
    Disconnected,
    Connected(Connection),
}

#[derive(Clone)]
struct Connection {
    base: Url,
    token: String,
    persisted: bool,
}

#[derive(Serialize, Deserialize)]
struct StoredConnection {
    url: String,
    token: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct DirectInfo {
    gitlab_url: Option<String>,
    persisted: bool,
}

#[derive(Serialize)]
pub(super) struct DirectResponse {
    status: u16,
    headers: Vec<(String, String)>,
    body: Value,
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

    fn load() -> Option<Connection> {
        let stored = Self::entry().ok()?.get_password().ok()?;
        let stored: StoredConnection = serde_json::from_str(&stored).ok()?;
        Some(Connection {
            base: instance(&stored.url).ok()?,
            token: stored.token,
            persisted: true,
        })
    }

    fn current(&self) -> Result<MutexGuard<'_, ConnectionState>, String> {
        let mut state = self
            .connection
            .lock()
            .map_err(|_| "GitLab connection unavailable.")?;
        if matches!(*state, ConnectionState::Unloaded) {
            *state = Self::load().map_or(ConnectionState::Disconnected, ConnectionState::Connected);
        }
        Ok(state)
    }

    fn get(&self) -> Result<Option<Connection>, String> {
        Ok(match &*self.current()? {
            ConnectionState::Connected(value) => Some(value.clone()),
            _ => None,
        })
    }

    pub(super) fn base(&self) -> Result<Option<Url>, String> {
        Ok(self.get()?.map(|connection| connection.base))
    }

    fn info(&self) -> Result<DirectInfo, String> {
        Ok(match self.get()? {
            Some(connection) => DirectInfo {
                gitlab_url: Some(connection.base.to_string()),
                persisted: connection.persisted,
            },
            None => DirectInfo {
                gitlab_url: None,
                persisted: false,
            },
        })
    }

    fn save(&self, base: Url, token: String) -> Result<DirectInfo, String> {
        let mut state = self.current()?;
        let stored = serde_json::to_string(&StoredConnection {
            url: base.to_string(),
            token: token.clone(),
        })
        .map_err(|_| "Could not prepare the GitLab connection.")?;
        let persisted = Self::entry()
            .and_then(|entry| entry.set_password(&stored))
            .is_ok();
        if !persisted && matches!(&*state, ConnectionState::Connected(value) if value.persisted) {
            return Err(
                "Unlock your system keychain to replace the saved GitLab connection.".into(),
            );
        }
        let gitlab_url = Some(base.to_string());
        *state = ConnectionState::Connected(Connection {
            base,
            token,
            persisted,
        });
        Ok(DirectInfo {
            gitlab_url,
            persisted,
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
                    )
                }
            }
        }
        *state = ConnectionState::Disconnected;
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
        let mut segments = url.path_segments_mut().map_err(|_| "Invalid GitLab URL.")?;
        segments.push("");
    }
    Ok(url)
}

fn positive_id(value: &str) -> bool {
    !value.is_empty()
        && value.bytes().all(|byte| byte.is_ascii_digit())
        && value.parse::<u64>().is_ok_and(|id| id > 0)
}

fn read_url(base: &Url, requested: &str) -> Result<Url, String> {
    let invalid = "Invalid GitLab read endpoint.";
    let target = Url::parse(requested).map_err(|_| invalid)?;
    let root = base.join("api/v4/").map_err(|_| invalid)?;
    if target.origin() != root.origin()
        || target.fragment().is_some()
        || !target.username().is_empty()
        || target.password().is_some()
    {
        return Err(invalid.into());
    }
    let path = target.path().strip_prefix(root.path()).ok_or(invalid)?;
    let endpoint: Vec<_> = path.split('/').collect();
    match endpoint.as_slice() {
        ["issues" | "todos" | "merge_requests"] => {
            if target.query_pairs().any(|(name, _)| {
                !matches!(
                    name.as_ref(),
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
                )
            }) {
                return Err(invalid.into());
            }
        }
        ["user"] if target.query().is_none() => (),
        ["projects", project, "issues", issue]
            if positive_id(project) && positive_id(issue) && target.query().is_none() =>
        {
            ()
        }
        _ => return Err(invalid.into()),
    }
    Ok(target)
}

async fn authenticated_get(client: &Client, url: Url, token: &str) -> Result<Response, String> {
    let mut credential =
        HeaderValue::from_str(token).map_err(|_| "Enter a valid GitLab access token.")?;
    credential.set_sensitive(true);
    client
        .get(url)
        .header("Accept", "application/json")
        .header("PRIVATE-TOKEN", credential)
        .send()
        .await
        .map_err(|_| {
            "Could not reach GitLab. Check the address and your network connection.".to_owned()
        })
}

async fn verify(client: &Client, base: &Url, token: &str) -> Result<(), String> {
    let scope_error = "Use an active personal access token with only the read_api scope.";
    let token_url = base
        .join("api/v4/personal_access_tokens/self")
        .map_err(|_| "Invalid GitLab URL.")?;
    let info = authenticated_get(client, token_url, token).await?;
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
    if !info.active || info.revoked || info.scopes.as_slice() != ["read_api"] {
        return Err(scope_error.into());
    }
    let user_url = base
        .join("api/v4/user")
        .map_err(|_| "Invalid GitLab URL.")?;
    let user = authenticated_get(client, user_url, token).await?;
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
    Ok(())
}

#[tauri::command]
pub(super) async fn prism_direct_info(state: State<'_, Desktop>) -> Result<DirectInfo, String> {
    state.direct.info()
}

#[tauri::command]
pub(super) async fn prism_direct_connect(
    state: State<'_, Desktop>,
    url: String,
    token: String,
) -> Result<DirectInfo, String> {
    let base = instance(&url)?;
    let token = token.trim();
    if !(12..=512).contains(&token.len()) || !token.bytes().all(|byte| byte.is_ascii_graphic()) {
        return Err("Enter a valid GitLab access token.".into());
    }
    verify(&state.client, &base, token).await?;
    state.direct.save(base, token.to_owned())
}

#[tauri::command]
pub(super) async fn prism_direct_disconnect(state: State<'_, Desktop>) -> Result<(), String> {
    state.direct.disconnect()
}

#[tauri::command]
pub(super) async fn prism_direct_get(
    state: State<'_, Desktop>,
    url: String,
) -> Result<DirectResponse, String> {
    let connection = state
        .direct
        .get()?
        .ok_or("Connect a GitLab account to continue.")?;
    let target = read_url(&connection.base, &url)?;
    let response = authenticated_get(&state.client, target, &connection.token).await?;
    let status = response.status().as_u16();
    let headers = ["link", "x-next-page", "x-total"]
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
    let body = if response.status().is_success() {
        response
            .json()
            .await
            .map_err(|_| "GitLab returned an invalid response.")?
    } else {
        Value::Null
    };
    Ok(DirectResponse {
        status,
        headers,
        body,
    })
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
    fn permits_only_the_configured_instance_and_personal_read_endpoints() {
        let base = instance("https://gitlab.example.test/company").unwrap();
        assert_eq!(base.as_str(), "https://gitlab.example.test/company/");
        for path in [
            "user",
            "issues?scope=assigned_to_me&page=2",
            "merge_requests?scope=reviews_for_me",
            "todos?state=done",
            "projects/32/issues/4",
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
            "https://gitlab.example.test/company/api/v4/personal_access_tokens/self",
            "https://gitlab.example.test/company/api/v4/issues?access_token=example",
            "https://user@gitlab.example.test/company/api/v4/user",
        ] {
            assert!(read_url(&base, url).is_err(), "{url}");
        }
        assert!(instance("http://gitlab.example.test/company").is_err());
        assert!(instance("http://127.0.0.1:8929").is_ok());
        assert!(instance("http://localhost:8929").is_ok());
        assert!(instance("http://[::1]:8929").is_ok());
        assert!(instance("https://gitlab.example.test/?token=example").is_err());
    }

    #[test]
    fn authorizes_a_personal_read_only_token_against_gitlab() {
        let server = TcpListener::bind("127.0.0.1:0").unwrap();
        let base = Url::parse(&format!("http://{}/gitlab/", server.local_addr().unwrap())).unwrap();
        let fixture = thread::spawn(move || {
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
            ] {
                let (mut connection, _) = server.accept().unwrap();
                connection
                    .set_read_timeout(Some(std::time::Duration::from_secs(5)))
                    .unwrap();
                let mut lines = BufReader::new(&mut connection).lines();
                assert_eq!(
                    lines.next().unwrap().unwrap(),
                    format!("GET {path} HTTP/1.1")
                );
                let headers: Vec<_> = lines
                    .map(Result::unwrap)
                    .take_while(|line| !line.is_empty())
                    .collect();
                assert!(headers
                    .iter()
                    .any(|line| line.eq_ignore_ascii_case("private-token: fixture-read-token")));
                write!(connection, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
            }
        });
        let client = Client::builder()
            .no_proxy()
            .timeout(std::time::Duration::from_secs(5))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap();
        tauri::async_runtime::block_on(async {
            assert!(verify(&client, &base, "fixture-read-token").await.is_ok());
            assert!(verify(&client, &base, "fixture-read-token")
                .await
                .unwrap_err()
                .contains("read_api"));
        });
        fixture.join().unwrap();
    }
}
