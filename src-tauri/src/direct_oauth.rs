use super::{Connection, ConnectionState, Direct, Identity, authenticated_request, instance};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use reqwest::{Client, Method};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    io::{BufRead, BufReader, Read, Write},
    net::TcpListener,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    thread,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
use url::Url;

const CALLBACK: &str = "http://127.0.0.1:48173/auth/callback";
const ADDRESS: &str = "127.0.0.1:48173";

#[derive(Clone, Deserialize, Serialize)]
/// OAuth refresh credentials stored in the platform keychain.
pub(super) struct Session {
    client_id: String,
    refresh_token: String,
    expires_at: u64,
}

#[derive(Deserialize)]
struct Grant {
    access_token: String,
    refresh_token: String,
    expires_in: u64,
    scope: Option<String>,
}

/// Shared cancellation flag for the command and its callback listener.
pub(super) type Cancellation = Arc<AtomicBool>;
struct Attempt<'a> {
    direct: &'a Direct,
    cancel: Cancellation,
}

impl<'a> Attempt<'a> {
    fn new(direct: &'a Direct) -> Result<Self, String> {
        let mut pending = direct
            .oauth_attempt
            .lock()
            .map_err(|_| "GitLab sign-in unavailable.")?;
        if pending.is_some() {
            return Err("A GitLab sign-in is already in progress.".into());
        }
        let cancel = Arc::new(AtomicBool::new(false));
        *pending = Some(cancel.clone());
        drop(pending);
        Ok(Self { direct, cancel })
    }
}

impl Drop for Attempt<'_> {
    fn drop(&mut self) {
        if let Ok(mut pending) = self.direct.oauth_attempt.lock() {
            *pending = None;
        }
    }
}

/// Distinguishes expired authorization from recoverable transport or response errors.
pub(super) enum RefreshError {
    Expired,
    Other(String),
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}

fn nonce() -> Result<String, String> {
    let mut bytes = [0; 32];
    getrandom::fill(&mut bytes).map_err(|_| "Could not prepare GitLab sign-in.")?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

fn callback_code(line: &str, expected: &str) -> Option<Result<String, String>> {
    let mut parts = line.split_ascii_whitespace();
    if parts.next()? != "GET" {
        return None;
    }
    let target = parts.next()?;
    if !target.starts_with("/auth/callback?") {
        return None;
    }
    let url = Url::parse(&format!("http://{ADDRESS}{target}")).ok()?;
    if url.path() != "/auth/callback" {
        return None;
    }
    let parameters: Vec<_> = url.query_pairs().collect();
    let unique = |name| {
        let mut matches = parameters
            .iter()
            .filter(|(key, _)| key == name)
            .map(|(_, value)| value.as_ref());
        matches.next().filter(|_| matches.next().is_none())
    };
    if unique("state")? != expected {
        return None;
    }
    if let Some(code) = unique("code").filter(|code| !code.is_empty()) {
        return Some(Ok(code.into()));
    }
    Some(Err("GitLab sign-in was denied. Try again.".into()))
}

fn wait_callback(
    listener: &TcpListener,
    state: &str,
    cancel: &AtomicBool,
) -> Result<String, String> {
    let started = Instant::now();
    loop {
        if cancel.load(Ordering::Relaxed) {
            return Err("GitLab sign-in cancelled.".into());
        }
        if started.elapsed() >= Duration::from_secs(180) {
            return Err("GitLab sign-in expired. Try again.".into());
        }
        let mut connection = match listener.accept() {
            Ok((connection, _)) => connection,
            Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                thread::sleep(Duration::from_millis(50));
                continue;
            }
            Err(_) => return Err("Prism could not receive the GitLab callback.".into()),
        };
        let _ = connection.set_read_timeout(Some(Duration::from_millis(500)));
        let _ = connection.set_write_timeout(Some(Duration::from_secs(1)));
        let mut request = String::new();
        let result = BufReader::new((&mut connection).take(8192))
            .read_line(&mut request)
            .ok()
            .and_then(|_| callback_code(&request, state));
        let (status, message) = match &result {
            Some(Ok(_)) => (
                "200 OK",
                "GitLab sign-in received. You can return to Prism.",
            ),
            Some(Err(_)) => (
                "400 Bad Request",
                "GitLab sign-in was denied. You can return to Prism.",
            ),
            None => (
                "404 Not Found",
                "No GitLab sign-in callback at this address.",
            ),
        };
        let _ = write!(
            connection,
            "HTTP/1.1 {status}\r\nContent-Type: text/plain; charset=utf-8\r\nCache-Control: no-store\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{message}",
            message.len()
        );
        if let Some(result) = result {
            return result;
        }
    }
}

async fn grant(
    client: &Client,
    base: &Url,
    parameters: &[(&str, &str)],
) -> Result<Grant, RefreshError> {
    let url = base
        .join("oauth/token")
        .map_err(|_| RefreshError::Other("Invalid GitLab URL.".into()))?;
    let response = client
        .post(url)
        .form(parameters)
        .send()
        .await
        .map_err(|_| RefreshError::Other("Could not reach GitLab to finish sign-in.".into()))?;
    if matches!(response.status().as_u16(), 400 | 401 | 403) {
        return Err(RefreshError::Expired);
    }
    if !response.status().is_success() {
        return Err(RefreshError::Other(
            "GitLab OAuth is temporarily unavailable.".into(),
        ));
    }
    let grant: Grant = response
        .json()
        .await
        .map_err(|_| RefreshError::Other("GitLab returned invalid OAuth credentials.".into()))?;
    let has_api = grant
        .scope
        .as_ref()
        .is_none_or(|scope| scope.split_whitespace().any(|name| name == "api"));
    if !has_api
        || grant.access_token.is_empty()
        || grant.refresh_token.is_empty()
        || grant.expires_in == 0
    {
        return Err(RefreshError::Other(
            "GitLab OAuth did not grant API access.".into(),
        ));
    }
    Ok(grant)
}

/// Reuses a valid credential or refreshes it once across concurrent calls.
/// Rejects stale generations so a late refresh cannot overwrite a replacement connection.
pub(super) async fn fresh(
    direct: &Direct,
    client: &Client,
    initial: Connection,
) -> Result<Connection, RefreshError> {
    if initial
        .oauth
        .as_ref()
        .is_none_or(|session| session.expires_at > now().saturating_add(60))
    {
        return Ok(initial);
    }
    let _refresh = direct.oauth_refresh.lock().await;
    let changed = || RefreshError::Other("The GitLab connection changed.".into());
    let current = direct
        .get()
        .map_err(RefreshError::Other)?
        .filter(|entry| entry.generation == initial.generation)
        .ok_or_else(changed)?;
    let Some(session) = &current.oauth else {
        return Ok(current);
    };
    if session.expires_at > now().saturating_add(60) {
        return Ok(current);
    }
    let renewed = grant(
        client,
        &current.base,
        &[
            ("client_id", &session.client_id),
            ("grant_type", "refresh_token"),
            ("refresh_token", &session.refresh_token),
            ("redirect_uri", CALLBACK),
        ],
    )
    .await?;
    let oauth = Some(Session {
        client_id: session.client_id.clone(),
        refresh_token: renewed.refresh_token,
        expires_at: now().saturating_add(renewed.expires_in),
    });
    let mut state = direct.current().map_err(RefreshError::Other)?;
    let ConnectionState::Connected(entry) = &mut *state else {
        return Err(changed());
    };
    if entry.generation != current.generation {
        return Err(changed());
    }
    entry.token = renewed.access_token;
    entry.oauth = oauth;
    if entry.persisted {
        let _ = Direct::persist(entry);
    }
    let updated = entry.as_ref().clone();
    drop(state);
    Ok(updated)
}

#[expect(
    clippy::unreachable,
    reason = "Tauri generates a Result-type assertion in a never-executed branch of an async command wrapper"
)]
pub mod commands {
    use super::super::{DirectInfo, cache};
    use super::{
        ADDRESS, Attempt, CALLBACK, Digest, Engine, Identity, Method, Ordering, RefreshError,
        Session, Sha256, TcpListener, URL_SAFE_NO_PAD, authenticated_request, grant, instance,
        nonce, now, wait_callback,
    };
    use crate::Desktop;
    use tauri::{AppHandle, State};
    use tauri_plugin_opener::OpenerExt;

    /// Completes GitLab authorization using PKCE and the loopback callback.
    ///
    /// Returns an error if the flow is cancelled, GitLab denies access or the connection cannot be stored.
    #[tauri::command]
    pub async fn prism_direct_oauth(
        app: AppHandle,
        state: State<'_, Desktop>,
        url: String,
        client_id: String,
    ) -> Result<DirectInfo, String> {
        let base = instance(&url)?;
        let client_id = client_id.trim();
        if !(16..=256).contains(&client_id.len())
            || !client_id
                .bytes()
                .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
        {
            return Err("Enter the OAuth application ID from GitLab.".into());
        }
        let pending = Attempt::new(&state.direct)?;
        let verifier = nonce()?;
        let csrf = nonce()?;
        let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
        let listener = TcpListener::bind(ADDRESS)
            .map_err(|_| "Prism's local GitLab callback port 48173 is unavailable.")?;
        listener
            .set_nonblocking(true)
            .map_err(|_| "Could not prepare the GitLab callback.")?;
        let mut authorization = base
            .join("oauth/authorize")
            .map_err(|_| "Invalid GitLab URL.")?;
        authorization.query_pairs_mut().extend_pairs([
            ("client_id", client_id),
            ("redirect_uri", CALLBACK),
            ("response_type", "code"),
            ("scope", "api"),
            ("state", csrf.as_str()),
            ("code_challenge", challenge.as_str()),
            ("code_challenge_method", "S256"),
        ]);
        app.opener()
            .open_url(authorization.as_str(), None::<&str>)
            .map_err(|_| "Could not open the browser for GitLab sign-in.")?;
        let cancel = pending.cancel.clone();
        let code =
            tauri::async_runtime::spawn_blocking(move || wait_callback(&listener, &csrf, &cancel))
                .await
                .map_err(|_| "The GitLab sign-in callback stopped.")??;
        let credentials = grant(&state.client, &base, &[
        ("client_id", client_id), ("grant_type", "authorization_code"), ("redirect_uri", CALLBACK),
        ("code", &code), ("code_verifier", &verifier),
    ]).await.map_err(|error| match error {
        RefreshError::Expired => "GitLab rejected the authorization. Check the public OAuth application and its callback URL.".into(),
        RefreshError::Other(message) => message,
    })?;
        let user_url = base
            .join("api/v4/user")
            .map_err(|_| "Invalid GitLab URL.")?;
        let user = authenticated_request(
            &state.client,
            user_url,
            &credentials.access_token,
            Method::GET,
            None,
            true,
            false,
        )
        .await?;
        if !user.status().is_success() {
            return Err("GitLab could not verify the signed-in account.".into());
        }
        let user: Identity = user
            .json()
            .await
            .map_err(|_| "GitLab returned an invalid profile.")?;
        if user.id == 0 || user.bot {
            return Err("Use a personal GitLab account.".into());
        }
        if pending.cancel.load(Ordering::Relaxed) {
            return Err("GitLab sign-in cancelled.".into());
        }
        let info = state.direct.save(
            base,
            credentials.access_token,
            true,
            Some(Session {
                client_id: client_id.into(),
                refresh_token: credentials.refresh_token,
                expires_at: now().saturating_add(credentials.expires_in),
            }),
        )?;
        cache::purge(&app);
        Ok(info)
    }

    /// Requests cancellation of the active authorization attempt, if one is running.
    #[tauri::command]
    pub async fn prism_direct_cancel_oauth(state: State<'_, Desktop>) -> Result<(), String> {
        let pending = state
            .direct
            .oauth_attempt
            .lock()
            .map_err(|_| "GitLab sign-in unavailable.")?;
        if let Some(flag) = pending.as_ref() {
            flag.store(true, Ordering::Relaxed);
        }
        drop(pending);
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_only_the_expected_oauth_callback() {
        assert!(matches!(
            callback_code(
                "GET /auth/callback?state=expected&code=result HTTP/1.1",
                "expected"
            ),
            Some(Ok(code)) if code == "result"
        ));
        assert!(
            callback_code(
                "GET /auth/callback?state=other&code=result HTTP/1.1",
                "expected"
            )
            .is_none()
        );
        assert!(
            callback_code(
                "GET /auth/callback?state=expected&state=other&code=result HTTP/1.1",
                "expected"
            )
            .is_none()
        );
        assert!(
            callback_code("GET /other?state=expected&code=result HTTP/1.1", "expected").is_none()
        );
    }
}
