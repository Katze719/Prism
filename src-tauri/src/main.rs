#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use reqwest::{Client, Method, Response};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{env, sync::Mutex, time::Duration};
use tauri::State;
use tauri_plugin_opener::OpenerExt;

mod workspace_export;
use url::Url;

mod desktop_notifications;
mod developer_tools;
mod direct;

struct Desktop {
    server: Option<Url>,
    client: Client,
    session: Mutex<ServerSession>,
    pairing: Mutex<Option<Pairing>>,
    gitlab: Mutex<Option<Url>>,
    direct: direct::Direct,
    repository_operations: Mutex<()>,
}

enum ServerSession {
    Unloaded,
    Ready(Option<String>),
}

#[derive(Clone, Deserialize)]
struct Pairing {
    id: String,
    secret: String,
    code: String,
    url: String,
}

#[derive(Serialize)]
struct LoginCode {
    code: String,
}

#[derive(Serialize)]
struct ApiResponse {
    status: u16,
    body: Value,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DesktopInfo {
    server: Option<String>,
}

impl Desktop {
    fn new() -> Result<Self, reqwest::Error> {
        let configured = if cfg!(debug_assertions) {
            env::var("PRISM_DESKTOP_URL")
                .ok()
                .or_else(|| option_env!("PRISM_DESKTOP_URL").map(str::to_owned))
        } else {
            option_env!("PRISM_DESKTOP_URL").map(str::to_owned)
        };
        let server = configured
            .as_deref()
            .and_then(|value| Url::parse(value).ok())
            .filter(|url| {
                url.username().is_empty()
                    && url.password().is_none()
                    && url.query().is_none()
                    && url.fragment().is_none()
                    && url.path() == "/"
                    && (url.scheme() == "https"
                        || cfg!(debug_assertions)
                            && url.scheme() == "http"
                            && matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]")))
            });
        Ok(Self {
            server,
            session: Mutex::new(ServerSession::Unloaded),
            pairing: Mutex::new(None),
            gitlab: Mutex::new(None),
            direct: direct::Direct::default(),
            repository_operations: Mutex::new(()),
            client: Client::builder()
                .timeout(Duration::from_secs(30))
                .redirect(reqwest::redirect::Policy::none())
                .build()?,
        })
    }

    fn credentials(server: &Url) -> Result<keyring::Entry, keyring::Error> {
        keyring::Entry::new("org.prismworkspace.desktop", server.as_str())
    }

    fn session(&self) -> Result<Option<String>, String> {
        let mut session = self.session.lock().map_err(|_| "Session unavailable.")?;
        let token = match &*session {
            ServerSession::Ready(token) => token.clone(),
            ServerSession::Unloaded => {
                let token = self
                    .server
                    .as_ref()
                    .and_then(|url| Self::credentials(url).ok())
                    .and_then(|entry| entry.get_password().ok())
                    .filter(|token| valid_token(token));
                *session = ServerSession::Ready(token.clone());
                token
            }
        };
        drop(session);
        Ok(token)
    }

    fn endpoint(&self, path: &str) -> Result<Url, String> {
        let server = self
            .server
            .as_ref()
            .ok_or("Configure an HTTPS Prism server for this build.")?;
        let target = server.join(path).map_err(|_| "Invalid Prism endpoint.")?;
        if !valid_api_path(target.path())
            || target.origin() != server.origin()
            || target.fragment().is_some()
        {
            return Err("Invalid Prism endpoint.".into());
        }
        Ok(target)
    }

    async fn call(
        &self,
        path: &str,
        method: Method,
        body: Option<Value>,
        signed: bool,
    ) -> Result<Response, String> {
        let url = self.endpoint(path)?;
        let cherry_pick = method == Method::POST && path.ends_with("/cherry-pick");
        let mut request = self
            .client
            .request(method, url)
            .header("Accept", "application/json");
        if cherry_pick {
            request = request.timeout(Duration::from_secs(90));
        }
        if signed && let Some(token) = self.session()? {
            request = request.bearer_auth(token);
        }
        if let Some(value) = body {
            request = request.json(&value);
        }
        request
            .send()
            .await
            .map_err(|_| "Could not connect to the Prism server.".to_owned())
    }
}

#[expect(
    clippy::needless_pass_by_value,
    reason = "Tauri injects State as an owned command argument"
)]
#[tauri::command]
fn prism_desktop_info(state: State<'_, Desktop>) -> DesktopInfo {
    DesktopInfo {
        server: state.server.as_ref().map(Url::to_string),
    }
}

// Validate session credentials without panicking on input supplied by the server.
#[cfg_attr(not(debug_assertions), no_panic::no_panic)]
fn valid_token(token: &str) -> bool {
    (32..=100).contains(&token.len())
        && token
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"-_".contains(&byte))
}

fn valid_api_path(path: &str) -> bool {
    path.starts_with("/api/")
        && path
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"/-_".contains(&byte))
        && !path.contains("//")
}

#[expect(
    clippy::unreachable,
    reason = "Tauri generates a Result-type assertion in a never-executed branch of an async command wrapper"
)]
mod server_commands {
    use super::{
        ApiResponse, Desktop, LoginCode, Method, Pairing, ServerSession, State, Url, Value, json,
        valid_api_path, valid_token,
    };
    use tauri_plugin_opener::OpenerExt;

    /// Forwards an allowed API call to the configured Prism server.
    #[tauri::command]
    pub async fn prism_request(
        state: State<'_, Desktop>,
        path: String,
        method: String,
        body: Option<Value>,
    ) -> Result<ApiResponse, String> {
        if !valid_api_path(path.split('?').next().unwrap_or_default())
            || path.starts_with("/api/auth/")
            || path.starts_with("/api/desktop/")
            || path.contains('#')
        {
            return Err("Invalid Prism endpoint.".into());
        }
        let verb = match method.as_str() {
            "GET" => Method::GET,
            "POST" => Method::POST,
            "PATCH" => Method::PATCH,
            "PUT" => Method::PUT,
            "DELETE" => Method::DELETE,
            _ => return Err("Invalid Prism request method.".into()),
        };
        let response = state.call(&path, verb, body, true).await?;
        let status = response.status().as_u16();
        let body: Value = if status == 204 {
            Value::Null
        } else {
            response
                .json()
                .await
                .map_err(|_| "Prism returned an invalid response.".to_owned())?
        };
        if path == "/api/viewer" && status == 200 {
            let instance = body
                .get("gitlabUrl")
                .and_then(Value::as_str)
                .and_then(|value| Url::parse(&format!("{}/", value.trim_end_matches('/'))).ok());
            *state
                .gitlab
                .lock()
                .map_err(|_| "GitLab connection unavailable.")? = instance;
        }
        Ok(ApiResponse { status, body })
    }

    /// Starts desktop pairing and opens the verified authorization URL.
    #[tauri::command]
    pub async fn prism_login(
        app: tauri::AppHandle,
        state: State<'_, Desktop>,
    ) -> Result<LoginCode, String> {
        let response = state
            .call("/api/desktop/start", Method::POST, None, false)
            .await?;
        if !response.status().is_success() {
            return Err("Prism could not begin desktop sign-in. Try again shortly.".into());
        }
        let pair: Pairing = response
            .json()
            .await
            .map_err(|_| "Invalid sign-in response.")?;
        if !valid_token(&pair.id)
            || !valid_token(&pair.secret)
            || pair.code.len() != 6
            || !pair.code.bytes().all(|byte| byte.is_ascii_digit())
        {
            return Err("Invalid sign-in response.".into());
        }
        let expected = state.endpoint(&format!("/api/desktop/authorize/{}", pair.id))?;
        if expected.as_str() != pair.url {
            return Err("Invalid sign-in URL.".into());
        }
        app.opener()
            .open_url(expected.as_str(), None::<&str>)
            .map_err(|_| "Could not open the browser.")?;
        let code = pair.code.clone();
        *state
            .pairing
            .lock()
            .map_err(|_| "Sign-in state unavailable.")? = Some(pair);
        Ok(LoginCode { code })
    }

    /// Returns false while pairing is pending and stores the session once it is authorized.
    #[tauri::command]
    pub async fn prism_poll_login(state: State<'_, Desktop>) -> Result<bool, String> {
        let pending = state
            .pairing
            .lock()
            .map_err(|_| "Sign-in state unavailable.")?
            .clone();
        let Some(pair) = pending else {
            return Ok(false);
        };
        let response = state
            .call(
                "/api/desktop/poll",
                Method::POST,
                Some(json!({ "id": pair.id, "secret": pair.secret })),
                false,
            )
            .await?;
        if response.status().as_u16() == 202 {
            return Ok(false);
        }
        if !response.status().is_success() {
            return Err("The sign-in request expired. Try again.".into());
        }
        let payload: Value = response
            .json()
            .await
            .map_err(|_| "Invalid sign-in response.")?;
        let session = payload
            .get("session")
            .and_then(Value::as_str)
            .filter(|value| valid_token(value))
            .ok_or("Invalid desktop session.")?;
        if let Some(Ok(entry)) = state.server.as_ref().map(Desktop::credentials) {
            let _ = entry.set_password(session);
        }
        *state.session.lock().map_err(|_| "Session unavailable.")? =
            ServerSession::Ready(Some(session.to_owned()));
        *state
            .pairing
            .lock()
            .map_err(|_| "Sign-in state unavailable.")? = None;
        Ok(true)
    }
}

#[expect(
    clippy::needless_pass_by_value,
    reason = "Tauri injects State as an owned command argument"
)]
#[tauri::command]
fn prism_forget_session(state: State<'_, Desktop>) -> Result<(), String> {
    if let Some(Ok(entry)) = state.server.as_ref().map(Desktop::credentials) {
        let _ = entry.delete_credential();
    }
    *state.session.lock().map_err(|_| "Session unavailable.")? = ServerSession::Ready(None);
    *state
        .pairing
        .lock()
        .map_err(|_| "Sign-in state unavailable.")? = None;
    Ok(())
}

#[expect(
    clippy::needless_pass_by_value,
    reason = "Tauri deserializes owned command arguments"
)]
#[tauri::command]
fn prism_open_link(
    app: tauri::AppHandle,
    state: State<'_, Desktop>,
    url: String,
    direct: bool,
) -> Result<(), String> {
    let target = Url::parse(&url).map_err(|_| "Invalid GitLab link.")?;
    let gitlab = if direct {
        state.direct.base()?
    } else {
        state
            .gitlab
            .lock()
            .map_err(|_| "GitLab connection unavailable.")?
            .clone()
    };
    if !matches!(target.scheme(), "https" | "http")
        || !target.username().is_empty()
        || target.password().is_some()
        || !gitlab.as_ref().is_some_and(|base| {
            target.origin() == base.origin() && target.path().starts_with(base.path())
        })
    {
        return Err("Invalid GitLab link.".into());
    }
    app.opener()
        .open_url(target.as_str(), None::<&str>)
        .map_err(|_| "Could not open the GitLab link.".to_owned())
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    tauri::Builder::default()
        .manage(Desktop::new()?)
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .setup(|app| desktop_notifications::setup(app))
        .invoke_handler(tauri::generate_handler![
            prism_desktop_info,
            direct::commands::prism_direct_info,
            direct::commands::prism_direct_connect,
            direct::commands::prism_direct_disconnect,
            direct::commands::prism_direct_request,
            direct::commands::prism_direct_cancel_request,
            direct::cherry_pick::prism_cherry_pick,
            direct::commands::prism_workspace_ai,
            workspace_export::prism_save_workspace_export,
            direct::cache::prism_direct_cache,
            direct::index::prism_direct_index,
            direct::oauth::commands::prism_direct_oauth,
            direct::oauth::commands::prism_direct_cancel_oauth,
            server_commands::prism_request,
            server_commands::prism_login,
            server_commands::prism_poll_login,
            prism_forget_session,
            desktop_notifications::prism_send_notification,
            developer_tools::prism_repository,
            developer_tools::prism_pick_repository,
            developer_tools::prism_remove_repository,
            developer_tools::prism_local_merge,
            prism_open_link
        ])
        .run(tauri::generate_context!())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::valid_token;
    use std::hint::black_box;

    #[test]
    fn validates_desktop_session_tokens() {
        assert!(valid_token(black_box(
            "abcd0123-abcd0123_abcd0123-abcd0123"
        )));
        assert!(!valid_token(black_box("too-short")));
        assert!(!valid_token(black_box(
            "abcd0123/abcd0123_abcd0123-abcd0123"
        )));
    }
}
