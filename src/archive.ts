import { addCollisionSuffix, isPathInFolder, parentFolder } from "./path";
import {
  MAX_ARCHIVE_HISTORY,
  normalizeTag,
  parseExcludedPaths,
  parseFolderDestinations,
  parsePathList,
  type ArchiveMetadataSnapshot,
  type ArchivePropertySnapshot,
  type ArchiveRecord,
  type ArchiveSettings,
} from "./settings";

export interface ArchiveFile {
  extension: string;
  name: string;
  path: string;
  stat: {
    ctime: number;
    mtime: number;
  };
}

export type VaultEntryKind = "file" | "folder";

export interface ArchiveHost<File extends ArchiveFile> {
  createFolder(path: string): Promise<void>;
  deleteFolder(path: string): Promise<void>;
  formatDate(timestamp: number, pattern: string): string;
  getArchiveHistory(): ArchiveRecord[];
  getEntryKind(path: string): VaultEntryKind | null;
  getFile(path: string): File | null;
  isFolderEmpty(path: string): boolean;
  getFrontmatter(file: File): Promise<Record<string, unknown> | undefined>;
  listIncomingLinks(paths: Set<string>): Map<string, Set<string>>;
  listOutgoingLinks(sourcePath: string): string[];
  normalizePath(path: string): string;
  now(): number;
  processFrontMatter(file: File, update: (frontmatter: Record<string, unknown>) => void): Promise<void>;
  renameFile(file: File, destination: string): Promise<void>;
  saveArchiveHistory(records: ArchiveRecord[]): Promise<void>;
}

export interface ArchiveResult {
  cleanedFolders: string[];
  destination: string;
  historyError?: unknown;
  metadataError?: unknown;
  originalPath: string;
}

export interface ArchivedAttachment {
  destination: string;
  historyError?: unknown;
  originalPath: string;
}

export interface AttachmentFailure {
  error: unknown;
  originalPath: string;
}

export interface AttachmentPlan<T extends ArchiveFile> {
  attachments: T[];
  sharedSkipped: string[];
}

export interface ArchiveGroupResult {
  attachments: ArchivedAttachment[];
  failures: AttachmentFailure[];
  groupId?: string;
  primary: ArchiveResult;
  sharedSkipped: string[];
}

export interface RestoreGroupResult {
  attachments: RestoreResult[];
  failures: AttachmentFailure[];
  groupId?: string;
  primary: RestoreResult;
}

export interface ArchiveOptions {
  groupId?: string;
}

export interface RestoreOptions {
  destinationFolder?: string;
}

export interface RestoreResult {
  destination: string;
  historyError?: unknown;
  inferredOriginalPath: boolean;
  metadataError?: unknown;
}

export class ArchiveManager<File extends ArchiveFile> {
  private operationQueue: Promise<void> = Promise.resolve();
  private groupCounter = 0;
  private excludedCache: { raw: string; parsed: string[] } | null = null;

  constructor(
    private readonly host: ArchiveHost<File>,
    private readonly getSettings: () => ArchiveSettings,
  ) {}

  isArchived(file: File): boolean {
    return this.isArchivedPath(file.path);
  }

  isArchivedPath(path: string): boolean {
    return this.archiveRoots().some((root) => isPathInFolder(path, root))
      || this.getHistory().some((record) => record.archivedPath === path);
  }

  // Use only within one synchronous scan. Settings and history can change between scans.
  createArchiveLookup() {
    let roots: string[] | undefined;
    let archivedPaths: Set<string> | undefined;
    let history: ArchiveRecord[] | undefined;
    return (path: string) => {
      roots ??= this.archiveRoots();
      if (roots.some((root) => isPathInFolder(path, root))) return true;
      // Folder eligibility often stops after the first file.
      if (!history) {
        history = this.host.getArchiveHistory();
        return history.some((record) => record.archivedPath === path);
      }
      archivedPaths ??= new Set(history.map((record) => record.archivedPath));
      return archivedPaths.has(path);
    };
  }

  isExcludedPath(path: string): boolean {
    const raw = this.getSettings().excludedPaths;
    let parsed = this.excludedCache?.raw === raw ? this.excludedCache.parsed : null;
    if (!parsed) {
      parsed = parseExcludedPaths(raw);
      this.excludedCache = { parsed, raw };
    }
    return parsed.some((excluded) => isPathInFolder(path, excluded));
  }

  archive(file: File, options?: ArchiveOptions): Promise<ArchiveResult> {
    return this.enqueue(() => this.archiveNow(file, options?.groupId));
  }

  archiveWithAttachments(file: File): Promise<ArchiveGroupResult> {
    return this.enqueue(() => this.archiveGroupNow(file));
  }

  restore(file: File, options?: RestoreOptions): Promise<RestoreResult> {
    return this.enqueue(() => this.restoreNow(file, options?.destinationFolder));
  }

  restoreWithGroup(file: File): Promise<RestoreGroupResult> {
    return this.enqueue(() => this.restoreGroupNow(file));
  }

  reconcileRename(oldPath: string, newPath: string): Promise<void> {
    return this.enqueue(() => this.reconcileRenameNow(oldPath, newPath));
  }

  reconcileDelete(path: string): Promise<void> {
    return this.enqueue(async () => {
      const history = this.getHistory();
      const kept = history.filter((record) => !isPathInFolder(record.archivedPath, path));
      if (kept.length !== history.length) await this.host.saveArchiveHistory(kept);
    });
  }

  undoLastArchive(): Promise<RestoreResult> {
    return this.enqueue(async () => {
      const history = this.getHistory();
      for (let index = history.length - 1; index >= 0; index--) {
        const record = history[index];
        if (!record) continue;
        const file = this.host.getFile(record.archivedPath);
        if (!file) continue;
        // Never split a group: a grouped record restores with its group and
        // only the primary result is returned to keep this signature.
        if (record.groupId) {
          const members = history.filter((item) => item.groupId === record.groupId);
          for (const member of members) {
            const memberFile = this.host.getFile(member.archivedPath);
            if (memberFile) return (await this.restoreGroupFromRecord(memberFile, record.groupId)).primary;
          }
          continue;
        }
        if (file) return this.restoreNow(file);
      }
      throw new Error("There is no archived file to restore.");
    });
  }

  undoLastArchiveGroup(): Promise<RestoreGroupResult> {
    return this.enqueue(async () => {
      const history = this.getHistory();
      for (let index = history.length - 1; index >= 0; index--) {
        const record = history[index];
        if (!record) continue;
        const file = this.host.getFile(record.archivedPath);
        if (!file) continue;
        if (!record.groupId) {
          return { attachments: [], failures: [], groupId: undefined, primary: await this.restoreNow(file) };
        }
        // Restore the group starting from its oldest available member so the
        // note (archived first) is the primary result.
        const members = history.filter((item) => item.groupId === record.groupId);
        for (const member of members) {
          const memberFile = this.host.getFile(member.archivedPath);
          if (memberFile) return this.restoreGroupFromRecord(memberFile, record.groupId);
        }
      }
      throw new Error("There is no archived file to restore.");
    });
  }

  makeGroupId(sourcePath: string): string {
    this.groupCounter += 1;
    return `${this.host.now()}:${sourcePath}:${this.groupCounter}:${Math.random().toString(36).slice(2, 8)}`;
  }

  getRecordGroup(archivedPath: string): string | undefined {
    return this.getHistory().find((record) => record.archivedPath === archivedPath)?.groupId;
  }

  listGroupArchivedPaths(groupId: string): string[] {
    if (!groupId) return [];
    return this.getHistory()
      .filter((record) => record.groupId === groupId)
      .map((record) => record.archivedPath);
  }

  collectAttachments(file: File): AttachmentPlan<File> {
    return this.resolveAttachments(file, this.attachmentCandidates(file));
  }

  archiveConfirmationCount(file: File, threshold: number) {
    const plan = this.attachmentCandidates(file);
    if (1 + plan.attachments.length <= threshold) return null;
    const count = 1 + this.resolveAttachments(file, plan).attachments.length;
    return count > threshold ? count : null;
  }

  private resolveAttachments(file: File, plan: AttachmentPlan<File>) {
    if (plan.attachments.length && !this.getSettings().includeSharedAttachments) {
      this.filterSharedAttachments([file], [plan]);
    }
    return plan;
  }

  collectAttachmentPlans(files: File[]) {
    const plans = files.map((file) => this.attachmentCandidates(file));
    if (!this.getSettings().includeSharedAttachments) this.filterSharedAttachments(files, plans);
    return plans;
  }

  private filterSharedAttachments(files: File[], plans: AttachmentPlan<File>[]) {
    const paths = new Set<string>();
    for (const plan of plans) {
      for (const attachment of plan.attachments) paths.add(attachment.path);
    }
    if (!paths.size) return;
    let incoming: Map<string, Set<string>>;
    try {
      incoming = this.host.listIncomingLinks(paths);
    } catch {
      incoming = new Map();
    }
    for (const [index, plan] of plans.entries()) {
      const source = files[index]!.path;
      plan.attachments = plan.attachments.filter(({ path }) => {
        const referrers = incoming.get(path);
        // An incomplete index cannot establish exclusive ownership.
        if (referrers && !this.isSharedAttachment(referrers, source)) return true;
        plan.sharedSkipped.push(path);
        return false;
      });
    }
  }

  private attachmentCandidates(file: File): AttachmentPlan<File> {
    const plan: AttachmentPlan<File> = { attachments: [], sharedSkipped: [] };
    if (!this.getSettings().archiveAttachments || file.extension !== "md") return plan;
    let outgoing: string[];
    try {
      outgoing = this.host.listOutgoingLinks(file.path);
    } catch {
      return plan;
    }
    const seen = new Set<string>([file.path]);
    for (const destination of outgoing) {
      if (seen.has(destination)) continue;
      seen.add(destination);
      const candidate = this.host.getFile(destination);
      if (!candidate || candidate.path === file.path) continue;
      // Linked notes stay notes: only non-note files travel with the note.
      if (candidate.extension === "md" || candidate.extension === "canvas") continue;
      if (this.isArchivedPath(candidate.path)) continue;
      if (this.isExcludedPath(candidate.path)) continue;
      plan.attachments.push(candidate);
    }
    return plan;
  }

  private isSharedAttachment(referrers: Set<string>, sourcePath: string): boolean {
    for (const referrer of referrers) {
      if (referrer === sourcePath) continue;
      if (this.isArchivedPath(referrer)) continue;
      if (this.host.getFile(referrer)) return true;
    }
    return false;
  }

  canUndo(): boolean {
    return this.getHistory().some((record) => !!this.host.getFile(record.archivedPath));
  }

  private async archiveNow(file: File, groupId?: string): Promise<ArchiveResult> {
    const archiveFolder = this.resolveArchiveFolder(file.path);
    if (!archiveFolder || archiveFolder === ".") throw new Error("Choose an archive folder in settings.");
    // Check every configured destination, not just this file's: a file inside
    // one archive folder must stay put even when its own source routes elsewhere.
    if (this.archiveRoots().some((root) => isPathInFolder(file.path, root))) {
      throw new Error(`${file.name} is already archived.`);
    }
    if (this.isExcludedPath(file.path)) throw new Error(`${file.name} is in a protected location.`);
    // No history-equality check here on purpose: a live file reusing a stale
    // archived path (e.g. after the archive folder changed) must stay
    // archivable. Files that truly are archived are caught above.

    const originalPath = file.path;
    const created = file.stat.ctime;
    const modified = file.stat.mtime;
    const archivedAt = this.host.now();
    const relativePath = this.getSettings().preserveFolders ? file.path : file.name;
    const wantedPath = this.host.normalizePath(`${archiveFolder}/${relativePath}`);
    if (this.isExcludedPath(wantedPath)) {
      throw new Error(`Cannot archive ${file.name}: the archive folder is inside a protected location.`);
    }
    await this.ensureFolder(wantedPath.slice(0, wantedPath.lastIndexOf("/")));
    const destination = this.uniquePath(wantedPath);
    if (this.isExcludedPath(destination)) {
      throw new Error(`Cannot archive ${file.name}: the archive folder is inside a protected location.`);
    }
    await this.host.renameFile(file, destination);

    let metadataError: unknown;
    let metadata: ArchiveMetadataSnapshot | undefined;
    try {
      metadata = await this.addMetadata(file, created, modified, archivedAt, originalPath);
    } catch (error) {
      metadataError = error;
    }

    let historyError: unknown;
    try {
      await this.addHistory({ archivedAt, archivedPath: destination, metadata, originalPath, ...(groupId ? { groupId } : {}) });
    } catch (error) {
      historyError = error;
    }

    const cleanedFolders = await this.cleanupEmptyParents(originalPath);

    return { cleanedFolders, destination, historyError, metadataError, originalPath };
  }

  private async archiveGroupNow(file: File): Promise<ArchiveGroupResult> {
    const plan = this.collectAttachments(file);
    if (!plan.attachments.length) {
      return {
        attachments: [],
        failures: [],
        groupId: undefined,
        primary: await this.archiveNow(file),
        sharedSkipped: plan.sharedSkipped,
      };
    }
    const groupId = this.makeGroupId(file.path);
    const primary = await this.archiveNow(file, groupId);
    const attachments: ArchivedAttachment[] = [];
    const failures: AttachmentFailure[] = [];
    for (const attachment of plan.attachments) {
      const current = this.host.getFile(attachment.path);
      if (!current) {
        failures.push({ error: new Error(`${attachment.path} is no longer available.`), originalPath: attachment.path });
        continue;
      }
      try {
        const result = await this.archiveNow(current, groupId);
        attachments.push({ destination: result.destination, historyError: result.historyError, originalPath: result.originalPath });
      } catch (error) {
        failures.push({ error, originalPath: current.path });
      }
    }
    return { attachments, failures, groupId, primary, sharedSkipped: plan.sharedSkipped };
  }

  private async restoreGroupNow(file: File): Promise<RestoreGroupResult> {
    const record = this.getHistory().find((item) => item.archivedPath === file.path);
    if (!record?.groupId) {
      return { attachments: [], failures: [], groupId: undefined, primary: await this.restoreNow(file) };
    }
    return this.restoreGroupFromRecord(file, record.groupId);
  }

  private async restoreGroupFromRecord(file: File, groupId: string): Promise<RestoreGroupResult> {
    // Try the requested file first, then every fellow member. The first file
    // that restores becomes the primary so one blocked file cannot strand
    // the rest of its group.
    const queued = [file.path, ...this.getHistory()
      .filter((record) => record.groupId === groupId)
      .map((record) => record.archivedPath)];
    const seen = new Set<string>();
    const succeeded: RestoreResult[] = [];
    const failures: AttachmentFailure[] = [];
    for (const archivedPath of queued) {
      if (seen.has(archivedPath)) continue;
      seen.add(archivedPath);
      const memberFile = this.host.getFile(archivedPath);
      if (!memberFile) continue;
      try {
        succeeded.push(await this.restoreNow(memberFile));
      } catch (error) {
        failures.push({ error, originalPath: archivedPath });
      }
    }
    const [primary, ...attachments] = succeeded;
    if (!primary) {
      const first = failures[0]?.error;
      if (first instanceof Error) throw first;
      throw new Error("There is no archived file to restore.");
    }
    return { attachments, failures, groupId, primary };
  }

  private async cleanupEmptyParents(originalPath: string): Promise<string[]> {
    const cleaned: string[] = [];
    if (!this.getSettings().cleanEmptyFolders) return cleaned;
    const roots = this.archiveRoots();
    let current = parentFolder(originalPath);
    while (current) {
      // Never delete a configured destination or anything that contains one
      // (such a folder cannot be empty anyway, but guard explicitly so
      // cleanup can never remove an archive location or its parent).
      if (roots.some((root) => current === root || isPathInFolder(current, root) || isPathInFolder(root, current))) {
        break;
      }
      // Never delete a protected location, even when it becomes empty.
      if (this.isExcludedPath(current)) break;
      try {
        if (!this.host.isFolderEmpty(current)) break;
        await this.host.deleteFolder(current);
      } catch {
        break;
      }
      cleaned.push(current);
      current = parentFolder(current);
    }
    return cleaned;
  }

  private async restoreNow(file: File, destinationFolder?: string): Promise<RestoreResult> {
    if (!this.isArchived(file)) throw new Error(`${file.name} is not archived.`);

    const history = this.getHistory();
    const recordIndex = this.findHistoryIndex(file.path, history);
    const record = recordIndex >= 0 ? history[recordIndex] : undefined;
    // A chosen destination overrides history and stored paths: the record is
    // still used for metadata reversal and then removed as usual.
    const { fromStoredPath, inferredProperty, originalPath } = destinationFolder === undefined
      ? await this.resolveRestorePath(file, record)
      : { originalPath: this.resolveRestoreToPath(file, destinationFolder) };

    if (this.isExcludedPath(originalPath)) {
      throw new Error(`Cannot restore ${file.name}: ${originalPath} is in a protected location.`);
    }
    const parent = parentFolder(originalPath);
    await this.ensureFolder(parent);
    const destination = this.uniquePath(originalPath);
    if (this.isExcludedPath(destination)) {
      throw new Error(`Cannot restore ${file.name}: ${destination} is in a protected location.`);
    }
    await this.host.renameFile(file, destination);

    const metadataError = await this.revertMetadata(file, record, inferredProperty);

    let historyError: unknown;
    if (recordIndex >= 0) {
      history.splice(recordIndex, 1);
      try {
        await this.host.saveArchiveHistory(history);
      } catch (error) {
        historyError = error;
      }
    }

    return { destination, historyError, inferredOriginalPath: !record && !fromStoredPath, metadataError };
  }

  private async resolveRestorePath(
    file: File,
    record: ArchiveRecord | undefined,
  ): Promise<{ fromStoredPath?: boolean; inferredProperty?: string; originalPath: string }> {
    // Saved history is trusted for metadata but not blindly for the path: it
    // may predate an archive-folder change or come from synced data. Reuse
    // the same strict check as stored frontmatter paths, except a path that
    // became protected must still surface (restoreNow throws) instead of
    // silently redirecting elsewhere.
    if (record?.originalPath) {
      if (this.isExcludedPath(record.originalPath)) return { originalPath: record.originalPath };
      if (this.isValidOriginalPath(record.originalPath)) return { originalPath: record.originalPath };
    }

    const property = this.getSettings().originalPathProperty.trim();
    const stored = property ? await this.readOriginalPathProperty(file, property) : undefined;
    if (stored && this.isValidOriginalPath(stored)) {
      return { fromStoredPath: true, inferredProperty: property, originalPath: stored };
    }

    return { originalPath: this.inferOriginalPath(file) };
  }

  private resolveRestoreToPath(file: File, destinationFolder: string): string {
    const folder = this.host.normalizePath(destinationFolder.trim());
    if (!folder || folder === ".") throw new Error("Choose a destination folder.");
    if (destinationFolder.trim().startsWith("/") || destinationFolder.includes("\\")) {
      throw new Error("Use a folder path relative to the vault root with forward slashes.");
    }
    if (folder.split("/").some((part) => !part || part === "." || part === "..")) {
      throw new Error("Use folder names without empty, . or .. path segments.");
    }
    if (this.isExcludedPath(folder)) {
      throw new Error(`Cannot restore ${file.name}: the destination is in a protected location.`);
    }
    if (this.archiveRoots().some((root) => folder === root || isPathInFolder(folder, root))) {
      throw new Error(`Cannot restore ${file.name}: the destination is inside an archive folder.`);
    }
    return `${folder}/${file.name}`;
  }

  private async revertMetadata(
    file: File,
    record: ArchiveRecord | undefined,
    inferredProperty: string | undefined,
  ): Promise<unknown> {
    let metadataError: unknown;
    if (record?.metadata) {
      try {
        await this.restoreMetadata(file, record.metadata);
      } catch (error) {
        metadataError = error;
      }
    }
    if (inferredProperty) {
      try {
        await this.host.processFrontMatter(file, (frontmatter) => {
          delete frontmatter[inferredProperty];
        });
      } catch (error) {
        metadataError ??= error;
      }
    }
    return metadataError;
  }

  private async readOriginalPathProperty(file: File, property: string): Promise<string | undefined> {
    const frontmatter = await this.host.getFrontmatter(file);
    const value = frontmatter?.[property];
    return typeof value === "string" ? value : undefined;
  }

  private isValidOriginalPath(path: string): boolean {
    const candidate = path.trim();
    if (!candidate || candidate.startsWith("/") || candidate.includes("\\")) return false;
    if (candidate.split("/").some((part) => !part || part === "." || part === "..")) return false;
    if (this.archiveRoots().some((root) => isPathInFolder(candidate, root))) return false;
    // Never restore into a protected location; fall back to inference instead.
    if (this.isExcludedPath(candidate)) return false;
    return true;
  }

  private async reconcileRenameNow(oldPath: string, newPath: string): Promise<void> {
    if (!oldPath || oldPath === newPath) return;
    const roots = this.archiveRoots();
    // Renaming an archive location itself (or one of its ancestors) moves
    // archived files with it. Keep tracking them at the new location instead
    // of dropping their history; only drop records when an archived item is
    // moved out of every still-configured archive location.
    const archiveMoved = roots.some((root) => oldPath === root || isPathInFolder(root, oldPath));
    const staysArchived = roots.some((root) => isPathInFolder(newPath, root));
    const history = this.getHistory();
    let changed = false;
    const kept: ArchiveRecord[] = [];
    for (const record of history) {
      if (record.archivedPath === oldPath || isPathInFolder(record.archivedPath, oldPath)) {
        changed = true;
        if (staysArchived || archiveMoved || roots.length === 0) {
          const suffix = record.archivedPath.slice(oldPath.length);
          kept.push({ ...record, archivedPath: `${newPath}${suffix}` });
        }
        continue;
      }
      kept.push(record);
    }
    if (changed) await this.host.saveArchiveHistory(kept);
  }

  private archiveFolder(): string {
    return this.host.normalizePath(this.getSettings().archiveFolder.trim());
  }

  /**
   * Every folder that can hold archived files: the global folder plus each
   * per-folder destination. Used anywhere the old code assumed a single
   * archive folder so custom destinations get the same protections.
   */
  private archiveRoots(): string[] {
    const roots = [this.archiveFolder()];
    for (const rule of parseFolderDestinations(this.getSettings().folderDestinations)) {
      roots.push(this.host.normalizePath(rule.destination));
    }
    return [...new Set(roots.filter((root) => !!root && root !== "."))];
  }

  /**
   * Destination folder for a source path. The longest matching source prefix
   * wins so nested rules shadow broader ones; without a rule the global
   * archive folder applies.
   */
  resolveArchiveFolder(sourcePath: string): string {
    const folder = this.archiveFolder();
    let best: string | null = null;
    let bestLength = -1;
    for (const rule of parseFolderDestinations(this.getSettings().folderDestinations)) {
      if (rule.source.length <= bestLength) continue;
      if (sourcePath === rule.source || sourcePath.startsWith(`${rule.source}/`)) {
        best = this.host.normalizePath(rule.destination);
        bestLength = rule.source.length;
      }
    }
    return best ?? folder;
  }

  /**
   * Files eligible for stale archiving, oldest first. Protection, archive
   * membership, and the whitelist are enforced here; the caller decides how
   * to confirm before archiving.
   */
  collectStaleFiles(files: File[], skipPaths: string[] = []): File[] {
    const scope = parsePathList(this.getSettings().staleFolders);
    const skipped = new Set(skipPaths);
    const cutoff = this.host.now() - Math.max(1, Math.floor(this.getSettings().staleDays)) * STALE_DAY_MS;
    const isArchived = this.createArchiveLookup();
    return files
      .filter((file) => {
        if (skipped.has(file.path)) return false;
        if (isArchived(file.path)) return false;
        if (this.isExcludedPath(file.path)) return false;
        if (scope.length > 0 && !scope.some((folder) => isPathInFolder(file.path, folder))) return false;
        return file.stat.mtime <= cutoff;
      })
      .sort((left, right) => left.stat.mtime - right.stat.mtime || (left.path < right.path ? -1 : 1));
  }

  private async ensureFolder(path: string): Promise<void> {
    if (!path) return;
    let current = "";
    // Sequential by design: each level depends on its parent existing.
    for (const part of path.split("/")) {
      current = current ? `${current}/${part}` : part;
      const existing = this.host.getEntryKind(current);
      if (existing === "file") throw new Error(`${current} is a file, not a folder.`);
      if (!existing) await this.host.createFolder(current); // NOSONAR typescript:S9382
    }
  }

  private uniquePath(path: string): string {
    let number = 0;
    while (this.host.getEntryKind(addCollisionSuffix(path, number))) number++;
    return addCollisionSuffix(path, number);
  }

  private async addMetadata(
    file: File,
    created: number,
    modified: number,
    archivedAt: number,
    originalPath: string,
  ): Promise<ArchiveMetadataSnapshot | undefined> {
    if (file.extension !== "md") return undefined;
    const settings = this.getSettings();
    if (!settings.addTag && !settings.addArchivedDate && !settings.addCreatedDate
      && !settings.addModifiedDate && !settings.storeOriginalPath) return undefined;

    const snapshot: ArchiveMetadataSnapshot = { properties: [] };

    await this.host.processFrontMatter(file, (frontmatter) => {
      if (settings.addTag && settings.tag.trim()) {
        const tag = normalizeTag(settings.tag);
        const tags = this.readTags(frontmatter.tags);
        if (tag && !tags.some((existing) => normalizeTag(existing)?.toLowerCase() === tag.toLowerCase())) {
          this.captureProperty(snapshot, frontmatter, "tags");
          frontmatter.tags = [...tags, tag];
        }
      }
      const format = (timestamp: number) => this.host.formatDate(timestamp, settings.dateFormat || DEFAULT_DATE_FORMAT);
      if (settings.addArchivedDate && settings.archivedProperty.trim()) {
        const property = settings.archivedProperty.trim();
        this.captureProperty(snapshot, frontmatter, property);
        frontmatter[property] = format(archivedAt);
      }
      if (settings.addCreatedDate && settings.createdProperty.trim()) {
        this.setHistoricalDate(snapshot, frontmatter, settings.createdProperty.trim(), format(created));
      }
      if (settings.addModifiedDate && settings.modifiedProperty.trim()) {
        this.setHistoricalDate(snapshot, frontmatter, settings.modifiedProperty.trim(), format(modified));
      }
      if (settings.storeOriginalPath && settings.originalPathProperty.trim()) {
        const property = settings.originalPathProperty.trim();
        this.captureProperty(snapshot, frontmatter, property);
        frontmatter[property] = originalPath;
      }
      for (const property of snapshot.properties) {
        property.archivedValue = cloneValue(frontmatter[property.key]);
      }
    });
    return snapshot.properties.length ? snapshot : undefined;
  }

  private readTags(value: unknown): string[] {
    let raw: string[];
    if (Array.isArray(value)) {
      raw = value.map((tag) => String(tag).trim());
    } else if (typeof value === "string") {
      raw = value.split(/[ ,]+/).filter(Boolean);
    } else {
      raw = [];
    }
    // Strip leading "#" markers so stored tags stay consistent ("#foo" and
    // "foo" are the same tag). Invalid leftovers are dropped.
    return raw.map((tag) => tag.replace(/^#+/, "").trim()).filter(Boolean);
  }

  private setHistoricalDate(
    snapshot: ArchiveMetadataSnapshot,
    frontmatter: Record<string, unknown>,
    property: string,
    value: string,
  ): void {
    if (this.getSettings().existingDateAction === "overwrite"
      || !Object.prototype.hasOwnProperty.call(frontmatter, property)) {
      this.captureProperty(snapshot, frontmatter, property);
      frontmatter[property] = value;
    }
  }

  private captureProperty(
    snapshot: ArchiveMetadataSnapshot,
    frontmatter: Record<string, unknown>,
    key: string,
  ): void {
    if (snapshot.properties.some((property) => property.key === key)) return;
    const existed = Object.prototype.hasOwnProperty.call(frontmatter, key);
    const property: ArchivePropertySnapshot = { existed, key };
    // Clone objects so later frontmatter edits can't mutate the restore snapshot.
    if (existed) property.value = cloneValue(frontmatter[key]);
    snapshot.properties.push(property);
  }

  private async restoreMetadata(file: File, snapshot: ArchiveMetadataSnapshot): Promise<void> {
    if (file.extension !== "md" || !snapshot.properties.length) return;
    await this.host.processFrontMatter(file, (frontmatter) => {
      for (const property of snapshot.properties) {
        this.restoreProperty(frontmatter, property);
      }
    });
  }

  private restoreProperty(frontmatter: Record<string, unknown>, property: ArchivePropertySnapshot): void {
    if (this.hasDivergedFromArchive(frontmatter, property)) {
      // The value changed while archived: remove only the tag introduced by
      // archiving, preserving later edits. Other properties keep user edits.
      this.removeAddedTags(frontmatter, property);
      return;
    }
    if (property.existed) frontmatter[property.key] = cloneValue(property.value);
    else delete frontmatter[property.key];
  }

  private hasDivergedFromArchive(
    frontmatter: Record<string, unknown>,
    property: ArchivePropertySnapshot,
  ): boolean {
    return Object.prototype.hasOwnProperty.call(property, "archivedValue")
      && !valuesEqual(frontmatter[property.key], property.archivedValue);
  }

  private removeAddedTags(frontmatter: Record<string, unknown>, property: ArchivePropertySnapshot): void {
    if (property.key !== "tags") return;
    const currentTags = frontmatter.tags;
    if (!Array.isArray(currentTags) && typeof currentTags !== "string") return;
    if (!Array.isArray(property.archivedValue)) return;
    const originalTagSet = new Set(this.readTags(property.value).map((tag) => tag.toLowerCase()));
    const addedTagSet = new Set(
      this.readTags(property.archivedValue)
        .filter((tag) => !originalTagSet.has(tag.toLowerCase()))
        .map((tag) => tag.toLowerCase()),
    );
    if (addedTagSet.size === 0) return;
    const tags = Array.isArray(currentTags) ? currentTags : this.readTags(currentTags);
    const remaining = tags.filter(
      (tag) => !addedTagSet.has(normalizeTag(String(tag))?.toLowerCase() ?? ""),
    );
    frontmatter.tags = typeof currentTags === "string" ? remaining.join(" ") : remaining;
  }

  private getHistory(): ArchiveRecord[] {
    return [...this.host.getArchiveHistory()];
  }

  private async addHistory(record: ArchiveRecord): Promise<void> {
    const records = this.getHistory().filter((item) => item.archivedPath !== record.archivedPath);
    records.push(record);
    if (records.length <= MAX_ARCHIVE_HISTORY) {
      await this.host.saveArchiveHistory(records);
      return;
    }
    // Over the cap: evict records for files that no longer exist first,
    // oldest first, so live restores keep their way home as long as possible.
    let over = records.length - MAX_ARCHIVE_HISTORY;
    let trimmed = records.filter((item) => {
      if (over <= 0) return true;
      if (!this.host.getFile(item.archivedPath)) {
        over -= 1;
        return false;
      }
      return true;
    });
    if (trimmed.length > MAX_ARCHIVE_HISTORY) {
      console.warn(`Integrated Archive: history over ${MAX_ARCHIVE_HISTORY} records; oldest entry dropped.`);
      trimmed = trimmed.slice(-MAX_ARCHIVE_HISTORY);
    }
    await this.host.saveArchiveHistory(trimmed);
  }

  private inferOriginalPath(file: File): string {
    // Strip whichever archive root the file is inside, regardless of the
    // preserveFolders setting. That setting only controls where new archives
    // are placed, not where legacy files came from.
    for (const root of this.archiveRoots()) {
      if (isPathInFolder(file.path, root)) {
        const relative = file.path.slice(root.length + 1);
        if (relative) return relative;
      }
    }
    return file.name;
  }

  private findHistoryIndex(path: string, history: ArchiveRecord[]): number {
    for (let index = history.length - 1; index >= 0; index--) {
      if (history[index]?.archivedPath === path) return index;
    }
    return -1;
  }

  private enqueue<Result>(operation: () => Promise<Result>): Promise<Result> {
    const result = this.operationQueue.then(operation, operation);
    this.operationQueue = result.then(() => undefined, () => undefined);
    return result;
  }
}

const DEFAULT_DATE_FORMAT = "YYYY-MM-DD";
const STALE_DAY_MS = 24 * 60 * 60 * 1000;

function cloneValue<T>(value: T): T {
  if (typeof value !== "object" || value === null) return value;
  return structuredClone(value);
}

function valuesEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((value, index) => valuesEqual(value, right[index]));
  }
  if (typeof left !== "object" || left === null || typeof right !== "object" || right === null) return false;
  const a = left as Record<string, unknown>;
  const b = right as Record<string, unknown>;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length
    && keys.every((key) => Object.prototype.hasOwnProperty.call(b, key) && valuesEqual(a[key], b[key]));
}
