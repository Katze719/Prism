use crate::{Desktop, direct};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{ErrorKind, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
};
use tauri::{AppHandle, Manager as _};
use tauri_plugin_dialog::DialogExt as _;
use tauri_plugin_opener::OpenerExt as _;
use url::Url;

type Identity = (Url, u64, u64);
const NO_MAPPING: &str = "Link a local clone of this GitLab project first.";

fn account_directory(app: &AppHandle, (base, user, _): &Identity) -> Result<PathBuf, String> {
    let account = hex::encode(Sha256::digest(format!("{base}:{user}")));
    Ok(app
        .path()
        .app_local_data_dir()
        .map_err(|_| "Prism local storage is unavailable.")?
        .join("repositories")
        .join(account))
}

fn mapping_path(app: &AppHandle, identity: &Identity, project: u64) -> Result<PathBuf, String> {
    if project == 0 {
        return Err("Choose a GitLab project.".into());
    }
    Ok(account_directory(app, identity)?.join(format!("{project}.json")))
}

fn load_mapping(path: &Path) -> Result<Option<PathBuf>, String> {
    match fs::read(path) {
        Ok(contents) => {
            serde_json::from_slice(&contents).map_err(|_| "Link this project again.".into())
        }
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(_) => Err("The repository mapping could not be read.".into()),
    }
}

fn save_mapping(path: &Path, root: &Path) -> Result<(), String> {
    let failure = "The repository mapping could not be saved.";
    let dir = path.parent().ok_or(failure)?;
    fs::create_dir_all(dir).map_err(|_| failure)?;
    let mut file = tempfile::NamedTempFile::new_in(dir).map_err(|_| failure)?;
    let contents = serde_json::to_vec(root).map_err(|_| failure)?;
    file.write_all(&contents).map_err(|_| failure)?;
    file.persist(path).map_err(|_| failure)?;
    Ok(())
}

fn git(directory: &Path, args: &[&str], failure: &str) -> Result<String, String> {
    let result = Command::new("git")
        .arg("-C")
        .arg(directory)
        .args([
            "-c",
            "protocol.ext.allow=never",
            "-c",
            "protocol.file.allow=never",
        ])
        .args(args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::null())
        .output()
        .map_err(|error| {
            if error.kind() == ErrorKind::NotFound {
                "Install Git and make it available on PATH.".into()
            } else {
                failure.to_owned()
            }
        })?;
    if !result.status.success() {
        return Err(failure.into());
    }
    String::from_utf8(result.stdout).map_err(|_| "Git returned a path Prism could not read.".into())
}

fn repository_root(directory: &Path) -> Result<PathBuf, String> {
    let root = git(
        directory,
        &["rev-parse", "--show-toplevel"],
        "Choose a working folder inside a Git clone.",
    )?;
    Path::new(root.trim_end_matches(['\r', '\n']))
        .canonicalize()
        .map_err(|_| "Git working folder is unavailable.".into())
}

fn remote_matches(base: &Url, project_path: &str, remote: &str) -> bool {
    if !direct::repo_path(project_path) {
        return false;
    }
    let project_path = project_path.trim_matches('/');
    let instance_path = base.path().trim_matches('/');
    let http_path = if instance_path.is_empty() {
        project_path.to_owned()
    } else {
        format!("{instance_path}/{project_path}")
    };
    let matches_path = |actual: &str, expected: &str| {
        let actual = actual.trim_matches('/');
        actual == expected || actual.strip_suffix(".git") == Some(expected)
    };
    if let Ok(url) = Url::parse(remote) {
        if url.host_str() != base.host_str() || url.query().is_some() || url.fragment().is_some() {
            return false;
        }
        return match url.scheme() {
            "https" | "http" => {
                url.origin() == base.origin() && matches_path(url.path(), &http_path)
            }
            "ssh" => matches_path(url.path(), project_path) || matches_path(url.path(), &http_path),
            _ => false,
        };
    }
    remote
        .split_once('@')
        .and_then(|(_, host_path)| host_path.split_once(':'))
        .is_some_and(|(host, path)| {
            base.host_str()
                .is_some_and(|expected| expected.eq_ignore_ascii_case(host))
                && (matches_path(path, project_path) || matches_path(path, &http_path))
        })
}

fn matching_remote(repository: &Path, base: &Url, project_path: &str) -> Result<String, String> {
    let failure =
        "No Git remote matches this GitLab project. Check git remote -v in the selected clone.";
    for name in git(repository, &["remote"], failure)?
        .lines()
        .filter(|name| !name.starts_with('-'))
    {
        let url = git(repository, &["remote", "get-url", name], failure)?;
        if remote_matches(base, project_path, url.trim_end_matches(['\r', '\n'])) {
            return Ok(name.to_owned());
        }
    }
    Err(failure.into())
}

#[expect(
    clippy::needless_pass_by_value,
    reason = "Tauri commands receive an owned app handle"
)]
#[tauri::command]
pub fn prism_repository(app: AppHandle, project: u64) -> Result<Option<PathBuf>, String> {
    let identity = app.state::<Desktop>().direct.developer_identity()?;
    load_mapping(&mapping_path(&app, &identity, project)?)
}

#[tauri::command]
pub async fn prism_pick_repository(
    app: AppHandle,
    project: u64,
    project_path: String,
) -> Result<Option<PathBuf>, String> {
    let identity = app.state::<Desktop>().direct.developer_identity()?;
    let mapping = mapping_path(&app, &identity, project)?;
    tauri::async_runtime::spawn_blocking(move || {
        let Some(folder) = app
            .dialog()
            .file()
            .set_title("Choose a local Git clone")
            .blocking_pick_folder()
        else {
            return Ok(None);
        };
        let folder = folder.into_path().map_err(|_| "Choose a local folder.")?;
        let repo = repository_root(&folder)?;
        matching_remote(&repo, &identity.0, &project_path)?;
        let desktop = app.state::<Desktop>();
        let _guard = desktop
            .repository_operations
            .lock()
            .map_err(|_| "Repository settings are unavailable.")?;
        if desktop.direct.developer_identity()? != identity {
            return Err("The active GitLab account changed.".into());
        }
        save_mapping(&mapping, &repo)?;
        Ok(Some(repo))
    })
    .await
    .map_err(|_| "The repository picker could not complete.")?
}

#[expect(
    clippy::needless_pass_by_value,
    reason = "Tauri commands receive an owned app handle"
)]
#[tauri::command]
pub fn prism_remove_repository(app: AppHandle, project: u64) -> Result<(), String> {
    let desktop = app.state::<Desktop>();
    let _guard = desktop
        .repository_operations
        .try_lock()
        .map_err(|_| "A repository operation is in progress. Try again when it completes.")?;
    let identity = desktop.direct.developer_identity()?;
    let path = mapping_path(&app, &identity, project)?;
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
        Err(_) => Err("The mapping could not be removed.".into()),
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalMerge {
    project: u64,
    project_path: String,
    iid: u64,
    head: String,
    action: LocalAction,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum LocalAction {
    Checkout,
    Open {
        editor: Editor,
        file: Option<String>,
        line: Option<u32>,
    },
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
enum Editor {
    Default,
    Vscode,
}

fn head_at(root: &Path, head: &str) -> bool {
    git(
        root,
        &["rev-parse", "HEAD"],
        "Could not read the checked-out commit.",
    )
    .is_ok_and(|value| value.trim().eq_ignore_ascii_case(head))
}

fn common_dir(root: &Path) -> Result<PathBuf, String> {
    let value = git(
        root,
        &["rev-parse", "--path-format=absolute", "--git-common-dir"],
        "Could not identify the Git repository.",
    )?;
    Path::new(value.trim_end_matches(['\r', '\n']))
        .canonicalize()
        .map_err(|_| "Could not identify the Git repository.".into())
}

fn verify_worktree(path: &Path, root: &Path, head: &str) -> Result<(), String> {
    if repository_root(path)?
        != path
            .canonicalize()
            .map_err(|_| "The merge request worktree is unavailable.")?
        || common_dir(path)? != common_dir(root)?
        || !head_at(path, head)
    {
        return Err("A different checkout already exists at the worktree path. Move it or restore its original commit.".into());
    }
    Ok(())
}

fn checkout(path: &Path, root: &Path, remote: &str, input: &LocalMerge) -> Result<(), String> {
    if path.exists() {
        return verify_worktree(path, root, &input.head);
    }
    let parent = path.parent().ok_or("The worktree folder is unavailable.")?;
    fs::create_dir_all(parent).map_err(|_| "The worktree folder could not be created.")?;
    let mr_ref = format!("refs/merge-requests/{}/head", input.iid);
    let local_ref = format!(
        "refs/prism/merge-requests/{}/{}/{}",
        input.project, input.iid, input.head
    );
    let refspec = format!("{mr_ref}:{local_ref}");
    git(
        root,
        &[
            "fetch",
            "--no-tags",
            "--no-recurse-submodules",
            "--no-write-fetch-head",
            "--",
            remote,
            &refspec,
        ],
        "Git could not fetch the merge request. Check the remote, your Git credentials, and MR permissions.",
    )?;
    let fetched = git(
        root,
        &["rev-parse", "--verify", &format!("{local_ref}^{{commit}}")],
        "The merge request commit was not fetched.",
    )?;
    if !fetched.trim().eq_ignore_ascii_case(&input.head) {
        return Err(
            "New commits arrived in GitLab. Reload changes before checking out the merge request."
                .into(),
        );
    }
    git(
        root,
        &[
            "worktree",
            "add",
            "--detach",
            path.to_str()
                .ok_or("The worktree path is not valid UTF-8.")?,
            &input.head,
        ],
        "Git could not create the worktree. Check your disk space and git worktree list.",
    )?;
    Ok(())
}

fn open_at(
    app: &AppHandle,
    root: &Path,
    editor: Editor,
    file: Option<&str>,
    line: Option<u32>,
) -> Result<(), String> {
    let path = if let Some(file) = file {
        if !direct::repo_path(file) {
            return Err("The diff has an unsupported file path.".into());
        }
        git(
            root,
            &[
                "--literal-pathspecs",
                "ls-files",
                "--error-unmatch",
                "--",
                file,
            ],
            "This file is unavailable in the local checkout.",
        )?;
        let path = root
            .join(file)
            .canonicalize()
            .map_err(|_| "This file is unavailable in the local checkout.")?;
        if !path.starts_with(root) || !path.is_file() {
            return Err("The file is outside the local checkout.".into());
        }
        path
    } else {
        root.to_path_buf()
    };
    match editor {
        Editor::Default => app
            .opener()
            .open_path(path.to_string_lossy(), None::<&str>)
            .map_err(|_| "No system app could open this path.".into()),
        Editor::Vscode => {
            let file =
                Url::from_file_path(path).map_err(|()| "VS Code cannot open this file path.")?;
            let address = format!(
                "vscode://file{}{}",
                file.path(),
                line.filter(|line| *line > 0)
                    .map_or_else(String::new, |line| format!(":{line}:1"))
            );
            app.opener().open_url(address, None::<&str>).map_err(|_| {
                "Install VS Code with its URL handler, or choose the system default editor.".into()
            })
        }
    }
}

#[tauri::command]
pub async fn prism_local_merge(app: AppHandle, input: LocalMerge) -> Result<PathBuf, String> {
    let selected = app.state::<Desktop>().direct.developer_identity()?;
    if input.iid == 0 || !direct::git_sha(&input.head) {
        return Err("A valid merge request diff version is required.".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let desktop = app.state::<Desktop>();
        let _guard = desktop.repository_operations.try_lock().map_err(|_| "A repository operation is in progress. Try again when it completes.")?;
        if desktop.direct.developer_identity()? != selected { return Err("The active GitLab account changed.".into()); }
        let root = load_mapping(&mapping_path(&app, &selected, input.project)?)?.ok_or(NO_MAPPING)?;
        let root = repository_root(&root)?;
        let remote = matching_remote(&root, &selected.0, &input.project_path)?;
        let path = account_directory(&app, &selected)?.join("worktrees").join(input.project.to_string())
            .join(format!("mr-{}-{}", input.iid, input.head));
        match input.action {
            LocalAction::Checkout => {
                checkout(&path, &root, &remote, &input)?;
                Ok(path)
            }
            LocalAction::Open { editor, file, line } => {
                let root = if path.exists() {
                    verify_worktree(&path, &root, &input.head)?;
                    path.canonicalize().map_err(|_| "The worktree folder is unavailable.")?
                } else if head_at(&root, &input.head) || file.is_none() {
                    root
                } else { return Err("Check out this merge request version in a worktree before opening the file.".into()); };
                open_at(&app, &root, editor, file.as_deref(), line)?;
                Ok(root)
            }
        }
    }).await.map_err(|_| "The Git operation could not complete.")?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[expect(
        clippy::panic_in_result_fn,
        reason = "Fixture setup errors propagate separately from assertions"
    )]
    fn matches_only_the_selected_gitlab_project() -> Result<(), url::ParseError> {
        let base = Url::parse("https://gitlab.example.test/company/")?;
        assert!(remote_matches(
            &base,
            "team/project",
            "https://gitlab.example.test/company/team/project.git"
        ));
        assert!(remote_matches(
            &base,
            "team/project",
            "git@gitlab.example.test:team/project.git"
        ));
        assert!(remote_matches(
            &base,
            "team/project",
            "ssh://git@gitlab.example.test:2222/team/project.git"
        ));
        assert!(!remote_matches(
            &base,
            "team/project",
            "https://gitlab.example.test/team/project.git"
        ));
        assert!(!remote_matches(
            &base,
            "team/project",
            "https://gitlab.example.test:8080/company/team/project.git"
        ));
        assert!(!remote_matches(
            &base,
            "team/project",
            "https://gitlab.example.test@unknown.test/company/team/project.git"
        ));
        assert!(!remote_matches(
            &base,
            "team/project",
            "git@gitlab.example.test:team/project/other.git"
        ));
        Ok(())
    }
}
