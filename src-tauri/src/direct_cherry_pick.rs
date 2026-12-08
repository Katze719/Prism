#![expect(
    clippy::unreachable,
    reason = "Tauri generates a Result-type assertion in a never-executed branch of an async command wrapper"
)]

use std::{
    env,
    ffi::OsString,
    io::ErrorKind,
    path::{Path, PathBuf},
    process::{Command, Output, Stdio},
};

use super::{Connection, ConnectionState, authenticated_request, git_sha, gitlab_json, oauth};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use reqwest::{Client, Method};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Manager as _, State};
use url::Url;

use crate::Desktop;

const PREPARE_ERROR: &str = "Git could not prepare the cherry-pick.";

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
/// Identifies the existing GitLab project and branch to update.
pub struct Target {
    project_id: u64,
    branch: String,
}

#[derive(Serialize)]
/// Identifies the commit pushed to the destination repository.
pub struct ResultCommit {
    sha: String,
    url: String,
}

struct Git<'a> {
    directory: &'a Path,
    executable: PathBuf,
    path: OsString,
    authorization: String,
    name: &'a str,
    email: &'a str,
}

impl Git<'_> {
    fn run(&self, args: &[&str], remote: bool) -> Result<Output, String> {
        let mut command = Command::new(&self.executable);
        command
            .args(args)
            .current_dir(self.directory)
            .env_clear()
            .envs(env::vars_os().filter(|(key, _)| {
                matches!(
                    key.to_string_lossy().to_ascii_lowercase().as_str(),
                    "systemroot"
                        | "windir"
                        | "tmp"
                        | "temp"
                        | "tmpdir"
                        | "http_proxy"
                        | "https_proxy"
                        | "all_proxy"
                        | "no_proxy"
                        | "ssl_cert_file"
                        | "ssl_cert_dir"
                )
            }))
            .env("PATH", &self.path)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env(
                "GIT_CONFIG_GLOBAL",
                self.directory.join(".git/prism-global-config"),
            )
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GIT_ALLOW_PROTOCOL", "https:http")
            .env("GIT_COMMITTER_NAME", self.name)
            .env("GIT_COMMITTER_EMAIL", self.email)
            .stdin(Stdio::null())
            .stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt as _;
            command.creation_flags(0x0800_0000);
        }
        if remote {
            command.envs([
                ("GIT_CONFIG_COUNT", "4"),
                ("GIT_CONFIG_KEY_0", "http.extraHeader"),
                ("GIT_CONFIG_VALUE_0", &self.authorization),
                ("GIT_CONFIG_KEY_1", "http.followRedirects"),
                ("GIT_CONFIG_VALUE_1", "false"),
                ("GIT_CONFIG_KEY_2", "http.lowSpeedLimit"),
                ("GIT_CONFIG_VALUE_2", "1"),
                ("GIT_CONFIG_KEY_3", "http.lowSpeedTime"),
                ("GIT_CONFIG_VALUE_3", "15"),
            ]);
        }
        command.output().map_err(|error| {
            if error.kind() == ErrorKind::NotFound {
                "Install Git to cherry-pick across projects.".into()
            } else {
                "Git could not complete the cherry-pick.".into()
            }
        })
    }

    fn require(&self, args: &[&str], remote: bool, error: &str) -> Result<String, String> {
        let output = self.run(args, remote)?;
        if output.status.success() {
            Ok(String::from_utf8_lossy(&output.stdout).trim().to_owned())
        } else {
            Err(error.to_owned())
        }
    }

    fn cherry_pick(
        &self,
        source: &str,
        destination: &str,
        sha: &str,
        branch: &str,
        before_push: impl FnOnce() -> Result<(), String>,
    ) -> Result<String, String> {
        let branch = format!("refs/heads/{branch}");
        self.require(
            &["check-ref-format", &branch],
            false,
            "Choose a valid target branch.",
        )?;
        let format = if sha.len() == 64 { "sha256" } else { "sha1" };
        self.require(
            &["init", "--template=", &format!("--object-format={format}")],
            false,
            PREPARE_ERROR,
        )?;
        self.require(
            &[
                "fetch",
                "--no-tags",
                "--no-recurse-submodules",
                "--depth=2",
                "--",
                source,
                sha,
            ],
            true,
            "Git could not fetch the merge commit from the source project.",
        )?;
        self.require(
            &[
                "fetch",
                "--no-tags",
                "--no-recurse-submodules",
                "--depth=1",
                "--",
                destination,
                &branch,
            ],
            true,
            "Git could not fetch the target branch.",
        )?;
        let previous = self.require(&["rev-parse", "FETCH_HEAD"], false, PREPARE_ERROR)?;
        self.require(
            &["checkout", "--detach", "--no-recurse-submodules", &previous],
            false,
            PREPARE_ERROR,
        )?;
        if !self
            .run(&["cherry-pick", "--no-commit", "-m", "1", sha], false)?
            .status
            .success()
        {
            let conflicts = self.require(&["ls-files", "--unmerged"], false, PREPARE_ERROR)?;
            return Err(if conflicts.is_empty() {
                "Git could not apply the merge commit.".into()
            } else {
                "Cherry-pick conflict. Cherry-pick the commit manually.".into()
            });
        }
        let changes = self.run(&["diff", "--cached", "--quiet"], false)?;
        match changes.status.code() {
            Some(0) => return Err("There is nothing to cherry-pick into this branch.".into()),
            Some(1) => (),
            _ => return Err(PREPARE_ERROR.into()),
        }
        self.require(
            &["commit", "--no-gpg-sign", "-C", sha],
            false,
            PREPARE_ERROR,
        )?;
        let commit = self.require(&["rev-parse", "HEAD"], false, PREPARE_ERROR)?;
        before_push()?;
        // The commit descends from the fetched tip. The lease also guards against a deleted or reset branch.
        self.require(
            &[
                "push",
                "--no-recurse-submodules",
                &format!("--force-with-lease={branch}:{previous}"),
                "--",
                destination,
                &format!("HEAD:{branch}"),
            ],
            true,
            "GitLab did not accept the push. Check the target branch and your write permissions.",
        )?;
        Ok(commit)
    }
}

async fn gitlab(client: &Client, connection: &Connection, path: &str) -> Result<Value, String> {
    let url = connection
        .base
        .join(&format!("api/v4/{path}"))
        .map_err(|_| "Invalid GitLab URL.")?;
    let response = authenticated_request(
        client,
        url,
        &connection.token,
        Method::GET,
        None,
        connection.oauth.is_some(),
        false,
    )
    .await?;
    if !response.status().is_success() {
        return Err(match response.status().as_u16() {
            401 => "Your GitLab authorization expired. Sign in again.",
            403 | 404 => {
                "This GitLab item is unavailable or you do not have permission to access it."
            }
            _ => "GitLab is unavailable. Try again shortly.",
        }
        .into());
    }
    Ok(gitlab_json(response).await?.0)
}

fn project_url(project: &Value, field: &str, base: &Url) -> Option<Url> {
    let url = base.join(project.get(field)?.as_str()?).ok()?;
    (url.origin() == base.origin()
        && url.path().starts_with(base.path())
        && url.path() != base.path()
        && url.username().is_empty()
        && url.password().is_none()
        && url.query().is_none()
        && url.fragment().is_none())
    .then_some(url)
}

/// Pushes the merge commit to an existing branch in another project on the active GitLab instance.
///
/// Returns an error if authentication or Git fails, or when the cherry-pick requires manual resolution.
#[tauri::command]
pub async fn prism_cherry_pick(
    app: AppHandle,
    state: State<'_, Desktop>,
    generation: u64,
    project: u64,
    iid: u64,
    target: Target,
) -> Result<ResultCommit, String> {
    let connection = state
        .direct
        .get()?
        .filter(|entry| entry.generation == generation)
        .ok_or("The GitLab connection changed.")?;
    if !connection.writable {
        return Err("Connect with GitLab API write access to make changes.".into());
    }
    if project == 0 || iid == 0 || target.project_id == 0 || project == target.project_id {
        return Err("Choose a different target project.".into());
    }
    if target.branch.is_empty()
        || target.branch.chars().count() > 1024
        || target.branch.contains('\0')
    {
        return Err("Choose a valid target branch.".into());
    }
    let connection = oauth::fresh(&state.direct, &state.client, connection)
        .await
        .map_err(|error| match error {
            oauth::RefreshError::Expired => {
                "Your GitLab authorization expired. Sign in again.".into()
            }
            oauth::RefreshError::Other(message) => message,
        })?;
    let client = &state.client;
    let work = gitlab(
        client,
        &connection,
        &format!("projects/{project}/merge_requests/{iid}"),
    )
    .await?;
    let merge_commit = (work.get("state").and_then(Value::as_str) == Some("merged"))
        .then(|| {
            ["merge_commit_sha", "squash_commit_sha"]
                .into_iter()
                .filter_map(|field| work.get(field)?.as_str())
                .find(|sha| git_sha(sha))
        })
        .flatten()
        .ok_or("This merge request has no merge commit to cherry-pick.")?
        .to_owned();
    let (source, destination, person) = futures_util::future::try_join3(
        gitlab(client, &connection, &format!("projects/{project}")),
        gitlab(
            client,
            &connection,
            &format!("projects/{}", target.project_id),
        ),
        gitlab(client, &connection, "user"),
    )
    .await?;
    let repository = |project| {
        project_url(project, "http_url_to_repo", &connection.base)
            .filter(|url| {
                Path::new(url.path())
                    .extension()
                    .is_some_and(|ext| ext.eq_ignore_ascii_case("git"))
            })
            .ok_or("The project has no usable Git URL on this GitLab instance.")
    };
    let (source, remote) = (repository(&source)?, repository(&destination)?);
    let project_web_url = project_url(&destination, "web_url", &connection.base);
    let authorization = format!(
        "Authorization: Basic {}",
        STANDARD.encode(format!("oauth2:{}", connection.token))
    );
    tauri::async_runtime::spawn_blocking(move || {
        let desktop = app.state::<Desktop>();
        let _guard = desktop.repository_operations.try_lock().map_err(|_| "A repository operation is in progress. Try again when it completes.")?;
        let email = ["commit_email", "email"].into_iter().filter_map(|field| person.get(field)?.as_str())
            .find(|email| !email.is_empty()).ok_or("Set a commit email in your GitLab profile and try again.")?;
        let name = person.get("name").and_then(Value::as_str).ok_or("GitLab did not return your name.")?;
        let directory = tempfile::tempdir().map_err(|_| "Could not create a temporary Git repository.")?;
        let system_path = env::var_os("PATH").unwrap_or_default();
        let directories = || env::split_paths(&system_path).filter(|directory| directory.is_absolute());
        let path = env::join_paths(directories()).map_err(|_| "Git could not read PATH.")?;
        let executable = directories()
            .map(|directory| directory.join(if cfg!(windows) { "git.exe" } else { "git" }))
            .find(|path| path.is_file()).ok_or("Install Git to cherry-pick across projects.")?;
        let git = Git { directory: directory.path(), executable, path, authorization, name, email };
        let current = || {
            if matches!(&*desktop.direct.current()?, ConnectionState::Connected(entry) if entry.generation == generation) {
                Ok(())
            } else {
                Err("The GitLab connection changed.".into())
            }
        };
        current()?;
        let sha = git.cherry_pick(source.as_str(), remote.as_str(), &merge_commit, &target.branch, current)?;
        let url = project_web_url.map_or_else(String::new, |url| format!("{}/-/commit/{sha}", url.as_str().trim_end_matches('/')));
        Ok(ResultCommit { sha, url })
    })
    .await
    .map_err(|_| "Git could not complete the cherry-pick.")?
}
