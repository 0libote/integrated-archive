# Integrated Archive

Integrated Archive moves files out of active work without treating them as disposable.

<p align="center">
  <img src="assets/context-menu.jpeg" alt="Archive below Delete in the file menu" width="260">
  <img src="assets/archive-prompt.jpeg" alt="Archive or delete prompt" width="560">
</p>

## Features

- **Archive current file** command and optional file-menu action.
- Restore archived files to their original locations, undo the latest available archive operation, or restore a file to a folder you pick ("Restore to…").
- Optionally archive a note's linked attachments (images, PDFs, and other non-note files) together with it. Attachments linked from other notes stay in place unless shared attachments are included, and restoring the note brings its attachments back.
- Archive or restore multiple selected files at once, or archive every file in a folder.
- Choose whether Delete asks each time, archives automatically, or uses Obsidian’s normal delete flow.
- The optional prompt offers **Archive / Delete / Cancel**. Delete follows your configured Obsidian trash setting and may be permanent.
- Configurable archive folder with optional original folder structure.
- Optionally route different folders to different archive locations with per-folder destinations (`Projects => Archive/Projects`, longest match wins).
- Optionally archive stale files untouched for a configurable number of days, with a scan limited to chosen folders. Checks run at startup and once a day, list every candidate, and always ask before archiving. Off by default and never turned on automatically.
- Optional ribbon icon to archive the current file.
- Optionally delete folders that become empty after archiving.
- Optional archive tag and archived, created, and last-edited frontmatter dates.
- Optionally write the original path into archived notes so they can be restored even when archive history is lost or synced to another device.
- Protect paths that should never be archived.
- Collision-safe names such as `note (1).md`; existing files are never overwritten.
- Files already inside the archive use Obsidian's normal delete flow.
- Existing created and last-edited properties are preserved by default.

## Use

**On phones**, press and hold a file in **Files** to find **Archive** alongside **Delete** in the quick actions. With **Settings → Integrated Archive → When deleting** set to **Ask every time** (the default), tapping **Delete** on a vault file outside the archive opens **Archive / Delete / Cancel**. Folders and already archived files follow Obsidian’s normal delete flow.

**On mobile**, open a note and search **Commands** for **Integrated Archive**. Choose **Archive current file** for an active note, or **Restore current file from archive** or **Restore current file to…** for an archived note. To keep an action handy, add it under **Settings → Interface → Editor commands**. The mobile editor context menu also offers archive and restore actions when **Show archive in file menus** is enabled.

Right-click a file and select **Archive**, or run **Integrated Archive: Archive current file** from the command palette. Right-click a folder and select **Archive**, or run **Integrated Archive: Archive all files in current folder**, to archive every eligible file inside it. Configure the folder, per-folder destinations (`Projects => Archive/Projects`, one rule per line, longest match wins), delete prompt, tag, property names, folder structure, empty-folder cleanup, and date format under **Settings → Integrated Archive**.

Right-click an archived file and select **Restore from archive**, or run **Integrated Archive: Restore current file from archive**. Restores return files to their recorded original paths, reverse metadata added or replaced by that archive operation while preserving subsequent edits (for new archive records), and use collision-safe names if those paths are occupied. **Integrated Archive: Undo last file archive** restores the newest archived file that is still available. Undo works one operation at a time: archiving N files takes N undos, while a note archived with its attachments restores together. **Restore to…** on an archived file moves that file to a folder you pick (attachments archived with it stay archived until restored separately).

Enable **Archive linked attachments** under Archiving settings to move a Markdown note's images, PDFs, and other linked files with it. Linked notes are never included. Attachments already in the archive, in protected paths, or linked from other notes are skipped unless **Include shared attachments** is on. Each attachment gets its own archive record grouped with the note, so restoring or undoing the note restores its attachments too.

Enable **Store original path in notes** under the Restore settings to write each note's original location into its frontmatter. Restores fall back to this value when archive history is unavailable, for example after syncing the vault to another device. Only Markdown notes store this property; images, PDFs, and other files rely on archive history.

Add vault-relative paths under **Protected paths** to keep files or folders out of the archive. Archive actions are hidden for protected files, and batch commands skip them. Restores into protected paths are blocked, and the archive folder itself cannot sit inside a protected path.

Archiving more than 10 files at once asks for confirmation. **Archive all files in current folder** is hidden at the vault root so it cannot archive the whole vault, and folder deletes always use Obsidian's normal delete flow (the archive-on-delete setting applies to files only).

Enable **Archive stale files** under Stale archiving settings to look for files untouched for a chosen number of days. Obsidian checks at startup and once a day; every run lists the candidates and asks before archiving anything, and the open file is always skipped. Limit the scan with **Only these folders**, or leave it empty for the whole vault. Protected paths are never archived, and the toggle stays off until turned on in settings.

Archive history keeps the newest 200 records; older restores are evicted first.

The plugin works locally inside your vault. It has no network access, accounts, telemetry, or external services.

## Vault access

**Restore to…** lists vault folders for the destination picker. **Archive stale files** lists all vault files only when no folders are selected. With **Only these folders** set, it searches inside those folders, including subfolders.

When checking whether an attachment is shared, the plugin lists Markdown notes and checks Obsidian’s local link and embed caches. This protects attachments referenced by notes outside the selected folders, even when the resolved link index is out of date.

## Install

Integrated Archive requires Obsidian 1.13 or later.

### Community plugins

Once Integrated Archive is listed in the Obsidian Community Plugins directory:

1. Open **Settings → Community plugins**.
2. Select **Browse**, search for **Integrated Archive**, and select **Install**.
3. Select **Enable**.

### Manual installation

1. Download `main.js` and `manifest.json` from the latest [GitHub release](https://github.com/0libote/integrated-archive/releases/latest).
2. Create `<vault>/.obsidian/plugins/integrated-archive/`.
3. Copy both downloaded files into that folder.
4. Reload Obsidian, then enable **Integrated Archive** under **Settings → Community plugins**.

## Install for development

```sh
bun install
bun run build
```

Copy `manifest.json` and `main.js` into:

```text
<vault>/.obsidian/plugins/integrated-archive/
```

Then enable **Integrated Archive** under **Settings → Community plugins**.

Run `bun run dev` while developing and `bun run check` before committing. Run `bun run test:coverage` for a coverage report (thresholds in `bunfig.toml` fail the run if lines or functions drop below 85%/75%).

`bun run check` verifies release versions, type-checks and bundles the plugin, runs the official Obsidian ESLint rules, and executes the test suite with coverage enforced. CI runs the same steps as parallel `lint`, `typecheck`, `test` (with an `lcov` artifact), and `build` jobs.

## Release

Bump `package.json`, `manifest.json`, and `versions.json` together, then push a tag with that exact version and no `v` prefix:

```sh
bun run bump 0.2.0
bun run check
git add package.json manifest.json versions.json
git commit -m "Release 0.2.0"
git tag 0.2.0
git push origin main 0.2.0
```

GitHub Actions verifies the version, builds the plugin, and creates a release containing the files Obsidian needs.

## License

[MIT](LICENSE)
