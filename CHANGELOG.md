# Changelog

All notable changes to Integrated Archive are documented here.

## 0.8.2 — 2026-12-28

### Fixed

- Right-clicking empty space in the file explorer no longer offers to archive the entire vault. You can still right-click a folder to archive its contents.

## 0.8.1 — 2026-12-25

### Changed

- On phones, long-press a single file in Files to access Archive in the same quick-action group as Delete. With “Ask every time” enabled, Delete still offers Archive, Delete, and Cancel for vault files outside the archive.

## 0.8.0 — 2026-12-25

### Added

- Archive and restore notes from the mobile editor menu. Mobile file menus now use Obsidian’s default grouping.
- Choose a destination folder with the new “Restore current file to…” command. Archive and restore commands now have toolbar icons.

### Changed

- Skip the preview link scan for small archives.

## 0.7.3 — 2026-12-20

### Fixed

- Limit stale-file scans to the folders selected in “Only these folders” and their subfolders.
- List only folders when opening the “Restore to…” picker.
- Update development dependencies to resolve security advisories in cross-spawn, minimatch, and semver.

## 0.7.2 — 2026-12-20

### Changed

- Speed up stale-file scans, large file selections, folder menu actions, and the “Restore to…” folder picker.
- Check for shared attachments in one vault scan per archive plan, including when archiving several notes together.
- Check whether a folder is empty without copying the paths of all remaining files.

## 0.7.1 — 2026-12-08

### Fixed

- Recheck stale files before moving them so files that become active, are edited, or disappear during confirmation are skipped.
- Clear archive history when archived files or folders are deleted, and recheck the final restore path for protected locations.
- Keep attachments shared by multiple notes ungrouped in batch archives and clear pending delete requests after a file moves.

## 0.7.0 — 2026-11-23

### Added

- Optionally archive stale files untouched for a configurable number of days ("Archive stale files" command, plus automatic checks at startup and once a day that always ask first). Off by default and never turned on automatically; limit the scan to specific folders, and protected paths are never archived.
- Route different folders to different archive locations with per-folder destinations ("Projects => Archive/Projects", longest match wins).
- Restore an archived file to a folder you pick ("Restore to…"), instead of only its original location.
- Optional ribbon icon to archive the current file.

## 0.6.2 — 2026-11-22

### Changed

- Updated dev dependencies: `eslint` (10.15.0) and `eslint-plugin-obsidianmd` (0.6.0).

## 0.6.1 — 2026-11-06

### Fixed

- Rejected archives no longer create folders before failing when the archive folder sits inside a protected location.
- Restores validate saved history paths instead of trusting them, so changing the archive folder cannot loop a restore back into the archive; paths that became protected still block the restore instead of redirecting elsewhere.
- Group restores continue past a blocked file instead of stranding the rest of the group.
- Failed automatic archiving falls back to the normal delete flow instead of making the vault undeletable, and duplicate delete requests for the same path share one archive operation.
- Archiving an already-recorded file is rejected, and group ids are unique across rapid operations.
- History over the 200-record cap evicts records for missing files first so live restores keep their way home.
- Folder archiving skips files outside the vault, and single-note archives with many attachments ask for confirmation like bulk operations do.

### Changed

- Shared attachments claimed by two notes in one batch stay ungrouped instead of sticking to the first note, and stored original paths no longer count as guessed locations in restore warnings.
- Incoming-link scans are cached per batch operation, and the folder command checks for work without walking the whole subtree on every palette hover.

## 0.6.0 — 2026-11-02

### Added

- Optionally archive a note's linked attachments (images, PDFs, and other non-note files) together with it ("Archive linked attachments" under Archiving settings, off by default). Linked notes are never included; attachments already in the archive or in protected paths are skipped.
- Optionally include attachments linked from other notes ("Include shared attachments"); otherwise shared attachments stay in place.
- Restoring or undoing a note archived with attachments restores its attachments together, including in bulk archive and restore.

### Changed

- Updated dev dependencies: `@types/bun` (1.4.4) and `@types/node` (26.6.6).

## 0.5.1 — 2026-10-20

### Fixed

- Defer archive operations, delete prompts, and bulk confirmations until the workspace layout is ready, fixing a flash of a box over the loading screen when Obsidian opens. Modal content is now built in `onOpen` so no DOM is touched before the modal is shown.

## 0.5.0 — 2026-10-18

### Added

- Optionally delete folders that become empty after archiving ("Clean up empty folders" under Archiving settings). The vault root, the archive folder, and protected paths are never deleted.
- Ignore files outside the vault (Obsidian 1.14.4 external files) across archive, restore, menus, commands, and delete interception.

### Changed

- Updated dev dependencies: `obsidian` (1.14.4), `eslint` (10.13.0), `@types/bun` (1.4.3), and `@types/node` (26.6.5). Aligned the package manager with bun 1.4.3 and the nested `obsidian` copy with 1.14.4.

### Fixed

- Concurrent delete requests no longer bypass automatic archiving; duplicate requests share the pending archive operation.
- Restores of new archive records preserve subsequent metadata edits and remove only the archive tag added by the plugin.
- Multi-file archive menus exclude protected files.
- Archive folder edits reject overlaps with protected paths.

### Security

- Pinned the transitive `obsidian` copy to 1.14.4 so no `moment` below the patched 2.31.0 remains in the dependency tree (GHSA-4p3w-j4w9-5jqw).

## 0.4.0 — 2026-10-05

### Added

- Confirm bulk archive and restore operations over 10 files.
- Block restores into protected paths and archiving when the archive folder sits inside a protected path, with a settings validation for overlapping paths.
- Redirect direct `trashFile` deletes to the archive in "Archive automatically" mode.

### Changed

- Hide "Archive all files in current folder" at the vault root so it cannot archive the whole vault.
- Clarified one-file-at-a-time undo ("Undo last file archive"), the 200-record history cap, Markdown-only stored original paths, and folder deletes using the normal flow.
- Normalized stored tags (`#foo` → `foo`) and deep-cloned metadata snapshots.

### Fixed

- Restoring a root-level file no longer creates a spurious `note.m/` folder.
- Renaming the archive folder (or an ancestor) keeps and rewrites archive history instead of dropping it.
- Legacy restores in flat mode recover nested paths (`Archive/Projects/note.md` → `Projects/note.md`).
- Delete prompt no longer double-deletes: archiving consumes the delete, and "Delete" trashes exactly once across one-step and two-step Explorer flows.

## 0.3.2 — 2026-10-04

### Changed

- Updated dev dependencies: `eslint` (10.11.0), `@types/node` (26.6.3), and `globals` (17.13.0).

## 0.3.1 — 2026-09-20

### Security

- Updated the transitive dev dependencies `fast-uri` (3.1.6) and `js-yaml` (4.3.2) to resolve published advisories.

## 0.3.0 — 2026-09-20

### Added

- Optionally store each note's original path in its frontmatter so it can be restored even when archive history is lost or synced from another device.
- Archive every file in a folder from the file menu or the command palette, including nested files.
- Protect vault-relative paths so they are never archived.

### Changed

- Reconcile archive history through the operation queue, removing a race with archive and restore writes.
- Updated dependencies and pinned the Bun package manager to 1.4.2.

### Fixed

- Prevented a configured date property from overwriting the `tags` property.
- Repaired duplicate property names that reused a default name, including collisions with the tag property.
- Reconcile archive history when folders containing archived files are renamed or moved, and drop records whose files leave the archive.
- Matched existing archive tags case-insensitively so they are not duplicated.
- Added collision suffixes correctly for leading-dot files such as `.gitignore`.
- Validated the date format setting.

## 0.2.0 — 2026-08-04

### Added

- Restore archived files to their original locations.
- Undo the most recent available archive operation.
- Archive or restore multiple selected files from the file menu.
- Collision-safe restores when the original path is occupied.
- Reversal of metadata changes when a recorded archive operation is restored.
- Inline validation for archive folders, tags, and metadata property names.
- Automated version bumping and official Obsidian lint checks.

### Changed

- Existing created and last-edited properties are preserved by default, with an option to replace them.
- Invalid or externally edited settings are repaired safely when loaded.
- Delete interception now composes safely with other plugins and unloads cleanly.

### Fixed

- Prevented empty or invalid archive tags from being written to frontmatter.
- Prevented enabled date fields from sharing the same frontmatter property.

## 0.1.2 — 2026-08-02

- Adopted Obsidian 1.13's searchable settings API.

## 0.1.1 — 2026-08-02

- Added release attestations and addressed initial community review feedback.

## 0.1.0 — 2026-08-02

- Initial release.
