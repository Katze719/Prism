use base64::{Engine, engine::general_purpose::STANDARD};
use chacha20poly1305::{
    KeyInit, XChaCha20Poly1305,
    aead::{Aead, Payload},
};
use serde::Deserialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
};
use tauri::{AppHandle, Manager};

use super::ConnectionState;
use crate::Desktop;

const DIRECTORY: &str = "direct-v1";
const ACTIVITY_DIRECTORY: &str = "activity-v1";
const MAX_ENTRY: u64 = 32 * 1024 * 1024;
const MAX_CACHE: u64 = 256 * 1024 * 1024;
const NONCE_SIZE: usize = 24;

/// Generates a fresh cache key, or returns no key if the OS RNG is unavailable.
pub(super) fn new_key() -> Option<String> {
    let mut key = [0; 32];
    getrandom::fill(&mut key).ok()?;
    Some(STANDARD.encode(key))
}

fn directory(app: &AppHandle) -> Option<PathBuf> {
    Some(app.path().app_cache_dir().ok()?.join(DIRECTORY))
}

fn activity_directory(app: &AppHandle) -> Option<PathBuf> {
    Some(
        app.path()
            .app_local_data_dir()
            .ok()?
            .join(ACTIVITY_DIRECTORY),
    )
}

/// Best-effort removal of the direct cache after its credential has been replaced or removed.
pub(super) fn purge(app: &AppHandle) {
    super::index::purge(app);
    if let Some(path) = directory(app) {
        let _ = fs::remove_dir_all(path);
    }
    if let Some(path) = activity_directory(app) {
        let _ = fs::remove_dir_all(path);
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
/// Keeps workspace snapshots, search indexes and activity history in separate encrypted namespaces.
pub enum CacheKind {
    Workspace,
    Search,
    Activity,
}

#[derive(Deserialize)]
#[serde(tag = "action", rename_all = "snake_case")]
/// Cache actions accepted from the desktop reader.
pub enum CacheRequest {
    Read,
    Write { value: Value },
    Remove,
}

/// Accesses local snapshots owned by the verified direct connection.
/// A successful write returns `true`. Reads and failed writes have no value on a cache miss.
#[tauri::command]
pub async fn prism_direct_cache(
    app: AppHandle,
    generation: u64,
    kind: CacheKind,
    id: u64,
    part: Option<u16>,
    request: CacheRequest,
) -> Option<Value> {
    tauri::async_runtime::spawn_blocking(move || {
        let activity = matches!(kind, CacheKind::Activity);
        let root = if activity {
            activity_directory(&app)?
        } else {
            directory(&app)?
        };
        let state = app.state::<Desktop>();
        // Hold the connection through the filesystem operation so a replacement cannot race a write.
        let guard = state.direct.current().ok()?;
        let ConnectionState::Connected(connection) = &*guard else {
            return None;
        };
        if connection.generation != generation || !connection.persisted {
            return None;
        }
        let user = connection.verified_user?;
        let key = STANDARD.decode(connection.cache_key.as_deref()?).ok()?;
        let cipher = XChaCha20Poly1305::new_from_slice(&key).ok()?;
        let kind = match kind {
            CacheKind::Workspace => "workspace",
            CacheKind::Search => "search",
            CacheKind::Activity => "activity",
        };
        let mut scope = format!("{DIRECTORY}:{}:{user}:{kind}:{id}", connection.base);
        let name = hex::encode(Sha256::digest(scope.as_bytes()));
        let path = part.map_or_else(
            || root.join(&name),
            |part| {
                scope.push('.');
                scope.push_str(&part.to_string());
                root.join(format!("{name}.{part:04x}"))
            },
        );
        let result = match request {
            CacheRequest::Read => read(&path, &cipher, scope.as_bytes()),
            CacheRequest::Write { value } => {
                write(&path, &cipher, scope.as_bytes(), &value).map(|()| {
                    if !activity {
                        trim(&root, &path);
                    }
                    Value::Bool(true)
                })
            }
            CacheRequest::Remove => {
                let _ = fs::remove_file(path);
                if part.is_none() {
                    remove_parts(&root, &name);
                }
                None
            }
        };
        drop(guard);
        result
    })
    .await
    .ok()
    .flatten()
}

fn hex_length(value: &str, length: usize) -> bool {
    value.len() == length && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn remove_parts(root: &Path, parent: &str) {
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    for entry in entries.filter_map(Result::ok) {
        let name = entry.file_name();
        if name
            .to_str()
            .and_then(|name| name.split_once('.'))
            .is_some_and(|(name, part)| name == parent && hex_length(part, 4))
        {
            let _ = fs::remove_file(entry.path());
        }
    }
}

fn read(path: &Path, cipher: &XChaCha20Poly1305, scope: &[u8]) -> Option<Value> {
    let mut data = Vec::new();
    fs::File::open(path)
        .ok()?
        .take(MAX_ENTRY + 1)
        .read_to_end(&mut data)
        .ok()?;
    if u64::try_from(data.len()).ok()? > MAX_ENTRY {
        return None;
    }
    let (nonce, encrypted) = data.split_at_checked(NONCE_SIZE)?;
    let nonce: &[u8; NONCE_SIZE] = nonce.try_into().ok()?;
    let decoded = cipher
        .decrypt(
            nonce.into(),
            Payload {
                msg: encrypted,
                aad: scope,
            },
        )
        .ok()?;
    serde_json::from_slice(&decoded).ok()
}

fn write(path: &Path, cipher: &XChaCha20Poly1305, scope: &[u8], value: &Value) -> Option<()> {
    let data = serde_json::to_vec(value).ok()?;
    let mut nonce = [0; NONCE_SIZE];
    getrandom::fill(&mut nonce).ok()?;
    let encrypted = cipher
        .encrypt(
            (&nonce).into(),
            Payload {
                msg: &data,
                aad: scope,
            },
        )
        .ok()?;
    if u64::try_from(encrypted.len())
        .ok()?
        .saturating_add(u64::try_from(NONCE_SIZE).ok()?)
        > MAX_ENTRY
    {
        return None;
    }
    let root = path.parent()?;
    fs::create_dir_all(root).ok()?;
    let mut staged = tempfile::NamedTempFile::new_in(root).ok()?;
    staged.write_all(&nonce).ok()?;
    staged.write_all(&encrypted).ok()?;
    staged.as_file().sync_all().ok()?;
    staged.persist(path).ok()?;
    Some(())
}

fn trim(root: &Path, keep: &Path) {
    let Ok(entries) = fs::read_dir(root) else {
        return;
    };
    let mut total = 0_u64;
    let mut files: Vec<_> = entries
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let info = entry.metadata().ok()?;
            let name = entry.file_name();
            let name = name.to_str()?;
            let recognized = name.split_once('.').map_or_else(
                || hex_length(name, 64),
                |(name, part)| hex_length(name, 64) && hex_length(part, 4),
            );
            if !info.is_file() || !recognized {
                return None;
            }
            total = total.saturating_add(info.len());
            Some((info.modified().ok()?, info.len(), entry.path()))
        })
        .collect();
    if total <= MAX_CACHE {
        return;
    }
    files.sort_unstable_by_key(|(time, _, _)| *time);
    for (_, size, path) in files {
        if total <= MAX_CACHE {
            break;
        }
        if path != keep && fs::remove_file(path).is_ok() {
            total = total.saturating_sub(size);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    #[expect(
        clippy::panic_in_result_fn,
        reason = "Assertions report fixture mismatches while I/O errors propagate separately"
    )]
    fn cache_is_encrypted_scoped_and_replaced_atomically() -> Result<(), Box<dyn std::error::Error>>
    {
        let root = tempfile::tempdir()?;
        let path = root.path().join("entry");
        let cipher = XChaCha20Poly1305::new((&[1; 32]).into());
        let other = XChaCha20Poly1305::new((&[2; 32]).into());
        let value = json!({ "title": "private fixture" });
        assert!(write(&path, &cipher, b"alice", &value).is_some());
        let first = fs::read(&path)?;
        assert!(!first.windows(15).any(|slice| slice == b"private fixture"));
        assert_eq!(read(&path, &cipher, b"alice"), Some(value));
        assert_eq!(read(&path, &other, b"alice"), None);
        assert_eq!(read(&path, &cipher, b"bob"), None);
        {
            let mut staged = tempfile::NamedTempFile::new_in(root.path())?;
            staged.write_all(b"interrupted")?;
        }
        assert_eq!(fs::read(&path)?, first);
        let replacement = json!({ "title": "updated" });
        assert!(write(&path, &cipher, b"alice", &replacement).is_some());
        assert_eq!(read(&path, &cipher, b"alice"), Some(replacement));
        fs::write(&path, b"truncated")?;
        assert_eq!(read(&path, &cipher, b"alice"), None);
        Ok(())
    }
}
