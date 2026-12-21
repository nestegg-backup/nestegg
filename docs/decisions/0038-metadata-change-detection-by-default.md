# 0038 – `metadata` change detection by default

- Status: accepted
- Date: 2026-11-20

## Context

Without `--change-detection-mode` the official client runs in `legacy`
mode: every file of every source is read and chunked on every run, and only
chunks the server does not have yet are uploaded. For a home directory of a
few hundred gigabytes that means reading all of it every day, although
almost nothing changed. The client's `metadata` mode compares each file's
metadata with the previous snapshot and reuses the data of unchanged files
without reading them.

`change_detection_mode` could already be set, but nothing set it, and the
mode had never run end to end. Running the end-to-end tests with it showed
that it did not work with nestegg:

- **File browsing failed for encrypted backups.** A `metadata` snapshot has
  no `catalog.pcat1` file; the client reads the catalog from the `.mpxar`
  parts. nestegg decided from the crypt mode of `catalog.pcat1` whether
  `catalog dump` needs the key, found none and asked without it.
- **Archive sizes were not recorded.** The client reports a split archive
  as two lines, `home.ppxar` and `home.mpxar`; nestegg looked for
  `home.pxar`.
- **A half-stored archive passed the read-back.** The listing check of
  decision 0015 accepted `home.pxar` if any part was listed, so a snapshot
  with `home.mpxar` but without `home.ppxar` counted as complete.
- **The restore page offered nothing.** The web UI took restorable
  archives from file names ending in `.pxar.didx` only.
- **The rescue stick misjudged the disk size.** It read the size of the
  system archive from `system.pxar.didx` only and fell back to the used
  space of the old disk, which on btrfs with snapshots is far larger.

## Decision

1. An unset `backup.change_detection_mode` means `metadata`
   (`config::DEFAULT_CHANGE_DETECTION_MODE`). An explicit `legacy` or `data`
   is kept; `legacy` passes no flag at all, so it also works with a client
   that predates the option (before 3.2.5). The unset value is not written
   into `config.toml`, so the default can change with nestegg.
2. `catalog dump` gets the key when `catalog.pcat1` is encrypted or, without
   that file, when an `.mpxar` part is encrypted.
3. Archive sizes add up both parts of a split archive.
4. The read-back fails a run when only one part of a split archive is
   listed ("home.pxar is incomplete: home.ppxar is missing"), and when any
   part is not encrypted although encryption is on.
5. Archives keep their configured names (`home.pxar`) everywhere nestegg
   shows or restores them, including the web UI's list of restorable
   archives; the client resolves them to the split parts. The rescue stick
   adds up both parts for the size of the system archive.
6. The offline backup from the booted stick (decision 0027) stays on the
   client's default: it is a one-off backup without a previous snapshot to
   compare with.

## Consequences

- The first run after an upgrade reads everything once (there is no
  previous `.mpxar` to compare with); later runs read only changed files.
- A file whose content changed while size and modification time stayed the
  same is not read again. That is the client's documented trade-off of this
  mode; `change_detection_mode = "legacy"` restores the old behaviour.
- Snapshots of both kinds stay restorable side by side: restore, browse,
  rescue and stick handle `.pxar` and `.mpxar`/`.ppxar` archives.
- The end-to-end tests now run in `metadata` mode and check that the
  archives are stored split.
