import {
  App,
  FuzzySuggestModal,
  type Menu,
  type MenuItem,
  Modal,
  Notice,
  Platform,
  Plugin,
  PluginSettingTab,
  Setting,
  SettingDefinitionItem,
  TAbstractFile,
  TFile,
  TFolder,
  getLinkpath,
  moment,
  normalizePath,
} from "obsidian";
import { ArchiveManager, type ArchiveGroupResult, type ArchiveHost, type RestoreGroupResult } from "./archive";
import { runBatch } from "./batch";
import { installDeletionInterceptor, type DeleteChoice } from "./delete";
import {
  DEFAULT_DATA,
  parsePathList,
  sanitizeData,
  type ArchiveData,
  type ArchiveSettings,
  validateArchiveFolder,
  validateDateFormat,
  validateDateProperty,
  validateExcludedOverlap,
  validateExcludedPaths,
  validateFolderDestinations,
  validatePropertySlot,
  validateStaleDays,
  validateTag,
} from "./settings";

const createMoment = moment as unknown as (timestamp: number) => { format(pattern: string): string };

abstract class ChoiceModal<T> extends Modal {
  private resolve?: (choice: T) => void;
  private readonly fallback: T;

  constructor(app: App, fallback: T) {
    super(app);
    this.fallback = fallback;
  }

  choose(): Promise<T> {
    return new Promise((resolve) => {
      this.resolve = resolve;
      this.open();
    });
  }

  protected finish(choice: T): void {
    this.resolve?.(choice);
    this.resolve = undefined;
    this.close();
  }

  onClose(): void {
    this.contentEl.empty();
    this.resolve?.(this.fallback);
    this.resolve = undefined;
  }
}

class ArchiveDeleteModal extends ChoiceModal<DeleteChoice> {
  constructor(app: App, private readonly file: TFile) {
    super(app, "cancel");
  }

  override onOpen(): void {
    // Build UI here (rather than in choose()) so nothing touches the DOM
    // until Obsidian actually opens the modal. Building content earlier
    // risks attaching DOM while the loading splash is still visible.
    this.setTitle("Archive or delete?");
    this.contentEl.createEl("p", { text: `What would you like to do with “${this.file.name}”?` });
    this.contentEl.createEl("p", { text: "Delete follows your Obsidian trash setting and may be permanent." });
    new Setting(this.contentEl)
      .addButton((button) => button.setButtonText("Cancel").onClick(() => this.finish("cancel")))
      .addButton((button) => button.setButtonText("Delete").setDestructive().onClick(() => this.finish("delete")))
      .addButton((button) => button.setButtonText("Archive").setCta().onClick(() => this.finish("archive")));
  }
}

export const BULK_CONFIRM_THRESHOLD = 10;

const STALE_SCAN_INTERVAL_MS = 24 * 60 * 60 * 1000;
const STALE_PREVIEW_COUNT = 10;

export function needsBulkConfirm(count: number, threshold = BULK_CONFIRM_THRESHOLD): boolean {
  return count > threshold;
}

export function isExternalFile(file: TFile): boolean {
  // TExternalFile (Obsidian 1.14.4+) extends TFile and adds getRealPath().
  // Duck-type the capability instead of importing the class so this keeps
  // working on older app versions where the export does not exist.
  return typeof (file as { getRealPath?: unknown }).getRealPath === "function";
}

function addMenuAction(menu: Menu, section: "danger" | "action" | "quick", configure: (item: MenuItem) => void) {
  menu.addItem((item) => {
    if (section === "quick" || !Platform.isMobile) item.setSection(section);
    configure(item);
  });
}

class ConfirmBulkModal extends ChoiceModal<boolean> {
  constructor(app: App, private readonly title: string, private readonly message: string) {
    super(app, false);
  }

  override onOpen(): void {
    // See ArchiveDeleteModal: build UI on open so no DOM is touched before
    // the modal is actually shown (e.g. over the startup splash).
    this.setTitle(this.title);
    this.contentEl.createEl("p", { text: this.message });
    new Setting(this.contentEl)
      .addButton((button) => button.setButtonText("Cancel").onClick(() => this.finish(false)))
      .addButton((button) => button.setButtonText("Continue").setCta().onClick(() => this.finish(true)));
  }
}

class FolderPickerModal extends FuzzySuggestModal<string> {
  private resolve?: (folder: string | null) => void;

  constructor(app: App, private readonly folders: string[]) {
    super(app);
  }

  pick(): Promise<string | null> {
    return new Promise((resolve) => {
      this.resolve = resolve;
      this.open();
    });
  }

  getItems(): string[] {
    return this.folders;
  }

  getItemText(folder: string): string {
    return folder;
  }

  onChooseItem(folder: string): void {
    this.resolve?.(folder);
    this.resolve = undefined;
  }

  onClose(): void {
    super.onClose();
    this.resolve?.(null);
    this.resolve = undefined;
  }
}

export default class IntegratedArchivePlugin extends Plugin {
  settings: ArchiveData = DEFAULT_DATA;
  private archiveManager!: ArchiveManager<TFile>;
  private settingTab!: ArchiveSettingTab;
  private layoutReadyPromise: Promise<void> = Promise.resolve();

  async onload(): Promise<void> {
    await this.loadSettings();
    // Resolve once the workspace layout is ready. Deletion prompts, archive
    // modals, and their Notices must wait for this: opening them while the
    // startup splash is still visible flashes a box over the loading screen,
    // and mutating the vault before layout is ready risks racing startup.
    this.layoutReadyPromise = new Promise<void>((resolve) => {
      const workspace = this.app.workspace as unknown as {
        layoutReady?: boolean;
        onLayoutReady?: (callback: () => unknown) => void;
      };
      if (!workspace || workspace.layoutReady || typeof workspace.onLayoutReady !== "function") {
        resolve();
      } else {
        workspace.onLayoutReady(() => resolve());
      }
    });
    const host: ArchiveHost<TFile> = {
      createFolder: (path) => this.app.vault.createFolder(path).then(() => undefined),
      deleteFolder: async (path) => {
        const entry = this.app.vault.getAbstractFileByPath(path);
        // Route through the file manager so empty-folder cleanup respects the
        // user's trash preference. Only already-empty folders reach this point.
        if (entry instanceof TFolder) await this.app.fileManager.trashFile(entry);
      },
      formatDate: (timestamp, pattern) => createMoment(timestamp).format(pattern),
      getArchiveHistory: () => this.settings.archiveHistory,
      getEntryKind: (path) => {
        const entry = this.app.vault.getAbstractFileByPath(path);
        if (entry instanceof TFile) return "file";
        return entry ? "folder" : null;
      },
      getFile: (path) => {
        const entry = this.app.vault.getAbstractFileByPath(path);
        return entry instanceof TFile ? entry : null;
      },
      isFolderEmpty: (path) => {
        const entry = this.app.vault.getAbstractFileByPath(path);
        return entry instanceof TFolder && entry.children.length === 0;
      },
      getFrontmatter: (file) => Promise.resolve(this.app.metadataCache.getFileCache(file)?.frontmatter),
      listIncomingLinks: (paths) => this.collectIncomingLinks(paths),
      listOutgoingLinks: (sourcePath) => this.collectOutgoingLinks(sourcePath),
      normalizePath,
      now: Date.now,
      processFrontMatter: (file, update) => this.app.fileManager.processFrontMatter(file, update),
      renameFile: (file, destination) => this.app.fileManager.renameFile(file, destination),
      saveArchiveHistory: async (records) => {
        this.settings.archiveHistory = records;
        await this.saveData(this.settings);
      },
    };
    this.archiveManager = new ArchiveManager(host, () => this.settings);
    this.settingTab = new ArchiveSettingTab(this.app, this);
    this.addSettingTab(this.settingTab);

    this.addCommand({
      id: "archive-current-file",
      icon: "archive",
      name: "Archive current file",
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file || !this.isVaultFile(file) || this.isArchived(file) || this.archiveManager.isExcludedPath(file.path)) return false;
        if (!checking) void this.archive(file);
        return true;
      },
    });

    this.addCommand({
      id: "restore-current-file",
      icon: "undo-2",
      name: "Restore current file from archive",
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file || !this.isVaultFile(file) || !this.isArchived(file)) return false;
        if (!checking) void this.restore(file);
        return true;
      },
    });

    this.addCommand({
      id: "restore-current-file-to",
      icon: "folder-input",
      name: "Restore current file to…",
      checkCallback: (checking) => {
        const file = this.app.workspace.getActiveFile();
        if (!file || !this.isVaultFile(file) || !this.isArchived(file)) return false;
        if (!checking) void this.restoreTo(file);
        return true;
      },
    });

    this.addCommand({
      id: "undo-last-archive",
      icon: "history",
      name: "Undo last file archive",
      checkCallback: (checking) => {
        if (!this.archiveManager.canUndo()) return false;
        if (!checking) void this.undoLastArchive();
        return true;
      },
    });

    this.addCommand({
      id: "archive-current-folder",
      icon: "folder-archive",
      name: "Archive all files in current folder",
      checkCallback: (checking) => {
        const folder = this.activeFolder();
        if (!folder) return false;
        // Enablement checks run on every palette hover: stop at the first
        // eligible file instead of walking the whole subtree.
        if (checking) return this.hasArchivableFiles(folder);
        const files = this.collectArchivableFiles(folder);
        if (!files.length) return false;
        void this.archiveMany(files);
        return true;
      },
    });

    this.addCommand({
      id: "archive-stale-files",
      icon: "archive",
      name: "Archive stale files",
      checkCallback: (checking) => {
        // Enabled state only: scanning every Markdown file on each palette
        // hover would be wasteful, so availability is a cheap flag check and
        // the scan itself runs after the user invokes the command.
        if (!this.settings.staleArchiving) return false;
        if (!checking) void this.archiveStaleFiles();
        return true;
      },
    });

    if (this.settings.showRibbonIcon) {
      this.addRibbonIcon("archive", "Archive current file", () => {
        const file = this.app.workspace.getActiveFile();
        if (!file || !this.isVaultFile(file) || this.isArchived(file) || this.archiveManager.isExcludedPath(file.path)) {
          new Notice("No archivable file is active.");
          return;
        }
        void this.archive(file);
      });
    }

    if (this.settings.staleArchiving) {
      // Stale scans always ask before archiving: enabling the toggle only
      // arms the schedule, and every run ends in a confirmation modal.
      void this.waitForLayoutReady().then(() => this.archiveStaleFiles());
      const timer = window.setInterval(() => {
        void this.archiveStaleFiles();
      }, STALE_SCAN_INTERVAL_MS);
      this.register(() => window.clearInterval(timer));
    }

    const addArchiveActions = (menu: Menu, file: TAbstractFile, source?: string) => {
      if (!this.settings.showArchiveMenu) return;
      if (file instanceof TFolder) {
        if (this.archiveManager.isArchivedPath(file.path)) return;
        const files = this.collectArchivableFiles(file);
        if (!files.length) return;
        addMenuAction(menu, "danger", (item) => item
          .setTitle(`Archive ${files.length} ${files.length === 1 ? "file" : "files"}`)
          .setIcon("archive")
          .onClick(() => void this.archiveMany(files)));
        return;
      }
      if (!this.isVaultFile(file)) return;
      if (this.isArchived(file)) {
        addMenuAction(menu, "action", (item) => item
          .setTitle("Restore from archive")
          .setIcon("undo-2")
          .onClick(() => void this.restore(file)));
        addMenuAction(menu, "action", (item) => item
          .setTitle("Restore to…")
          .setIcon("undo-2")
          .onClick(() => void this.restoreTo(file)));
      } else if (!this.archiveManager.isExcludedPath(file.path)) {
        const quick = Platform.isPhone && source === "file-explorer-context-menu";
        addMenuAction(menu, quick ? "quick" : "danger", (item) => item
          .setTitle("Archive")
          .setIcon("archive")
          .onClick(() => void this.archive(file)));
      }
    };
    this.registerEvent(this.app.workspace.on("file-menu", addArchiveActions));
    if (Platform.isMobile) {
      this.registerEvent(this.app.workspace.on("editor-menu", (menu, _editor, info) => {
        if (info.file) addArchiveActions(menu, info.file);
      }));
    }

    this.registerEvent(this.app.workspace.on("files-menu", (menu, files) => {
      if (!this.settings.showArchiveMenu) return;
      const activeFiles: TFile[] = [];
      const archivedFiles: TFile[] = [];
      const isArchived = this.archiveManager.createArchiveLookup();
      for (const file of files) {
        if (!this.isVaultFile(file)) continue;
        if (isArchived(file.path)) archivedFiles.push(file);
        else if (!this.archiveManager.isExcludedPath(file.path)) activeFiles.push(file);
      }
      if (activeFiles.length) {
        addMenuAction(menu, "danger", (item) => item
          .setTitle(`Archive ${activeFiles.length} ${activeFiles.length === 1 ? "file" : "files"}`)
          .setIcon("archive")
          .onClick(() => void this.archiveMany(activeFiles)));
      }
      if (archivedFiles.length) {
        addMenuAction(menu, "action", (item) => item
          .setTitle(`Restore ${archivedFiles.length} ${archivedFiles.length === 1 ? "file" : "files"}`)
          .setIcon("undo-2")
          .onClick(() => void this.restoreMany(archivedFiles)));
      }
    }));

    this.registerEvent(this.app.vault.on("rename", (file, oldPath) => {
      void this.archiveManager.reconcileRename(oldPath, file.path)
        .catch((error) => console.error("Integrated Archive rename:", error));
    }));
    this.registerEvent(this.app.vault.on("delete", (file) => {
      void this.archiveManager.reconcileDelete(file.path)
        .catch((error) => console.error("Integrated Archive delete:", error));
    }));

    this.register(installDeletionInterceptor<TAbstractFile, TFile>(this.app.fileManager, {
      archive: (file) => this.archiveWhenReady(file),
      choose: (file) => this.chooseWhenReady(file),
      getAction: () => this.settings.deleteAction,
      isArchived: (file) => this.isArchived(file),
      isFile: (file): file is TFile => this.isVaultFile(file),
    }));
  }

  private waitForLayoutReady(): Promise<void> {
    return this.layoutReadyPromise;
  }

  private async archiveWhenReady(file: TFile): Promise<boolean> {
    await this.waitForLayoutReady();
    return this.archive(file);
  }

  private async chooseWhenReady(file: TFile): Promise<DeleteChoice> {
    await this.waitForLayoutReady();
    return new ArchiveDeleteModal(this.app, file).choose();
  }

  async onExternalSettingsChange(): Promise<void> {
    await this.loadSettings();
    this.settingTab.update();
  }

  async archive(file: TFile): Promise<boolean> {
    if (isExternalFile(file)) {
      new Notice(`Cannot archive ${file.name}: files outside the vault are not supported.`);
      return false;
    }
    try {
      if (this.settings.archiveAttachments && file.extension === "md") {
        const count = this.archiveManager.archiveConfirmationCount(file, BULK_CONFIRM_THRESHOLD);
        if (count !== null) {
          await this.waitForLayoutReady();
          const confirmed = await new ConfirmBulkModal(
            this.app,
            `Archive ${count} files?`,
            `This will archive ${count} files together. Continue?`,
          ).choose();
          if (!confirmed) return false;
        }
      }
      const result = await this.archiveManager.archiveWithAttachments(file);
      this.reportArchiveGroupResult(result);
      return true;
    } catch (error) {
      console.error("Integrated Archive:", error);
      new Notice(`Could not archive ${file.name}: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  private staleScanFiles(): TFile[] {
    const scope = parsePathList(this.settings.staleFolders);
    if (!scope.length) return this.app.vault.getFiles().filter((file) => this.isVaultFile(file));

    const files = new Set<TFile>();
    for (const path of scope) {
      const entry = this.app.vault.getAbstractFileByPath(path);
      if (entry instanceof TFolder) {
        for (const file of this.collectArchivableFiles(entry)) files.add(file);
      } else if (entry && this.isVaultFile(entry)) {
        files.add(entry);
      }
    }
    return [...files];
  }

  private async archiveStaleFiles(): Promise<void> {
    await this.waitForLayoutReady();
    // The toggle can be switched off while a scheduled run is pending: that
    // only disarms future scans, and nothing archives without a confirmation.
    if (!this.settings.staleArchiving) return;
    const active = this.app.workspace.getActiveFile();
    // Never sweep the note the user is looking at, even when it is stale.
    const skip = active && this.isVaultFile(active) ? [active.path] : [];
    const candidates = this.archiveManager.collectStaleFiles(this.staleScanFiles(), skip);
    if (!candidates.length) {
      new Notice("No stale files to archive.");
      return;
    }
    const noun = candidates.length === 1 ? "file" : "files";
    const preview = candidates.slice(0, STALE_PREVIEW_COUNT).map((file) => file.path).join("\n");
    const remainder = candidates.length > STALE_PREVIEW_COUNT ? `\n…and ${candidates.length - STALE_PREVIEW_COUNT} more.` : "";
    const confirmed = await new ConfirmBulkModal(
      this.app,
      `Archive ${candidates.length} stale ${noun}?`,
      `These files have not been modified in over ${this.settings.staleDays} days:\n${preview}${remainder}\n\nContinue?`,
    ).choose();
    if (!confirmed) return;
    const staleCandidates = new Set(candidates);
    const stillEligible = (file: TFile): boolean =>
      this.settings.staleArchiving
      && file !== this.app.workspace.getActiveFile()
      && this.app.vault.getAbstractFileByPath(file.path) === file
      && (!staleCandidates.has(file) || this.archiveManager.collectStaleFiles([file]).length > 0);
    await this.archiveMany(candidates, stillEligible);
  }

  async restoreTo(file: TFile): Promise<boolean> {
    if (isExternalFile(file)) {
      new Notice(`Cannot restore ${file.name}: files outside the vault are not supported.`);
      return false;
    }
    await this.waitForLayoutReady();
    const folder = await new FolderPickerModal(this.app, this.pickableRestoreFolders()).pick();
    if (!folder) return false;
    try {
      const result = await this.archiveManager.restore(file, { destinationFolder: folder });
      this.reportRestoreResult(result);
      return true;
    } catch (error) {
      console.error("Integrated Archive restore:", error);
      new Notice(`Could not restore ${file.name}: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  private pickableRestoreFolders(): string[] {
    const folders = new Set<string>();
    const isArchived = this.archiveManager.createArchiveLookup();
    for (const entry of this.app.vault.getAllFolders()) {
      if (!entry.path) continue;
      if (this.archiveManager.isExcludedPath(entry.path)) continue;
      if (isArchived(entry.path)) continue;
      folders.add(entry.path);
    }
    return [...folders].sort();
  }

  async restore(file: TFile): Promise<boolean> {
    if (isExternalFile(file)) {
      new Notice(`Cannot restore ${file.name}: files outside the vault are not supported.`);
      return false;
    }
    try {
      const groupId = this.archiveManager.getRecordGroup(file.path);
      if (groupId) {
        const count = this.archiveManager.listGroupArchivedPaths(groupId).length;
        if (needsBulkConfirm(Math.max(count, 1))) {
          await this.waitForLayoutReady();
          const noun = count === 1 ? "file" : "files";
          const confirmed = await new ConfirmBulkModal(
            this.app,
            `Restore ${count} ${noun}?`,
            `This will restore ${count} ${noun} to their original locations. Continue?`,
          ).choose();
          if (!confirmed) return false;
        }
      }
      const result = await this.archiveManager.restoreWithGroup(file);
      this.reportRestoreGroupResult(result);
      return true;
    } catch (error) {
      console.error("Integrated Archive restore:", error);
      new Notice(`Could not restore ${file.name}: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  private async archiveMany(files: TFile[], stillEligible?: (file: TFile) => boolean): Promise<void> {
    const eligible = files.filter((file) => this.isVaultFile(file) && (stillEligible?.(file) ?? true));
    if (!eligible.length) return;
    const expanded = this.expandWithAttachments(eligible);
    if (needsBulkConfirm(expanded.items.length)) {
      await this.waitForLayoutReady();
      const noun = expanded.items.length === 1 ? "file" : "files";
      const confirmed = await new ConfirmBulkModal(
        this.app,
        `Archive ${expanded.items.length} ${noun}?`,
        `This will archive ${expanded.items.length} ${noun}. Continue?`,
      ).choose();
      if (!confirmed) return;
    }
    const result = await runBatch(expanded.items, async (file) => {
      if (stillEligible && !stillEligible(file)) return;
      return this.archiveManager.archive(file, { groupId: expanded.groups.get(file.path) });
    });
    for (const failure of result.failed) console.error(`Integrated Archive ${failure.item.path}:`, failure.error);
    const archived = result.succeeded.flatMap(({ result: item }) => item ? [item] : []);
    const warnings = archived.filter((item) => item.metadataError || item.historyError).length;
    let message = this.batchNotice("Archived", archived.length, result.failed.length, warnings);
    if (expanded.sharedSkipped > 0) {
      message += ` ${expanded.sharedSkipped} ${expanded.sharedSkipped === 1 ? "attachment" : "attachments"} left in place (shared or link index not ready).`;
    }
    new Notice(message);
  }

  private expandWithAttachments(files: TFile[]) {
    const items = [...files];
    const groups = new Map<string, string>();
    const multiplyClaimed = new Set<string>();
    const seen = new Set(files.map((file) => file.path));
    const sharedSkipped = new Set<string>();
    const plans = this.archiveManager.collectAttachmentPlans(files);
    for (const [index, plan] of plans.entries()) {
      const file = files[index]!;
      for (const path of plan.sharedSkipped) sharedSkipped.add(path);
      if (!plan.attachments.length) continue;
      const groupId = this.archiveManager.makeGroupId(file.path);
      groups.set(file.path, groupId);
      for (const attachment of plan.attachments) {
        if (multiplyClaimed.has(attachment.path)) continue;
        const existing = groups.get(attachment.path);
        if (existing && existing !== groupId) {
          // Claimed by two different notes in this batch: leave it ungrouped
          // so no single note implies ownership of a shared file.
          groups.delete(attachment.path);
          multiplyClaimed.add(attachment.path);
          continue;
        }
        if (!existing) groups.set(attachment.path, groupId);
        if (seen.has(attachment.path)) continue;
        seen.add(attachment.path);
        groups.set(attachment.path, groupId);
        items.push(attachment);
      }
    }
    return { groups, items, sharedSkipped: sharedSkipped.size };
  }

  private async restoreMany(files: TFile[]): Promise<void> {
    const eligible = files.filter((file) => this.isVaultFile(file));
    if (!eligible.length) return;
    const items = this.expandWithGroupMembers(eligible);
    if (needsBulkConfirm(items.length)) {
      await this.waitForLayoutReady();
      const noun = items.length === 1 ? "file" : "files";
      const confirmed = await new ConfirmBulkModal(
        this.app,
        `Restore ${items.length} ${noun}?`,
        `This will restore ${items.length} ${noun} to their original locations. Continue?`,
      ).choose();
      if (!confirmed) return;
    }
    const result = await runBatch(items, (file) => this.archiveManager.restore(file));
    for (const failure of result.failed) console.error(`Integrated Archive restore ${failure.item.path}:`, failure.error);
    const warnings = result.succeeded.filter(({ result: item }) =>
      item.historyError || item.metadataError || item.inferredOriginalPath).length;
    new Notice(this.batchNotice("Restored", result.succeeded.length, result.failed.length, warnings));
  }

  /**
   * Expand selected archived files with fellow group members so a note
   * restore also brings back attachments archived with it.
   */
  private expandWithGroupMembers(files: TFile[]): TFile[] {
    const items = [...files];
    const seen = new Set(files.map((file) => file.path));
    for (const file of files) {
      const groupId = this.archiveManager.getRecordGroup(file.path);
      if (!groupId) continue;
      for (const archivedPath of this.archiveManager.listGroupArchivedPaths(groupId)) {
        if (seen.has(archivedPath)) continue;
        const entry = this.app.vault.getAbstractFileByPath(archivedPath);
        if (!entry || !this.isVaultFile(entry)) continue;
        seen.add(archivedPath);
        items.push(entry);
      }
    }
    return items;
  }

  private async undoLastArchive(): Promise<void> {
    try {
      const result = await this.archiveManager.undoLastArchiveGroup();
      this.reportRestoreGroupResult(result);
    } catch (error) {
      console.error("Integrated Archive undo:", error);
      new Notice(`Could not undo archive: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private isArchived(file: TFile): boolean {
    return this.archiveManager.isArchived(file);
  }

  private isVaultFile(file: TAbstractFile): file is TFile {
    // External files (Obsidian 1.14.4+) live outside the vault, so none of
    // the vault-relative archive, restore, or trash handling applies to them.
    return file instanceof TFile && !isExternalFile(file);
  }

  private collectOutgoingLinks(sourcePath: string): string[] {
    const seen = new Set<string>();
    const resolved = this.app.metadataCache.resolvedLinks?.[sourcePath];
    if (resolved) {
      for (const destination of Object.keys(resolved)) seen.add(destination);
    }
    // resolvedLinks can lag behind edits, so also parse the cached links
    // directly as a fallback.
    const entry = this.app.vault.getAbstractFileByPath(sourcePath);
    if (entry instanceof TFile) {
      const cache = this.app.metadataCache.getFileCache(entry);
      const refs = [...(cache?.links ?? []), ...(cache?.embeds ?? [])];
      for (const ref of refs) {
        const destination = this.app.metadataCache.getFirstLinkpathDest(getLinkpath(ref.link), sourcePath);
        if (destination) seen.add(destination.path);
      }
    }
    seen.delete(sourcePath);
    return [...seen];
  }

  private collectSingleIncomingLink(path: string) {
    const sources = new Set<string>();
    const metadata = this.app.metadataCache;
    const resolved = metadata.resolvedLinks ?? {};
    for (const source of Object.keys(resolved)) {
      const destinations = resolved[source];
      if (destinations && Object.prototype.hasOwnProperty.call(destinations, path)) sources.add(source);
    }
    for (const file of this.app.vault.getMarkdownFiles()) {
      if (sources.has(file.path)) continue;
      const cache = metadata.getFileCache(file);
      if (!cache) throw new Error("Link cache is not ready.");
      const matches = (ref: { link: string }) => metadata.getFirstLinkpathDest(getLinkpath(ref.link), file.path)?.path === path;
      if (cache.links?.some(matches) || cache.embeds?.some(matches)) sources.add(file.path);
    }
    return sources;
  }

  private collectIncomingLinks(paths: Set<string>) {
    if (paths.size === 1) {
      const [path] = paths;
      return new Map([[path!, this.collectSingleIncomingLink(path!)]]);
    }
    const incoming = new Map<string, Set<string>>();
    for (const path of paths) incoming.set(path, new Set());
    const metadata = this.app.metadataCache;
    const resolved = metadata.resolvedLinks ?? {};
    for (const source of Object.keys(resolved)) {
      const destinations = resolved[source];
      if (!destinations) continue;
      for (const path of Object.keys(destinations)) incoming.get(path)?.add(source);
    }

    const allKnown = (source: string) => {
      for (const sources of incoming.values()) {
        if (!sources.has(source)) return false;
      }
      return true;
    };
    // Per-file caches can be newer than the resolved index.
    for (const file of this.app.vault.getMarkdownFiles()) {
      if (!incoming.size) break;
      if (allKnown(file.path)) continue;
      try {
        const cache = metadata.getFileCache(file);
        if (!cache) throw new Error("Link cache is not ready.");
        for (const ref of [...(cache.links ?? []), ...(cache.embeds ?? [])]) {
          const destination = metadata.getFirstLinkpathDest(getLinkpath(ref.link), file.path);
          if (!destination) continue;
          const sources = incoming.get(destination.path);
          if (!sources) continue;
          sources.add(file.path);
          if (allKnown(file.path)) break;
        }
      } catch {
        // A single-target scan would already have stopped at its first match.
        for (const [path, sources] of incoming) {
          if (!sources.has(file.path)) incoming.delete(path);
        }
      }
    }
    return incoming;
  }

  private activeFolder(): TFolder | null {
    // Derived from the active file only: Obsidian exposes no "focused folder"
    // API for the command palette, so folder focus without an open file is
    // covered by the file menu instead.
    const file = this.app.workspace.getActiveFile();
    if (file && !this.isVaultFile(file)) return null;
    const folder = file?.parent ?? null;
    if (!folder || this.archiveManager.isArchivedPath(folder.path)) return null;
    // Guard the vault root: archiving "current folder" at the root would
    // archive the entire vault. The command stays hidden there instead.
    if (folder.path === "" || folder.path === "/" || folder.isRoot?.()) return null;
    return folder;
  }

  private hasArchivableFiles(folder: TFolder): boolean {
    const isArchived = this.archiveManager.createArchiveLookup();
    const stack: TFolder[] = [folder];
    while (stack.length) {
      const current = stack.pop()!;
      for (const child of current.children) {
        if (child instanceof TFolder) {
          if (!isArchived(child.path)) stack.push(child);
        } else if (this.isVaultFile(child) && !isArchived(child.path)
          && !this.archiveManager.isExcludedPath(child.path)) {
          return true;
        }
      }
    }
    return false;
  }

  private collectArchivableFiles(folder: TFolder): TFile[] {
    const files: TFile[] = [];
    const isArchived = this.archiveManager.createArchiveLookup();
    const walk = (current: TFolder): void => {
      for (const child of current.children) {
        if (child instanceof TFolder) {
          // Mirror hasArchivableFiles: never descend into archived subtrees.
          if (!isArchived(child.path)) walk(child);
        } else if (this.isVaultFile(child)) {
          if (!isArchived(child.path) && !this.archiveManager.isExcludedPath(child.path)) files.push(child);
        }
      }
    };
    walk(folder);
    return files;
  }

  private async loadSettings(): Promise<void> {
    this.settings = sanitizeData(await this.loadData());
  }

  private failedParts(metadataError: unknown, historyError: unknown): string {
    return [metadataError && "metadata", historyError && "archive history"].filter(Boolean).join(" and ");
  }

  private reportArchiveGroupResult(result: ArchiveGroupResult): void {
    for (const failure of result.failures) {
      console.error(`Integrated Archive attachment ${failure.originalPath}:`, failure.error);
    }
    const attachmentWarnings = result.attachments.filter((attachment) => attachment.historyError).length;
    if (result.primary.metadataError) console.error("Integrated Archive metadata:", result.primary.metadataError);
    if (result.primary.historyError) console.error("Integrated Archive history:", result.primary.historyError);
    const failed = this.failedParts(result.primary.metadataError, result.primary.historyError);
    const extras: string[] = [];
    if (result.attachments.length) {
      extras.push(`+ ${result.attachments.length} ${result.attachments.length === 1 ? "attachment" : "attachments"}`);
    }
    if (result.sharedSkipped.length) {
      extras.push(`${result.sharedSkipped.length} ${result.sharedSkipped.length === 1 ? "attachment" : "attachments"} left in place (shared or link index not ready)`);
    }
    if (result.failures.length) {
      extras.push(`${result.failures.length} ${result.failures.length === 1 ? "attachment" : "attachments"} failed`);
    }
    if (attachmentWarnings) {
      extras.push(`${attachmentWarnings} completed with warnings`);
    }
    const suffix = extras.length ? ` (${extras.join("; ")})` : "";
    if (failed) {
      new Notice(`Archived to ${result.primary.destination}${suffix}, but ${failed} could not be updated.`);
    } else {
      new Notice(`Archived to ${result.primary.destination}${suffix}`);
    }
  }

  private batchNotice(verb: string, succeeded: number, failed: number, warnings: number): string {
    const details = [failed && `${failed} failed`, warnings && `${warnings} completed with warnings`].filter(Boolean);
    const noun = succeeded === 1 ? "file" : "files";
    const suffix = details.length ? `; ${details.join("; ")}` : "";
    return `${verb} ${succeeded} ${noun}${suffix}.`;
  }

  private reportRestoreGroupResult(result: RestoreGroupResult): void {
    for (const failure of result.failures) {
      console.error(`Integrated Archive attachment restore ${failure.originalPath}:`, failure.error);
    }
    if (!result.attachments.length && !result.failures.length) {
      this.reportRestoreResult(result.primary);
      return;
    }
    const failed = this.failedParts(result.primary.metadataError, result.primary.historyError);
    if (result.primary.metadataError) console.error("Integrated Archive metadata restore:", result.primary.metadataError);
    if (result.primary.historyError) console.error("Integrated Archive history:", result.primary.historyError);
    const extras: string[] = [];
    if (result.attachments.length) {
      extras.push(`${result.attachments.length} ${result.attachments.length === 1 ? "attachment" : "attachments"}`);
    }
    if (result.failures.length) {
      extras.push(`${result.failures.length} failed`);
    }
    const destinations = [result.primary.destination, ...result.attachments.map((item) => item.destination)].join(", ");
    const suffix = failed ? `, but ${failed} could not be updated.` : ".";
    new Notice(`Restored ${extras.join(", ")} to ${destinations}${suffix}`);
  }

  private reportRestoreResult(result: Awaited<ReturnType<ArchiveManager<TFile>["restore"]>>): void {
    if (result.metadataError) console.error("Integrated Archive metadata restore:", result.metadataError);
    if (result.historyError) console.error("Integrated Archive history:", result.historyError);
    const failed = this.failedParts(result.metadataError, result.historyError);
    if (failed) {
      new Notice(`Restored to ${result.destination}, but ${failed} could not be updated.`);
    } else if (result.inferredOriginalPath) {
      new Notice(`Restored to ${result.destination}. The original location was inferred because no history was available.`);
    } else {
      new Notice(`Restored to ${result.destination}`);
    }
  }
}

class ArchiveSettingTab extends PluginSettingTab {
  constructor(app: App, private readonly plugin: IntegratedArchivePlugin) {
    super(app, plugin);
  }

  async setControlValue(key: string, value: unknown): Promise<void> {
    await super.setControlValue(key, value);
    this.refreshDomState();
  }

  getSettingDefinitions(): SettingDefinitionItem<keyof ArchiveSettings>[] {
    const s = this.plugin.settings;
    return [
      {
        type: "group",
        heading: "Archiving",
        items: [
          {
            name: "Archive folder",
            desc: "Path relative to the vault root.",
            control: { type: "text", key: "archiveFolder", placeholder: "Archive", validate: (value) => validateArchiveFolder(value) ?? validateExcludedOverlap(value, s.excludedPaths) },
          },
          {
            name: "Folder destinations",
            desc: "One Source => Destination rule per line, for example Projects => Archive/Projects. The longest matching source wins; files without a rule use the archive folder above.",
            control: { type: "textarea", key: "folderDestinations", placeholder: "Projects => Archive/Projects", rows: 4, validate: (value) => validateFolderDestinations(value, s) },
          },
          { name: "Preserve folder structure", desc: "Keep each file’s original folders inside the archive.", control: { type: "toggle", key: "preserveFolders" } },
          { name: "Clean up empty folders", desc: "Delete folders that become empty after archiving. Never deletes the vault root, the archive folder, or protected paths.", control: { type: "toggle", key: "cleanEmptyFolders" } },
          { name: "Archive linked attachments", desc: "When archiving a Markdown note, also archive images, PDFs, and other files it links to. Linked notes are never included.", control: { type: "toggle", key: "archiveAttachments" } },
          {
            name: "Include shared attachments",
            desc: "Also archive attachments linked from other notes. When off, attachments used elsewhere stay in place.",
            visible: () => s.archiveAttachments,
            control: { type: "toggle", key: "includeSharedAttachments" },
          },
          {
            name: "When deleting",
            desc: "Choose what happens to files outside the archive. Folders and archived files always use Obsidian’s normal delete flow.",
            control: { type: "dropdown", key: "deleteAction", options: { ask: "Ask every time", archive: "Archive automatically", delete: "Delete normally" } },
          },
          { name: "Show archive in file menus", desc: "Show archive and restore actions in file menus and the mobile editor menu.", control: { type: "toggle", key: "showArchiveMenu" } },
          { name: "Show ribbon icon", desc: "Archive the current file from the ribbon. Takes effect after the plugin reloads.", control: { type: "toggle", key: "showRibbonIcon" } },
          {
            name: "Protected paths",
            desc: "One vault-relative path per line. Files and folders here are never archived, and restores into these paths are blocked.",
            control: { type: "textarea", key: "excludedPaths", placeholder: "Private\nTemplates", rows: 4, validate: (value) => validateExcludedPaths(value) ?? validateExcludedOverlap(s.archiveFolder, value) },
          },
        ],
      },
      {
        type: "group",
        heading: "Stale archiving",
        items: [
          {
            name: "Archive stale files",
            desc: "Look for untouched files at startup and once a day. This only suggests candidates and always asks before archiving anything. Off by default and never turned on automatically. The schedule starts when the plugin loads.",
            control: { type: "toggle", key: "staleArchiving" },
          },
          {
            name: "Stale after (days)",
            desc: "Files not modified in this many days count as stale.",
            visible: () => s.staleArchiving,
            control: { type: "number", key: "staleDays", min: 1, step: 1, validate: (value) => validateStaleDays(String(value)) },
          },
          {
            name: "Only these folders",
            desc: "One vault-relative path per line. Empty scans the whole vault. The open file is always skipped, and protected paths are never archived.",
            visible: () => s.staleArchiving,
            control: { type: "textarea", key: "staleFolders", placeholder: "Projects", rows: 4, validate: validateExcludedPaths },
          },
        ],
      },
      {
        type: "group",
        heading: "Metadata",
        items: [
          { name: "Add archive tag", desc: "Add a tag to archived Markdown notes.", control: { type: "toggle", key: "addTag" } },
          {
            name: "Archive tag",
            desc: "Tag without the # prefix.",
            visible: () => s.addTag,
            control: { type: "text", key: "tag", validate: validateTag },
          },
          { name: "Add archived date", desc: "Record the day the note was archived.", control: { type: "toggle", key: "addArchivedDate" } },
          {
            name: "Archived date property",
            desc: "Frontmatter property name.",
            visible: () => s.addArchivedDate,
            control: { type: "text", key: "archivedProperty", validate: (value) => validateDateProperty(s, "archivedProperty", value) },
          },
          { name: "Add created date", desc: "Record the file system creation day.", control: { type: "toggle", key: "addCreatedDate" } },
          {
            name: "Created date property",
            desc: "Frontmatter property name.",
            visible: () => s.addCreatedDate,
            control: { type: "text", key: "createdProperty", validate: (value) => validateDateProperty(s, "createdProperty", value) },
          },
          { name: "Add last edited date", desc: "Record the modification day from before archiving.", control: { type: "toggle", key: "addModifiedDate" } },
          {
            name: "Last edited property",
            desc: "Frontmatter property name.",
            visible: () => s.addModifiedDate,
            control: { type: "text", key: "modifiedProperty", validate: (value) => validateDateProperty(s, "modifiedProperty", value) },
          },
          {
            name: "Existing created and edited dates",
            desc: "Choose whether archiving replaces values already stored in those properties.",
            visible: () => s.addCreatedDate || s.addModifiedDate,
            control: { type: "dropdown", key: "existingDateAction", options: { preserve: "Keep existing", overwrite: "Replace existing" } },
          },
          {
            name: "Date format",
            desc: "Moment format, for example YYYY-MM-DD or DD/MM/YYYY.",
            visible: () => s.addArchivedDate || s.addCreatedDate || s.addModifiedDate,
            control: { type: "text", key: "dateFormat", validate: validateDateFormat },
          },
        ],
      },
      {
        type: "group",
        heading: "Restore",
        items: [
          {
            name: "Store original path in notes",
            desc: "Write the original location into archived Markdown notes so they can return home even if archive history is lost or synced to another device. Other file types rely on archive history (newest 200 records).",
            control: { type: "toggle", key: "storeOriginalPath" },
          },
          {
            name: "Original path property",
            desc: "Frontmatter property name.",
            visible: () => s.storeOriginalPath,
            control: { type: "text", key: "originalPathProperty", validate: (value) => validatePropertySlot(s, "originalPathProperty", value) },
          },
        ],
      },
    ];
  }
}
