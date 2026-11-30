use base64::Engine as _;
use std::{
    io::{ErrorKind, Write},
    path::Path,
};
use tauri::{AppHandle, Manager};

const MAX_EXPORT_BYTES: usize = 25_000_000;

fn export_name(name: &str) -> bool {
    if matches!(
        name,
        "prism-drafts.json" | "prism-snapshot.json" | "milestone-status-report.pdf"
    ) {
        return true;
    }
    name.strip_prefix("closed-issues_")
        .and_then(|dates| dates.strip_suffix(".csv"))
        .and_then(|dates| dates.split_once('_'))
        .is_some_and(|(start, end)| export_date(start) && export_date(end))
}

fn export_date(value: &str) -> bool {
    value.len() == 10
        && value.bytes().enumerate().all(|(index, byte)| {
            if matches!(index, 4 | 7) {
                byte == b'-'
            } else {
                byte.is_ascii_digit()
            }
        })
}

fn store_export(directory: &Path, name: &str, bytes: &[u8]) -> Result<String, String> {
    let invalid = "The export could not be saved in Downloads.";
    let (stem, extension) = name.rsplit_once('.').ok_or(invalid)?;
    let mut file = tempfile::NamedTempFile::new_in(directory).map_err(|_| invalid)?;
    file.write_all(bytes).map_err(|_| invalid)?;
    for number in 0..1000 {
        let filename = if number == 0 {
            name.to_owned()
        } else {
            format!("{stem} ({number}).{extension}")
        };
        let target = directory.join(filename);
        match file.persist_noclobber(&target) {
            Ok(_) => return Ok(target.to_string_lossy().into_owned()),
            Err(error) if error.error.kind() == ErrorKind::AlreadyExists => file = error.file,
            Err(_) => return Err(invalid.into()),
        }
    }
    Err("The Downloads folder already has too many copies of this export.".into())
}

/// Saves a generated Prism export in the desktop user's Downloads directory.
///
/// Returns the chosen path. Fails for unsupported names, oversized exports, or an unavailable directory.
#[expect(
    clippy::needless_pass_by_value,
    reason = "Tauri deserializes owned command arguments"
)]
#[tauri::command]
pub fn prism_save_workspace_export(
    app: AppHandle,
    name: String,
    payload: String,
) -> Result<String, String> {
    if !export_name(&name) || payload.len() > MAX_EXPORT_BYTES.div_ceil(3).saturating_mul(4) {
        return Err("Choose a supported workspace export under 25 MB.".into());
    }
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(payload)
        .map_err(|_| "The export data is invalid.")?;
    if bytes.len() > MAX_EXPORT_BYTES {
        return Err("Choose a workspace export under 25 MB.".into());
    }
    let directory = app
        .path()
        .download_dir()
        .map_err(|_| "The Downloads directory is unavailable.")?;
    std::fs::create_dir_all(&directory).map_err(|_| "The Downloads directory is unavailable.")?;
    store_export(&directory, &name, &bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[expect(
        clippy::panic_in_result_fn,
        reason = "Reports mismatched file contents while propagating file system errors"
    )]
    fn preserves_existing_exports() -> Result<(), Box<dyn std::error::Error>> {
        let directory = tempfile::tempdir()?;
        let first = store_export(directory.path(), "prism-snapshot.json", b"first")?;
        let second = store_export(directory.path(), "prism-snapshot.json", b"second")?;
        assert_ne!(first, second);
        assert_eq!(std::fs::read(first)?, b"first");
        assert_eq!(std::fs::read(second)?, b"second");
        assert!(!export_name("../prism-snapshot.json"));
        assert!(export_name("closed-issues_2026-11-01_2026-11-30.csv"));
        Ok(())
    }
}
