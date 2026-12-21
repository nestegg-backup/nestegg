//! Read a snapshot back after the upload (decision 0015).
//!
//! Success of `proxmox-backup-client backup` only means the client exited
//! with 0. Before a run counts as succeeded, the snapshot is checked on the
//! server: every uploaded archive is listed, the metadata blob restores
//! with the configured key and matches what was uploaded byte for byte,
//! and the inventory archive (if any) restores and matches the local
//! inventory. Data archives are not restored (too expensive); the server's
//! own verification jobs cover their chunks.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result};

use crate::client::{Client, RestoreRequest, SnapshotInfo};

/// What the run uploaded.
pub struct Expected<'a> {
    pub snapshot: &'a str,
    /// Archive names as in the backup spec (`home.pxar`, `inventory.pxar`).
    pub archives: Vec<String>,
    /// The archives were uploaded with `--crypt-mode encrypt`.
    pub encrypted: bool,
    /// Exact bytes of the uploaded metadata file.
    pub metadata: &'a [u8],
    /// Local inventory directory, if `inventory.pxar` was uploaded.
    pub inventory: Option<&'a Path>,
}

#[derive(Debug, PartialEq)]
pub enum Outcome {
    Verified,
    /// Something was read back and did not match (content differs, an archive
    /// is missing): a real verification failure.
    Failed(String),
    /// The read-back could not be completed because the server stopped
    /// answering or a time limit was hit. The snapshot may well exist; nothing
    /// was proven. Reported as a verification failure, but it is a server
    /// availability problem, not a persistent fault (decisions 0015, 0021).
    Unavailable(String),
    Cancelled,
}

/// Problems of a `snapshot files` listing: archives that are missing or
/// were not stored encrypted although the run asked for it.
pub fn listing_problems(files_json: &str, archives: &[String], encrypted: bool) -> Vec<String> {
    let mut problems = Vec::new();
    for archive in archives {
        // Every part counts: a split archive with one unencrypted part is not
        // encrypted.
        let modes = crate::client::crypt_modes_for_archive(files_json, archive);
        if modes.is_empty() {
            if crate::client::size_for_archive(files_json, archive).is_none() {
                problems.push(format!("{archive} is missing"));
                continue;
            }
            // Listed, but the listing has no crypt mode (older server).
        } else if encrypted && let Some(mode) = modes.iter().find(|m| *m != "encrypt") {
            problems.push(format!("{archive} is not encrypted (crypt mode {mode})"));
        }
        if let Some(part) = missing_split_part(files_json, archive) {
            problems.push(format!("{archive} is incomplete: {part} is missing"));
        }
    }
    problems
}

/// A split archive (`metadata` change detection) is stored as two files; one
/// without the other cannot be restored. Returns the missing part, if any.
fn missing_split_part(files_json: &str, archive: &str) -> Option<String> {
    let base = archive.strip_suffix(".pxar")?;
    let names: Vec<String> = serde_json::from_str::<serde_json::Value>(files_json)
        .ok()?
        .as_array()?
        .iter()
        .filter_map(|f| f["filename"].as_str().map(String::from))
        .collect();
    let meta = format!("{base}.mpxar.didx");
    let payload = format!("{base}.ppxar.didx");
    match (names.contains(&meta), names.contains(&payload)) {
        (true, false) => Some(format!("{base}.ppxar")),
        (false, true) => Some(format!("{base}.mpxar")),
        _ => None,
    }
}

/// Regular files below `dir`, relative path → content.
fn read_tree(dir: &Path) -> Result<BTreeMap<PathBuf, Vec<u8>>> {
    let mut files = BTreeMap::new();
    let mut stack = vec![dir.to_path_buf()];
    while let Some(current) = stack.pop() {
        for entry in std::fs::read_dir(&current)
            .with_context(|| format!("cannot read {}", current.display()))?
        {
            let entry = entry?;
            let path = entry.path();
            let kind = entry.file_type()?;
            if kind.is_dir() {
                stack.push(path);
            } else if kind.is_file() {
                let rel = path.strip_prefix(dir).unwrap_or(&path).to_path_buf();
                let bytes = std::fs::read(&path)
                    .with_context(|| format!("cannot read {}", path.display()))?;
                files.insert(rel, bytes);
            }
        }
    }
    Ok(files)
}

/// File that `proxmox-backup-client` adds to the root of every archive
/// made with `--exclude` (the exclude patterns of the run).
const CLIENT_EXCLUDE_FILE: &str = ".pxarexclude-cli";

/// Differences between the local inventory and its restored copy.
pub fn compare_trees(local: &Path, restored: &Path) -> Result<Vec<String>> {
    let local = read_tree(local)?;
    let mut restored = read_tree(restored)?;
    if !local.contains_key(Path::new(CLIENT_EXCLUDE_FILE)) {
        restored.remove(Path::new(CLIENT_EXCLUDE_FILE));
    }
    let mut problems = Vec::new();
    for (path, bytes) in &local {
        match restored.get(path) {
            None => problems.push(format!("{} is missing", path.display())),
            Some(other) if other != bytes => {
                problems.push(format!("{} has different content", path.display()))
            }
            Some(_) => {}
        }
    }
    for path in restored.keys().filter(|p| !local.contains_key(*p)) {
        problems.push(format!("{} was not uploaded", path.display()));
    }
    Ok(problems)
}

/// Snapshots the server's own verification marked as failed.
pub fn failed_snapshots(list: &[SnapshotInfo]) -> Vec<String> {
    list.iter()
        .filter(|s| s.verified.as_deref() == Some("failed"))
        .map(|s| s.snapshot.clone())
        .collect()
}

/// Read `expected.snapshot` back from the server. `work` is a private,
/// root-only directory that the caller removes afterwards. `cancelled`
/// is polled between the steps.
pub fn read_back(
    client: &Client,
    expected: &Expected<'_>,
    work: &Path,
    log: &mut dyn FnMut(&str),
    cancelled: &dyn Fn() -> bool,
) -> Outcome {
    match read_back_steps(client, expected, work, log, cancelled) {
        Ok(outcome) => outcome,
        // A client stopped by a cancel request fails; report the cancel.
        Err(_) if cancelled() => Outcome::Cancelled,
        Err(e) => {
            let message = format!(
                "the snapshot {} could not be read back from the server: {e:#}",
                expected.snapshot
            );
            // A read-back that failed because the server stopped answering or a
            // time limit was hit is only an availability problem (the snapshot
            // may exist); it does not pause the retries. A mismatch comes back
            // as `Ok(Outcome::Failed(..))` from the steps, not here.
            if is_unavailable(&e) {
                Outcome::Unavailable(message)
            } else {
                Outcome::Failed(message)
            }
        }
    }
}

/// Whether a read-back error is a server-availability problem (the server
/// stopped answering, a connection failed, or a time limit was hit) rather than
/// a real fault. Decided by type, not by the words of the message: the time
/// limits nestegg imposes on the bounded client calls carry
/// [`crate::client::TimedOut`], and a bounded call whose client reported a
/// transport failure carries [`crate::client::Unreachable`]. An error text from
/// the server that happens to say "timed out" is a real failure.
fn is_unavailable(e: &anyhow::Error) -> bool {
    crate::client::is_unavailable_error(e)
}

fn read_back_steps(
    client: &Client,
    expected: &Expected<'_>,
    work: &Path,
    log: &mut dyn FnMut(&str),
    cancelled: &dyn Fn() -> bool,
) -> Result<Outcome> {
    let mismatch = |what: String| {
        Outcome::Failed(format!(
            "the snapshot {} on the server does not match what was uploaded: {what}",
            expected.snapshot
        ))
    };
    // 1. Every archive is listed. Bounded and cancellable so a server that
    // fell asleep right after the upload cannot make the read-back hang.
    let files =
        client.snapshot_files_bounded(expected.snapshot, crate::client::readback_list_timeout())?;
    let mut archives = expected.archives.clone();
    archives.push(crate::metadata::ARCHIVE.to_string());
    let mut problems = listing_problems(&files, &archives, expected.encrypted);
    if client.master_public_key().is_some() {
        // The RSA envelope is already encrypted to the household master key,
        // so its crypt-mode need not be the archives' crypt-mode.
        problems.extend(listing_problems(
            &files,
            &["rsa-encrypted.key".into()],
            false,
        ));
    }
    if !problems.is_empty() {
        return Ok(mismatch(problems.join("; ")));
    }
    log(&format!("read-back: {} archives listed", archives.len()));
    if cancelled() {
        return Ok(Outcome::Cancelled);
    }

    // 2. The metadata blob restores with the configured key, byte for byte.
    let Some(fetched) = crate::metadata::fetch(client, expected.snapshot, work)? else {
        return Ok(mismatch(format!("{} is missing", crate::metadata::ARCHIVE)));
    };
    if fetched.bytes != expected.metadata {
        return Ok(mismatch(format!(
            "{} has different content ({} bytes instead of {})",
            crate::metadata::ARCHIVE,
            fetched.bytes.len(),
            expected.metadata.len()
        )));
    }
    log(&format!(
        "read-back: {} restored and identical",
        crate::metadata::ARCHIVE
    ));
    if cancelled() {
        return Ok(Outcome::Cancelled);
    }

    // 3. The inventory restores and matches the local copy.
    if let Some(local) = expected.inventory {
        let target = work.join("inventory");
        let mut client_log = Vec::new();
        // The key is handed over explicitly when encryption is on, so the
        // client verifies the manifest signature (decision 0016); bounded and
        // cancellable (decision 0015).
        client
            .restore_bounded(
                &RestoreRequest {
                    snapshot: expected.snapshot,
                    archive: "inventory.pxar",
                    target: &target,
                    patterns: &[],
                    key: client.configured_key()?,
                },
                crate::client::readback_restore_timeout(),
                &mut client_log,
            )
            .context("restoring inventory.pxar failed")?;
        let problems = compare_trees(local, &target)?;
        if !problems.is_empty() {
            return Ok(mismatch(format!("inventory.pxar: {}", problems.join("; "))));
        }
        log("read-back: inventory.pxar restored and identical");
    }
    if cancelled() {
        return Ok(Outcome::Cancelled);
    }
    Ok(Outcome::Verified)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unavailability_is_decided_by_type_not_by_text() {
        use crate::client::{TimedOut, Unreachable};
        // nestegg's own time limit, also below added context.
        let timeout = anyhow::Error::from(TimedOut("listing timed out after 5s".into()))
            .context("restoring inventory.pxar failed");
        assert!(is_unavailable(&timeout));
        let transport = anyhow::Error::from(Unreachable("connection refused".into()));
        assert!(is_unavailable(&transport));
        // Words in an error from the server are not a type.
        let server_text = anyhow::anyhow!("Error: verification task timed out on the server")
            .context("restoring inventory.pxar failed");
        assert!(!is_unavailable(&server_text));
        let refused_text = anyhow::anyhow!("connection refused");
        assert!(!is_unavailable(&refused_text));
    }

    #[test]
    fn listing_detects_missing_and_unencrypted_archives() {
        let json = r#"[
          {"filename":"home.pxar.didx","crypt-mode":"encrypt","size":10},
          {"filename":"data.mpxar.didx","crypt-mode":"encrypt","size":1},
          {"filename":"data.ppxar.didx","crypt-mode":"encrypt","size":9},
          {"filename":"etc.pxar.didx","crypt-mode":"none","size":10},
          {"filename":"nestegg-meta.conf.blob","crypt-mode":"encrypt","size":300},
          {"filename":"index.json.blob","crypt-mode":"sign-only","size":1}
        ]"#;
        let names = |v: &[&str]| v.iter().map(|s| s.to_string()).collect::<Vec<_>>();
        assert!(listing_problems(json, &names(&["home.pxar", "data.pxar"]), true).is_empty());
        assert!(listing_problems(json, &names(&["nestegg-meta.conf"]), true).is_empty());
        assert_eq!(
            listing_problems(json, &names(&["home.pxar", "inventory.pxar"]), true),
            vec!["inventory.pxar is missing".to_string()]
        );
        assert_eq!(
            listing_problems(json, &names(&["etc.pxar"]), true),
            vec!["etc.pxar is not encrypted (crypt mode none)".to_string()]
        );
        assert!(listing_problems(json, &names(&["etc.pxar"]), false).is_empty());
        let mixed = r#"[{"filename":"data.mpxar.didx","crypt-mode":"encrypt","size":1},
            {"filename":"data.ppxar.didx","crypt-mode":"none","size":9}]"#;
        assert_eq!(
            listing_problems(mixed, &names(&["data.pxar"]), true),
            vec!["data.pxar is not encrypted (crypt mode none)".to_string()]
        );
        // One part of a split archive alone cannot be restored.
        let half = r#"[{"filename":"data.mpxar.didx","crypt-mode":"encrypt","size":1}]"#;
        assert_eq!(
            listing_problems(half, &names(&["data.pxar"]), true),
            vec!["data.pxar is incomplete: data.ppxar is missing".to_string()]
        );
        // Listing without crypt modes: presence is enough.
        assert!(
            listing_problems(
                r#"[{"filename":"home.pxar.didx","size":1}]"#,
                &names(&["home.pxar"]),
                true
            )
            .is_empty()
        );
    }

    #[test]
    fn trees_are_compared_file_by_file() {
        let a = tempfile::tempdir().unwrap();
        let b = tempfile::tempdir().unwrap();
        for dir in [a.path(), b.path()] {
            std::fs::create_dir(dir.join("sub")).unwrap();
            std::fs::write(dir.join("layout.json"), "{}").unwrap();
            std::fs::write(dir.join("sub/x.txt"), "x").unwrap();
        }
        assert!(compare_trees(a.path(), b.path()).unwrap().is_empty());
        // Added by the client to every archive made with excludes.
        std::fs::write(b.path().join(".pxarexclude-cli"), "**/.cache").unwrap();
        assert!(compare_trees(a.path(), b.path()).unwrap().is_empty());
        std::fs::write(b.path().join("sub/.pxarexclude-cli"), "x").unwrap();
        assert_eq!(
            compare_trees(a.path(), b.path()).unwrap(),
            vec!["sub/.pxarexclude-cli was not uploaded".to_string()]
        );
        std::fs::remove_file(b.path().join("sub/.pxarexclude-cli")).unwrap();
        std::fs::write(b.path().join("sub/x.txt"), "y").unwrap();
        std::fs::remove_file(b.path().join("layout.json")).unwrap();
        std::fs::write(b.path().join("extra.txt"), "e").unwrap();
        let problems = compare_trees(a.path(), b.path()).unwrap();
        assert_eq!(
            problems,
            vec![
                "layout.json is missing".to_string(),
                "sub/x.txt has different content".to_string(),
                "extra.txt was not uploaded".to_string(),
            ]
        );
        assert!(compare_trees(a.path(), &a.path().join("nope")).is_err());
    }

    #[test]
    fn failed_server_verification_is_collected() {
        let json = r#"[
          {"backup-type":"host","backup-id":"desktop","backup-time":1794000000,"files":[],
           "verification":{"state":"failed","upid":"x"}},
          {"backup-type":"host","backup-id":"desktop","backup-time":1793000000,"files":[],
           "verification":{"state":"ok","upid":"y"}},
          {"backup-type":"host","backup-id":"desktop","backup-time":1792000000,"files":[]}
        ]"#;
        let list = crate::client::parse_snapshot_list(json).unwrap();
        assert_eq!(
            failed_snapshots(&list),
            vec!["host/desktop/2026-11-06T21:20:00Z".to_string()]
        );
        assert!(failed_snapshots(&list[1..]).is_empty());
    }
}
