import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import type { App, PluginManifest } from "obsidian";

type Cleanup = () => void;
type EventCallback = (...args: unknown[]) => unknown;

interface MockCommand {
  id: string;
  [key: string]: unknown;
}

const notices: string[] = [];
const modalButtons: MockButton[] = [];

function clickModalButton(text: string): void {
  modalButtons.find((button) => button.text === text)?.click();
}

async function openDeletePrompt(): Promise<{ fixture: ReturnType<typeof makeApp>; file: MockFile; result: Promise<boolean> }> {
  const fixture = makeApp();
  fixture.app.loadedData = { deleteAction: "ask" };
  const file = new MockFile("note.md");
  fixture.setActive(file);
  plugin = new IntegratedArchivePlugin(fixture.app as unknown as App, {} as PluginManifest);
  await plugin.onload();
  const result = fixture.app.fileManager.promptForDeletion(file);
  return { fixture, file, result };
}

class MockAbstractFile {
  parent: MockFolder | null = null;
  constructor(public path: string, public name: string) {}
}

class MockFolder extends MockAbstractFile {
  children: MockAbstractFile[] = [];
}

class MockFile extends MockAbstractFile {
  extension: string;
  frontmatter: Record<string, unknown> = {};
  stat = { ctime: 100, mtime: 200 };

  constructor(path: string) {
    const name = path.slice(path.lastIndexOf("/") + 1);
    super(path, name);
    const dot = name.lastIndexOf(".");
    this.extension = dot >= 0 ? name.slice(dot + 1) : "";
  }
}

class MockExternalFile extends MockFile {
  getRealPath() {
    return `/external/${this.path}`;
  }
}

class MockPlugin {
  app: TestApp;
  cleanups: Cleanup[] = [];
  commands: MockCommand[] = [];
  ribbonIcons: Array<{ callback: () => void; icon: string; title: string }> = [];
  settingTabs: unknown[] = [];

  constructor(app: TestApp) {
    this.app = app;
  }

  addCommand(command: MockCommand) {
    this.commands.push(command);
    return command;
  }

  addSettingTab(tab: unknown) {
    this.settingTabs.push(tab);
  }

  async loadData() {
    return this.app.loadedData;
  }

  addRibbonIcon(icon: string, title: string, callback: () => void) {
    this.ribbonIcons.push({ callback, icon, title });
    return { remove: () => undefined };
  }

  register(cleanup: Cleanup) {
    this.cleanups.push(cleanup);
    return cleanup;
  }

  registerEvent(event: { cleanup?: Cleanup }) {
    if (event.cleanup) this.cleanups.push(event.cleanup);
    return event;
  }

  async saveData(data: unknown) {
    this.app.savedData = structuredClone(data);
  }
}

class MockPluginSettingTab {
  constructor(public app: TestApp, public plugin: MockPlugin) {}
  refreshDomState() {}
  update() {}
  async setControlValue(key: string, value: unknown) {
    (this.plugin as unknown as { settings: Record<string, unknown> }).settings[key] = value;
    await this.plugin.saveData((this.plugin as unknown as { settings: unknown }).settings);
  }
}

class MockModal {
  contentEl = {
    createEl: () => undefined,
    empty: () => undefined,
  };
  constructor(public app: TestApp) {}
  close() {
    (this as unknown as { onClose?: () => void }).onClose?.();
  }
  open() {
    (this as unknown as { onOpen?: () => void }).onOpen?.();
  }
  setTitle() {}
}

class MockSetting {
  addButton(callback: (button: MockButton) => void) {
    const button = new MockButton();
    callback(button);
    modalButtons.push(button);
    return this;
  }
}

class MockButton {
  text = "";
  private callback: () => void = () => undefined;

  click() {
    this.callback();
  }

  onClick(callback: () => void) { this.callback = callback; return this; }
  setButtonText(text: string) { this.text = text; return this; }
  setCta() { return this; }
  setDestructive() { return this; }
}

class MockFuzzySuggestModal {
  constructor(public app: TestApp) {}
  open() {
    // Choices ride on the app object, which always comes from the test
    // driving the plugin, no matter which suite's mock class is active.
    const queue = (this.app as unknown as { fuzzyChoices?: Array<string | undefined> }).fuzzyChoices;
    const choice = queue?.shift();
    if (choice === undefined) {
      (this as unknown as { onClose?: () => void }).onClose?.();
    } else {
      (this as unknown as { onChooseItem(item: string): void }).onChooseItem(choice);
    }
  }
  close() {}
  onClose() {}
}

mock.module("obsidian", () => ({
  Platform: { isMobile: false, isPhone: false },
  App: class {},
  Modal: MockModal,
  FuzzySuggestModal: MockFuzzySuggestModal,
  Notice: class {
    constructor(message: string) {
      notices.push(message);
    }
  },
  Plugin: MockPlugin,
  PluginSettingTab: MockPluginSettingTab,
  Setting: MockSetting,
  SettingDefinitionItem: class {},
  TAbstractFile: MockAbstractFile,
  TFile: MockFile,
  TFolder: MockFolder,
  getLinkpath: (link: string) => link.split("#")[0],
  moment: (timestamp: number) => ({ format: (pattern: string) => `${pattern}:${timestamp}` }),
  normalizePath: (path: string) => path.replace(/^\/+|\/+$/g, "").replace(/\/{2,}/g, "/"),
}));

const { Platform } = await import("obsidian");
const { default: IntegratedArchivePlugin, BULK_CONFIRM_THRESHOLD, isExternalFile, needsBulkConfirm } = await import("../src/main.ts");

interface TestApp {
  fuzzyChoices: Array<string | undefined>;
  fileManager: {
    processFrontMatter(file: MockFile, update: (frontmatter: Record<string, unknown>) => void): Promise<void>;
    promptForDeletion(file: MockAbstractFile): Promise<boolean>;
    renameFile(file: MockFile, destination: string): Promise<void>;
    trashFile(file: MockAbstractFile): Promise<void>;
  };
  loadedData: unknown;
  metadataCache: {
    getFileCache(file: MockFile): { frontmatter: Record<string, unknown>; links?: Array<{ link: string }>; embeds?: Array<{ link: string }> } | null;
    getFirstLinkpathDest(linkpath: string, sourcePath: string): MockFile | null;
    resolvedLinks: Record<string, Record<string, number>>;
  };
  savedData: unknown;
  vault: {
    createFolder(path: string): Promise<void>;
    getAbstractFileByPath(path: string): MockAbstractFile | null;
    getAllFolders(): MockFolder[];
    getFiles(): MockFile[];
    getMarkdownFiles(): MockFile[];
    on(name: string, callback: EventCallback): { cleanup: Cleanup };
  };
  workspace: {
    getActiveFile(): MockFile | null;
    layoutReady: boolean;
    on(name: string, callback: EventCallback): { cleanup: Cleanup };
    onLayoutReady(callback: () => void): void;
  };
}

function makeApp() {
  const entries = new Map<string, MockAbstractFile>();
  const events = new Map<string, EventCallback>();
  const folders = new Set<string>();
  const trashed: string[] = [];
  let activeFile: MockFile | null = null;
  let layoutReady = true;
  const layoutReadyCallbacks: Array<() => void> = [];
  const app: TestApp = {
    fuzzyChoices: [],
    loadedData: null,
    savedData: null,
    metadataCache: {
      getFileCache: (file) => ({ frontmatter: file.frontmatter }),
      getFirstLinkpathDest: () => null,
      resolvedLinks: {},
    },
    fileManager: {
      async processFrontMatter(file, update) {
        update(file.frontmatter);
      },
      async promptForDeletion(file) {
        trashed.push(`original:${file.path}`);
        return true;
      },
      async renameFile(file, destination) {
        entries.delete(file.path);
        if (file.parent) {
          file.parent.children = file.parent.children.filter((child) => child !== file);
        }
        file.path = destination;
        file.name = destination.slice(destination.lastIndexOf("/") + 1);
        entries.set(destination, file);
      },
      async trashFile(file) {
        trashed.push(file.path);
        entries.delete(file.path);
        if (file.parent) {
          file.parent.children = file.parent.children.filter((child) => child !== file);
        }
      },
    },
    vault: {
      async createFolder(path) {
        folders.add(path);
        entries.set(path, new MockAbstractFile(path, path.slice(path.lastIndexOf("/") + 1)));
      },
      getAbstractFileByPath: (path) => entries.get(path) ?? null,
      getAllFolders: () => [...entries.values()].filter((entry): entry is MockFolder => entry instanceof MockFolder),
      getFiles: () => [...entries.values()].filter((entry): entry is MockFile => entry instanceof MockFile),
      getMarkdownFiles: () => [...entries.values()].filter((entry): entry is MockFile => entry instanceof MockFile && entry.extension === "md"),
      on(name, callback) {
        events.set(`vault:${name}`, callback);
        return { cleanup: () => events.delete(`vault:${name}`) };
      },
    },
    workspace: {
      getActiveFile: () => activeFile,
      get layoutReady() {
        return layoutReady;
      },
      on(name, callback) {
        events.set(`workspace:${name}`, callback);
        return { cleanup: () => events.delete(`workspace:${name}`) };
      },
      onLayoutReady(callback) {
        if (layoutReady) callback();
        else layoutReadyCallbacks.push(callback);
      },
    },
  };

  return {
    app,
    entries,
    events,
    folders,
    setActive(file: MockFile | null) {
      activeFile = file;
      if (file) entries.set(file.path, file);
    },
    setLayoutReady(ready: boolean) {
      layoutReady = ready;
      if (ready) {
        const pending = layoutReadyCallbacks.splice(0);
        for (const callback of pending) callback();
      }
    },
    trashed,
  };
}

let plugin: InstanceType<typeof IntegratedArchivePlugin> | undefined;

beforeEach(() => {
  notices.length = 0;
  modalButtons.length = 0;
  mock.restore();
});

afterEach(() => {
  Platform.isMobile = false;
  Platform.isPhone = false;
  if (plugin) {
    for (const cleanup of (plugin as unknown as MockPlugin).cleanups.reverse()) cleanup();
    plugin = undefined;
  }
});

test("loads sanitized settings and registers commands and menus", async () => {
  const fixture = makeApp();
  fixture.app.loadedData = { archiveFolder: "../invalid", promptOnDelete: false };
  plugin = new IntegratedArchivePlugin(fixture.app as unknown as App, {} as PluginManifest);

  await plugin.onload();

  expect(plugin.settings.archiveFolder).toBe("Archive");
  expect(plugin.settings.deleteAction).toBe("delete");
  expect((plugin as unknown as MockPlugin).commands.map((command) => command.id)).toEqual([
    "archive-current-file",
    "restore-current-file",
    "restore-current-file-to",
    "undo-last-archive",
    "archive-current-folder",
    "archive-stale-files",
  ]);
  expect(fixture.events.has("workspace:file-menu")).toBe(true);
  expect(fixture.events.has("workspace:editor-menu")).toBe(false);
  expect(fixture.events.has("workspace:files-menu")).toBe(true);
  expect(fixture.events.has("vault:rename")).toBe(true);
});

test("archives and restores through the plugin integration", async () => {
  const fixture = makeApp();
  const file = new MockFile("Projects/note.md");
  file.frontmatter = { created: "keep-me", tags: ["active"] };
  const originalFrontmatter = structuredClone(file.frontmatter);
  fixture.setActive(file);
  plugin = new IntegratedArchivePlugin(fixture.app as unknown as App, {} as PluginManifest);
  await plugin.onload();

  expect(await plugin.archive(file as never)).toBe(true);
  expect(file.path).toBe("Archive/note.md");
  expect(file.frontmatter.created).toBe("keep-me");
  expect(file.frontmatter.tags).toEqual(["active", "archived"]);
  expect(plugin.settings.archiveHistory).toHaveLength(1);
  expect(typeof plugin.settings.archiveHistory[0]?.archivedAt).toBe("number");
  expect(plugin.settings.archiveHistory[0]?.archivedPath).toBe("Archive/note.md");
  expect(plugin.settings.archiveHistory[0]?.originalPath).toBe("Projects/note.md");

  expect(await plugin.restore(file as never)).toBe(true);
  expect(file.path).toBe("Projects/note.md");
  expect(file.frontmatter).toEqual(originalFrontmatter);
  expect(plugin.settings.archiveHistory).toEqual([]);
  expect(notices).toContain("Archived to Archive/note.md");
  expect(notices).toContain("Restored to Projects/note.md");
});

test("routes delete actions through archive mode and restores the original method on cleanup", async () => {
  const fixture = makeApp();
  const originalPrompt = fixture.app.fileManager.promptForDeletion;
  const originalTrash = fixture.app.fileManager.trashFile;
  const file = new MockFile("note.md");
  fixture.setActive(file);
  fixture.app.loadedData = { deleteAction: "archive" };
  plugin = new IntegratedArchivePlugin(fixture.app as unknown as App, {} as PluginManifest);
  await plugin.onload();

  // Consumes the delete (false) so two-step callers skip their own trashFile.
  expect(await fixture.app.fileManager.promptForDeletion(file)).toBe(false);
  expect(file.path).toBe("Archive/note.md");
  expect(fixture.trashed).toEqual([]);

  const pluginState = plugin as unknown as MockPlugin;
  for (const cleanup of pluginState.cleanups.reverse()) cleanup();
  pluginState.cleanups = [];
  expect(fixture.app.fileManager.promptForDeletion).toBe(originalPrompt);
  expect(fixture.app.fileManager.trashFile).toBe(originalTrash);
});

test("redirects direct trashFile calls to the archive in archive mode", async () => {
  const fixture = makeApp();
  const file = new MockFile("note.md");
  fixture.setActive(file);
  fixture.app.loadedData = { deleteAction: "archive" };
  plugin = new IntegratedArchivePlugin(fixture.app as unknown as App, {} as PluginManifest);
  await plugin.onload();

  await fixture.app.fileManager.trashFile(file);

  expect(file.path).toBe("Archive/note.md");
  expect(fixture.trashed).toEqual([]);
});

test("Archive joins Delete in the phone file explorer quick actions only", async () => {
  const fixture = makeApp();
  plugin = new IntegratedArchivePlugin(fixture.app as unknown as App, {} as PluginManifest);
  Platform.isMobile = true;
  Platform.isPhone = true;
  await plugin.onload();

  const sections = (source: string, path = "note.md") => {
    const titles: string[] = [];
    const items: MenuItem[] = [];
    const menu = { addItem(callback: (item: MenuItem) => void) {
      const item = new MenuItem(titles);
      callback(item);
      items.push(item);
    } };
    fixture.events.get("workspace:file-menu")?.(menu, new MockFile(path), source);
    return items.map((item, index) => [titles[index], item.section]);
  };

  const explorer = "file-explorer-context-menu";
  expect(sections(explorer)).toEqual([["Archive", "quick"]]);
  expect(sections("more-options")).toEqual([["Archive", undefined]]);
  expect(sections(explorer, "Archive/note.md")).toEqual([
    ["Restore from archive", undefined],
    ["Restore to…", undefined],
  ]);
  Platform.isPhone = false;
  expect(sections(explorer)).toEqual([["Archive", undefined]]);
  Platform.isMobile = false;
  expect(sections(explorer)).toEqual([["Archive", "danger"]]);
});

test("mobile editor actions follow the editor file and respect menu settings", async () => {
  Platform.isMobile = true;
  const fixture = makeApp();
  fixture.app.loadedData = { excludedPaths: "Private" };
  fixture.setActive(new MockFile("other.md"));
  plugin = new IntegratedArchivePlugin(fixture.app as unknown as App, {} as PluginManifest);
  await plugin.onload();

  const actions = (file: MockFile | null, event = "workspace:editor-menu") => {
    const titles: string[] = [];
    const menu = { addItem(callback: (item: MenuItem) => void) {
      const item = new MenuItem(titles);
      item.setSection = () => { throw new Error("Mobile menus use default sections"); };
      callback(item);
    } };
    if (event === "workspace:editor-menu") fixture.events.get(event)?.(menu, {}, { file });
    else fixture.events.get(event)?.(menu, file);
    return titles;
  };
  const note = new MockFile("note.md");
  const archived = new MockFile("Archive/note.md");
  for (const event of ["workspace:file-menu", "workspace:editor-menu"]) {
    expect(actions(note, event)).toEqual(["Archive"]);
    expect(actions(archived, event)).toEqual(["Restore from archive", "Restore to…"]);
  }
  expect(actions(new MockFile("Private/note.md"))).toEqual([]);
  expect(actions(new MockExternalFile("outside.md"))).toEqual([]);
  expect(actions(null)).toEqual([]);
  plugin.settings.showArchiveMenu = false;
  expect(actions(new MockFile("note.md"))).toEqual([]);
});

test("restore to command opens the picker only for archived vault files", async () => {
  const fixture = makeApp();
  plugin = new IntegratedArchivePlugin(fixture.app as unknown as App, {} as PluginManifest);
  await plugin.onload();
  const restoreTo = mock(async () => true);
  plugin.restoreTo = restoreTo;
  const command = (plugin as unknown as MockPlugin).commands.find((item) => item.id === "restore-current-file-to");
  const check = command?.checkCallback as (checking: boolean) => boolean;
  fixture.setActive(new MockFile("note.md"));
  expect(check(false)).toBe(false);
  fixture.setActive(new MockExternalFile("Archive/outside.md"));
  expect(check(false)).toBe(false);
  const archived = new MockFile("Archive/note.md");
  fixture.setActive(archived);
  expect(check(true)).toBe(true);
  expect(restoreTo).not.toHaveBeenCalled();
  expect(check(false)).toBe(true);
  expect(restoreTo).toHaveBeenCalledWith(archived);
});

test("adds the correct single-file and multi-file menu actions", async () => {
  const fixture = makeApp();
  const active = new MockFile("one.md");
  const archived = new MockFile("Archive/two.md");
  fixture.entries.set(active.path, active);
  fixture.entries.set(archived.path, archived);
  plugin = new IntegratedArchivePlugin(fixture.app as unknown as App, {} as PluginManifest);
  await plugin.onload();

  const singleTitles: string[] = [];
  const fileMenu = { addItem: (callback: (item: MenuItem) => void) => callback(new MenuItem(singleTitles)) };
  fixture.events.get("workspace:file-menu")?.(fileMenu, active);
  fixture.events.get("workspace:file-menu")?.(fileMenu, archived);
  expect(singleTitles).toEqual(["Archive", "Restore from archive", "Restore to…"]);

  const multiTitles: string[] = [];
  const filesMenu = { addItem: (callback: (item: MenuItem) => void) => callback(new MenuItem(multiTitles)) };
  fixture.events.get("workspace:files-menu")?.(filesMenu, [active, archived]);
  expect(multiTitles).toEqual(["Archive 1 file", "Restore 1 file"]);
});

test("multi-file actions preserve selection order and refresh archive membership on each menu", async () => {
  const fixture = makeApp();
  plugin = new IntegratedArchivePlugin(fixture.app as unknown as App, {} as PluginManifest);
  await plugin.onload();
  plugin.settings.excludedPaths = "Private";
  plugin.settings.folderDestinations = "Work => Old";
  plugin.settings.archiveHistory = [{ archivedAt: 1, archivedPath: "Private/history.md", originalPath: "history.md" }];
  const selection = [
    new MockFile("z.md"), new MockFile("Private/history.md"), new MockExternalFile("Old/external.md"),
    new MockFolder("Work", "Work"), new MockFile("Old/b.md"), new MockFile("Private/skip.md"), new MockFile("a.md"),
  ];
  const actions = { archiveMany: mock(async (_files: MockFile[]) => {}), restoreMany: mock(async (_files: MockFile[]) => {}) };
  Object.assign(plugin, actions);
  const open = () => {
    const titles: string[] = [];
    const menu = { addItem(callback: (item: MenuItem) => void) {
      const item = new MenuItem(titles);
      callback(item);
      item.click?.();
    } };
    fixture.events.get("workspace:files-menu")?.(menu, selection);
    return titles;
  };
  expect(open()).toEqual(["Archive 2 files", "Restore 2 files"]);
  expect(actions.archiveMany).toHaveBeenCalledWith([selection[0], selection[6]]);
  expect(actions.restoreMany).toHaveBeenCalledWith([selection[1], selection[4]]);

  plugin.settings.folderDestinations = "";
  plugin.settings.archiveHistory = [];
  expect(open()).toEqual(["Archive 3 files"]);
  expect(actions.archiveMany).toHaveBeenLastCalledWith([selection[0], selection[4], selection[6]]);
  expect(actions.restoreMany).toHaveBeenCalledTimes(1);
});

test("offers to archive every file in a folder, including nested files", async () => {
  const fixture = makeApp();
  const folder = new MockFolder("Projects", "Projects");
  const first = new MockFile("Projects/one.md");
  const nested = new MockFolder("Projects/Sub", "Sub");
  const deep = new MockFile("Projects/Sub/two.md");
  const archived = new MockFile("Archive/three.md");
  first.parent = folder;
  nested.parent = folder;
  deep.parent = nested;
  folder.children = [first, nested];
  nested.children = [deep];
  fixture.entries.set(first.path, first);
  fixture.entries.set(deep.path, deep);
  fixture.entries.set(archived.path, archived);
  plugin = new IntegratedArchivePlugin(fixture.app as unknown as App, {} as PluginManifest);
  await plugin.onload();

  const titles: string[] = [];
  const menu = { addItem: (callback: (item: MenuItem) => void) => callback(new MenuItem(titles)) };
  fixture.events.get("workspace:file-menu")?.(menu, folder);

  expect(titles).toEqual(["Archive 2 files"]);
});

test("does not offer folder archiving inside the archive", async () => {
  const fixture = makeApp();
  const folder = new MockFolder("Archive/Projects", "Projects");
  const file = new MockFile("Archive/Projects/one.md");
  file.parent = folder;
  folder.children = [file];
  fixture.entries.set(file.path, file);
  plugin = new IntegratedArchivePlugin(fixture.app as unknown as App, {} as PluginManifest);
  await plugin.onload();

  const titles: string[] = [];
  const menu = { addItem: (callback: (item: MenuItem) => void) => callback(new MenuItem(titles)) };
  fixture.events.get("workspace:file-menu")?.(menu, folder);

  expect(titles).toEqual([]);
});

test("hides archive actions for protected paths", async () => {
  const fixture = makeApp();
  fixture.app.loadedData = { excludedPaths: "Private" };
  const file = new MockFile("Private/secret.md");
  fixture.setActive(file);
  plugin = new IntegratedArchivePlugin(fixture.app as unknown as App, {} as PluginManifest);
  await plugin.onload();

  const titles: string[] = [];
  const menu = { addItem: (callback: (item: MenuItem) => void) => callback(new MenuItem(titles)) };
  fixture.events.get("workspace:file-menu")?.(menu, file);
  expect(titles).toEqual([]);

  const command = (plugin as unknown as MockPlugin).commands.find((item) => item.id === "archive-current-file");
  const check = command?.checkCallback as ((checking: boolean) => boolean) | undefined;
  expect(check?.(true)).toBe(false);
});

test("phone Delete still asks by default alongside the Archive quick action", async () => {
  Platform.isMobile = true;
  Platform.isPhone = true;
  const fixture = makeApp();
  const file = new MockFile("note.md");
  fixture.setActive(file);
  plugin = new IntegratedArchivePlugin(fixture.app as unknown as App, {} as PluginManifest);
  await plugin.onload();

  const titles: string[] = [];
  const menu = { addItem: (callback: (item: MenuItem) => void) => callback(new MenuItem(titles)) };
  fixture.events.get("workspace:file-menu")?.(menu, file, "file-explorer-context-menu");
  expect(titles).toEqual(["Archive"]);

  const result = fixture.app.fileManager.promptForDeletion(file);
  await Promise.resolve();
  expect(modalButtons.map((button) => button.text)).toEqual(["Cancel", "Delete", "Archive"]);
  expect(fixture.trashed).toEqual([]);
  clickModalButton("Cancel");
  expect(await result).toBe(false);
  expect(file.path).toBe("note.md");
  expect(fixture.trashed).toEqual([]);
});

test("asks before deleting and archives when chosen", async () => {
  const { fixture, file, result } = await openDeletePrompt();
  clickModalButton("Archive");

  // Archive consumes the delete so the caller does not trash afterwards.
  expect(await result).toBe(false);
  expect(file.path).toBe("Archive/note.md");
  expect(fixture.trashed).toEqual([]);
});

test("deletes through Obsidian trash when the prompt chooses delete", async () => {
  const { fixture, file, result } = await openDeletePrompt();
  clickModalButton("Delete");

  // Trashed once inside the prompt; false prevents a second trash by the caller.
  expect(await result).toBe(false);
  expect(file.path).toBe("note.md");
  expect(fixture.trashed).toEqual(["note.md"]);
});

test("cancels deletion and leaves the file in place", async () => {
  const { file, result } = await openDeletePrompt();
  clickModalButton("Cancel");

  expect(await result).toBe(false);
  expect(file.path).toBe("note.md");
});

test("defers the delete prompt until layout is ready", async () => {
  const fixture = makeApp();
  fixture.setLayoutReady(false);
  fixture.app.loadedData = { deleteAction: "ask" };
  const file = new MockFile("note.md");
  fixture.setActive(file);
  plugin = new IntegratedArchivePlugin(fixture.app as unknown as App, {} as PluginManifest);
  await plugin.onload();

  const result = fixture.app.fileManager.promptForDeletion(file);
  await Bun.sleep(10);

  // No modal may open over the startup splash.
  expect(modalButtons.length).toBe(0);

  fixture.setLayoutReady(true);
  await Bun.sleep(10);
  expect(modalButtons.length).toBeGreaterThan(0);
  clickModalButton("Archive");

  expect(await result).toBe(false);
  expect(file.path).toBe("Archive/note.md");
  expect(fixture.trashed).toEqual([]);
});

test("defers automatic archiving until layout is ready", async () => {
  const fixture = makeApp();
  fixture.setLayoutReady(false);
  fixture.app.loadedData = { deleteAction: "archive" };
  const file = new MockFile("note.md");
  fixture.setActive(file);
  plugin = new IntegratedArchivePlugin(fixture.app as unknown as App, {} as PluginManifest);
  await plugin.onload();

  const pending = fixture.app.fileManager.trashFile(file);
  await Bun.sleep(10);

  // The vault must stay untouched while the loading screen is visible.
  expect(file.path).toBe("note.md");
  expect(fixture.trashed).toEqual([]);

  fixture.setLayoutReady(true);
  await pending;

  expect(file.path).toBe("Archive/note.md");
  expect(fixture.trashed).toEqual([]);
});

test("archives every eligible file through the folder command", async () => {
  const fixture = makeApp();
  const folder = new MockFolder("Projects", "Projects");
  const first = new MockFile("Projects/one.md");
  const second = new MockFile("Projects/two.md");
  first.parent = folder;
  second.parent = folder;
  folder.children = [first, second];
  fixture.entries.set(first.path, first);
  fixture.entries.set(second.path, second);
  fixture.setActive(first);
  plugin = new IntegratedArchivePlugin(fixture.app as unknown as App, {} as PluginManifest);
  await plugin.onload();

  const command = (plugin as unknown as MockPlugin).commands.find((item) => item.id === "archive-current-folder");
  const check = command?.checkCallback as ((checking: boolean) => boolean) | undefined;
  expect(check?.(true)).toBe(true);
  check?.(false);
  await Bun.sleep(10);

  expect(first.path).toBe("Archive/one.md");
  expect(second.path).toBe("Archive/two.md");
  expect(notices).toContain("Archived 2 files.");
});

test("undoes the last archive through the command", async () => {
  const fixture = makeApp();
  const file = new MockFile("Projects/note.md");
  fixture.setActive(file);
  plugin = new IntegratedArchivePlugin(fixture.app as unknown as App, {} as PluginManifest);
  await plugin.onload();
  await plugin.archive(file as never);
  expect(file.path).toBe("Archive/note.md");

  const command = (plugin as unknown as MockPlugin).commands.find((item) => item.id === "undo-last-archive");
  const check = command?.checkCallback as ((checking: boolean) => boolean) | undefined;
  expect(check?.(true)).toBe(true);
  check?.(false);
  await Bun.sleep(10);

  expect(file.path).toBe("Projects/note.md");
});

test("reloads settings when they change outside the plugin", async () => {
  const fixture = makeApp();
  fixture.app.loadedData = { archiveFolder: "Archive" };
  plugin = new IntegratedArchivePlugin(fixture.app as unknown as App, {} as PluginManifest);
  await plugin.onload();

  fixture.app.loadedData = { archiveFolder: "Storage/Archive" };
  await plugin.onExternalSettingsChange();

  expect(plugin.settings.archiveFolder).toBe("Storage/Archive");
});

test("requires confirmation for large batches", () => {
  expect(BULK_CONFIRM_THRESHOLD).toBe(10);
  expect(needsBulkConfirm(10)).toBe(false);
  expect(needsBulkConfirm(11)).toBe(true);
  expect(needsBulkConfirm(1)).toBe(false);
});

test.each(["", "/", "Vault"])("hides folder actions at the vault root (%s)", async (path) => {
  const fixture = makeApp();
  const root = Object.assign(new MockFolder(path, ""), { isRoot: () => path === "Vault" });
  const file = new MockFile("note.md");
  file.parent = root;
  root.children = [file];
  fixture.entries.set(file.path, file);
  fixture.setActive(file);
  plugin = new IntegratedArchivePlugin(fixture.app as unknown as App, {} as PluginManifest);
  await plugin.onload();

  const titles: string[] = [];
  const menu = { addItem: (callback: (item: MenuItem) => void) => callback(new MenuItem(titles)) };
  fixture.events.get("workspace:file-menu")?.(menu, root, "file-explorer-context-menu");
  expect(titles).toEqual([]);

  const command = (plugin as unknown as MockPlugin).commands.find((item) => item.id === "archive-current-folder");
  const check = command?.checkCallback as ((checking: boolean) => boolean) | undefined;
  expect(check?.(true)).toBe(false);
});

test("deletes newly-empty folders through the plugin when enabled", async () => {
  const { fixture, file } = await archiveSoloInProjectFolder({ cleanEmptyFolders: true });

  expect(await plugin!.archive(file as never)).toBe(true);

  expect(file.path).toBe("Archive/solo.md");
  expect(fixture.entries.has("Projects")).toBe(false);
  expect(notices).toContain("Archived to Archive/solo.md");
});

test("keeps source folders through the plugin when cleanup is disabled", async () => {
  const { fixture, file } = await archiveSoloInProjectFolder(null);

  expect(await plugin!.archive(file as never)).toBe(true);

  expect(file.path).toBe("Archive/solo.md");
  expect(fixture.entries.has("Projects")).toBe(true);
});

async function archiveSoloInProjectFolder(loadedData: unknown) {
  const fixture = makeApp();
  fixture.app.loadedData = loadedData;
  const folder = new MockFolder("Projects", "Projects");
  const file = new MockFile("Projects/solo.md");
  file.parent = folder;
  folder.children = [file];
  fixture.entries.set(folder.path, folder);
  fixture.entries.set(file.path, file);
  plugin = new IntegratedArchivePlugin(fixture.app as unknown as App, {} as PluginManifest);
  await plugin.onload();
  return { fixture, file };
}

class MenuItem {
  constructor(private readonly titles: string[]) {}
  click?: () => void;
  onClick(callback: () => void) { this.click = callback; return this; }
  setIcon() { return this; }
  section?: string;
  setSection(section: string) { this.section = section; return this; }
  setTitle(title: string) {
    this.titles.push(title);
    return this;
  }
}

test("excludes protected files from multi-file archive menus", async () => {
  const fixture = makeApp();
  fixture.app.loadedData = { excludedPaths: "Private" };
  plugin = new IntegratedArchivePlugin(fixture.app as unknown as App, {} as PluginManifest);
  await plugin.onload();
  const titles: string[] = [];
  const menu = { addItem: (callback: (item: MenuItem) => void) => callback(new MenuItem(titles)) };
  fixture.events.get("workspace:files-menu")?.(menu, [new MockFile("Private/secret.md"), new MockFile("note.md")]);
  expect(titles).toEqual(["Archive 1 file"]);
});

test("rejects archive folder edits overlapping protected paths", async () => {
  const fixture = makeApp();
  fixture.app.loadedData = { excludedPaths: "Private" };
  plugin = new IntegratedArchivePlugin(fixture.app as unknown as App, {} as PluginManifest);
  await plugin.onload();
  const tab = (plugin as unknown as MockPlugin).settingTabs[0] as {
    getSettingDefinitions(): Array<{ items: Array<{ control?: { key: string; validate?: (value: string) => string | undefined } }> }>;
  };
  const control = tab.getSettingDefinitions().flatMap((group) => group.items)
    .find((item) => item.control?.key === "archiveFolder")!.control!;
  expect(control.validate!("Private/Archive")).toBe("Protected paths overlap the archive folder.");
  expect(control.validate!("Archive")).toBeUndefined();
});

test("detects files outside the vault without importing version-gated API classes", () => {
  expect(isExternalFile(new MockFile("note.md") as never)).toBe(false);
  expect(isExternalFile(new MockExternalFile("note.md") as never)).toBe(true);
});

test("hides archive actions for files outside the vault", async () => {
  const fixture = makeApp();
  const external = new MockExternalFile("note.md");
  fixture.setActive(external);
  plugin = new IntegratedArchivePlugin(fixture.app as unknown as App, {} as PluginManifest);
  await plugin.onload();

  const titles: string[] = [];
  const menu = { addItem: (callback: (item: MenuItem) => void) => callback(new MenuItem(titles)) };
  fixture.events.get("workspace:file-menu")?.(menu, external);
  expect(titles).toEqual([]);

  const multiTitles: string[] = [];
  const filesMenu = { addItem: (callback: (item: MenuItem) => void) => callback(new MenuItem(multiTitles)) };
  fixture.events.get("workspace:files-menu")?.(filesMenu, [external]);
  expect(multiTitles).toEqual([]);

  const command = (plugin as unknown as MockPlugin).commands.find((item) => item.id === "archive-current-file");
  const check = command?.checkCallback as ((checking: boolean) => boolean) | undefined;
  expect(check?.(true)).toBe(false);

  expect(await plugin.archive(external as never)).toBe(false);
  expect(external.path).toBe("note.md");
  expect(notices).toContain("Cannot archive note.md: files outside the vault are not supported.");
});

test("archives and restores linked attachments together", async () => {
  const fixture = makeApp();
  fixture.app.loadedData = { archiveAttachments: true };
  const note = new MockFile("Projects/note.md");
  const image = new MockFile("Assets/image.png");
  fixture.entries.set(note.path, note);
  fixture.entries.set(image.path, image);
  fixture.app.metadataCache.resolvedLinks = {
    "Assets/image.png": {},
    "Projects/note.md": { "Assets/image.png": 1 },
  };
  fixture.setActive(note);
  plugin = new IntegratedArchivePlugin(fixture.app as unknown as App, {} as PluginManifest);
  await plugin.onload();

  expect(await plugin.archive(note as never)).toBe(true);
  expect(note.path).toBe("Archive/note.md");
  expect(image.path).toBe("Archive/image.png");
  expect(plugin.settings.archiveHistory).toHaveLength(2);
  expect(notices.some((message) => message.includes("+ 1 attachment"))).toBe(true);

  expect(await plugin.restore(note as never)).toBe(true);
  expect(note.path).toBe("Projects/note.md");
  expect(image.path).toBe("Assets/image.png");
  expect(plugin.settings.archiveHistory).toEqual([]);
});

test("checks sharing once at execution when the note and attachments fit without confirmation", async () => {
  const { app, entries } = makeApp();
  app.loadedData = { archiveAttachments: true };
  const note = new MockFile("note.md");
  const other = new MockFile("other.md");
  const images = Array.from({ length: BULK_CONFIRM_THRESHOLD - 1 }, (_, i) => new MockFile(`${i}.png`));
  for (const file of [note, other, ...images]) entries.set(file.path, file);
  app.metadataCache.resolvedLinks[note.path] = Object.fromEntries(images.map((image) => [image.path, 1]));
  plugin = new IntegratedArchivePlugin(app as unknown as App, {} as PluginManifest);
  await plugin.onload();

  let scans = 0;
  app.vault.getMarkdownFiles = () => {
    scans++;
    return [note, other];
  };
  const result = plugin.archive(note as never);
  app.metadataCache.resolvedLinks[other.path] = { "0.png": 1 };
  expect(await result).toBe(true);
  expect(scans).toBe(1);
  expect(entries.has("0.png")).toBe(true);
  expect(plugin.settings.archiveHistory).toHaveLength(BULK_CONFIRM_THRESHOLD - 1);
});

test("leaves shared attachments in place when archiving", async () => {
  const fixture = makeApp();
  fixture.app.loadedData = { archiveAttachments: true };
  const note = new MockFile("Projects/note.md");
  const image = new MockFile("Assets/image.png");
  const other = new MockFile("Other/other.md");
  fixture.entries.set(note.path, note);
  fixture.entries.set(image.path, image);
  fixture.entries.set(other.path, other);
  fixture.app.metadataCache.resolvedLinks = {
    "Other/other.md": { "Assets/image.png": 1 },
    "Projects/note.md": { "Assets/image.png": 1 },
  };
  fixture.setActive(note);
  plugin = new IntegratedArchivePlugin(fixture.app as unknown as App, {} as PluginManifest);
  await plugin.onload();

  expect(await plugin.archive(note as never)).toBe(true);
  expect(note.path).toBe("Archive/note.md");
  expect(image.path).toBe("Assets/image.png");
  expect(plugin.settings.archiveHistory).toHaveLength(1);
  expect(notices.some((message) => message.includes("attachment") && message.includes("left in place"))).toBe(true);
});

test("expands batch archives with attachments", async () => {
  const fixture = makeApp();
  fixture.app.loadedData = { archiveAttachments: true };
  const folder = new MockFolder("Projects", "Projects");
  const note = new MockFile("Projects/note.md");
  const image = new MockFile("Assets/image.png");
  note.parent = folder;
  folder.children = [note];
  fixture.entries.set(folder.path, folder);
  fixture.entries.set(note.path, note);
  fixture.entries.set(image.path, image);
  fixture.app.metadataCache.resolvedLinks = {
    "Projects/note.md": { "Assets/image.png": 1 },
  };
  fixture.setActive(note);
  plugin = new IntegratedArchivePlugin(fixture.app as unknown as App, {} as PluginManifest);
  await plugin.onload();

  const command = (plugin as unknown as MockPlugin).commands.find((item) => item.id === "archive-current-folder");
  const check = command?.checkCallback as ((checking: boolean) => boolean) | undefined;
  check?.(false);
  await Bun.sleep(10);

  expect(note.path).toBe("Archive/note.md");
  expect(image.path).toBe("Archive/image.png");
  expect(notices).toContain("Archived 2 files.");
});

test("exposes the attachment settings", async () => {
  const fixture = makeApp();
  plugin = new IntegratedArchivePlugin(fixture.app as unknown as App, {} as PluginManifest);
  await plugin.onload();
  const tab = (plugin as unknown as MockPlugin).settingTabs[0] as {
    getSettingDefinitions(): Array<{ items: Array<{ control?: { key: string } }> }>;
  };
  const keys = tab.getSettingDefinitions().flatMap((group) => group.items.map((item) => item.control?.key));
  expect(keys).toContain("archiveAttachments");
  expect(keys).toContain("includeSharedAttachments");
});


test("batch selection keeps an already selected attachment in the note restore group", async () => {
  const fixture = makeApp();
  fixture.app.loadedData = { archiveAttachments: true };
  const note = new MockFile("Projects/note.md");
  const image = new MockFile("Projects/image.png");
  fixture.entries.set(note.path, note);
  fixture.entries.set(image.path, image);
  fixture.app.metadataCache.resolvedLinks = { [note.path]: { [image.path]: 1 } };
  plugin = new IntegratedArchivePlugin(fixture.app as unknown as App, {} as PluginManifest);
  await plugin.onload();
  await (plugin as unknown as { archiveMany(files: MockFile[]): Promise<void> }).archiveMany([image, note]);
  expect(plugin.settings.archiveHistory[0]?.groupId).toBeTruthy();
  expect(plugin.settings.archiveHistory[0]?.groupId).toBe(plugin.settings.archiveHistory[1]?.groupId);
  expect(await plugin.restore(note as never)).toBe(true);
  expect(image.path).toBe("Projects/image.png");
});

test("cached links protect shared attachments missing from the resolved index", async () => {
  const fixture = makeApp();
  fixture.app.loadedData = { archiveAttachments: true };
  const note = new MockFile("note.md");
  const other = new MockFile("other.md");
  const image = new MockFile("image.png");
  for (const file of [note, other, image]) fixture.entries.set(file.path, file);
  fixture.app.metadataCache.resolvedLinks = { [note.path]: { [image.path]: 1 } };
  fixture.app.metadataCache.getFileCache = (file) => ({ frontmatter: file.frontmatter, embeds: file === other ? [{ link: "image.png" }] : [] });
  fixture.app.metadataCache.getFirstLinkpathDest = (link) => link === image.path ? image : null;
  plugin = new IntegratedArchivePlugin(fixture.app as unknown as App, {} as PluginManifest);
  await plugin.onload();
  expect(await plugin.archive(note as never)).toBe(true);
  expect(image.path).toBe("image.png");
});

test("batch leaves shared attachments in place and counts each once", async () => {
  const fixture = makeApp();
  fixture.app.loadedData = { archiveAttachments: true };
  const first = new MockFile("first.md");
  const second = new MockFile("second.md");
  const image = new MockFile("image.png");
  for (const file of [first, second, image]) fixture.entries.set(file.path, file);
  fixture.app.metadataCache.resolvedLinks = {
    [first.path]: { [image.path]: 1 },
    [second.path]: { [image.path]: 1 },
  };
  plugin = new IntegratedArchivePlugin(fixture.app as unknown as App, {} as PluginManifest);
  await plugin.onload();
  await (plugin as unknown as { archiveMany(files: MockFile[]): Promise<void> }).archiveMany([first, second]);
  expect(image.path).toBe("image.png");
  expect(notices).toContain("Archived 2 files. 1 attachment left in place (shared or link index not ready).");
});

test("missing link caches conservatively leave attachments in place", async () => {
  const fixture = makeApp();
  fixture.app.loadedData = { archiveAttachments: true };
  const note = new MockFile("note.md");
  const image = new MockFile("image.png");
  fixture.entries.set(note.path, note);
  fixture.entries.set("other.md", new MockFile("other.md"));
  fixture.entries.set(image.path, image);
  fixture.app.metadataCache.resolvedLinks = { [note.path]: { [image.path]: 1 } };
  fixture.app.metadataCache.getFileCache = () => null;
  plugin = new IntegratedArchivePlugin(fixture.app as unknown as App, {} as PluginManifest);
  await plugin.onload();
  expect(await plugin.archive(note as never)).toBe(true);
  expect(image.path).toBe("image.png");
});

test("adds a ribbon icon by default and skips it when disabled", async () => {
  const enabled = makeApp();
  plugin = new IntegratedArchivePlugin(enabled.app as unknown as App, {} as PluginManifest);
  await plugin.onload();
  expect((plugin as unknown as MockPlugin).ribbonIcons.map((entry) => entry.icon)).toEqual(["archive"]);

  const disabled = makeApp();
  disabled.app.loadedData = { showRibbonIcon: false };
  plugin = new IntegratedArchivePlugin(disabled.app as unknown as App, {} as PluginManifest);
  await plugin.onload();
  expect((plugin as unknown as MockPlugin).ribbonIcons).toEqual([]);
});

test("stale archiving stays hidden until explicitly enabled", async () => {
  const fixture = makeApp();
  plugin = new IntegratedArchivePlugin(fixture.app as unknown as App, {} as PluginManifest);
  await plugin.onload();
  const command = (plugin as unknown as MockPlugin).commands.find((entry) => entry.id === "archive-stale-files");
  const check = command as unknown as { checkCallback(checking: boolean): boolean };
  expect(check.checkCallback(true)).toBe(false);
});

test("archives stale files after confirmation", async () => {
  const fixture = makeApp();
  const old = new MockFile("Projects/old.md");
  fixture.entries.set(old.path, old);
  plugin = new IntegratedArchivePlugin(fixture.app as unknown as App, {} as PluginManifest);
  await plugin.onload();
  plugin.settings.staleArchiving = true;

  const command = (plugin as unknown as MockPlugin).commands.find((entry) => entry.id === "archive-stale-files");
  const check = command as unknown as { checkCallback(checking: boolean): boolean };
  expect(check.checkCallback(true)).toBe(true);
  check.checkCallback(false);
  await Bun.sleep(10);
  expect(modalButtons.map((button) => button.text)).toEqual(["Cancel", "Continue"]);
  clickModalButton("Continue");
  await Bun.sleep(10);
  expect(old.path).toBe("Archive/old.md");
  expect(plugin.settings.archiveHistory.map((record) => record.archivedPath)).toEqual(["Archive/old.md"]);
  expect(notices.some((notice) => notice.startsWith("Archived 1 file"))).toBe(true);
});

test("scoped stale scans visit only selected folders and deduplicate nested files", async () => {
  const fixture = makeApp();
  const parent = new MockFolder("Projects", "Projects");
  const nested = new MockFolder("Projects/Old", "Old");
  const file = new MockFile("Projects/Old/report.pdf");
  parent.children = [nested];
  nested.children = [file];
  for (const entry of [parent, nested, file]) fixture.entries.set(entry.path, entry);
  fixture.app.vault.getFiles = () => { throw new Error("Unexpected vault scan"); };
  plugin = new IntegratedArchivePlugin(fixture.app as unknown as App, {} as PluginManifest);
  await plugin.onload();
  plugin.settings.staleArchiving = true;
  plugin.settings.staleFolders = "Projects\nProjects/Old\nMissing";

  const pending = (plugin as unknown as { archiveStaleFiles(): Promise<void> }).archiveStaleFiles();
  await Promise.resolve();
  clickModalButton("Continue");
  await pending;
  expect(file.path).toBe("Archive/report.pdf");
  expect(plugin.settings.archiveHistory).toHaveLength(1);
});

test("reports when nothing is stale", async () => {
  const fixture = makeApp();
  const fresh = new MockFile("Projects/fresh.md");
  fresh.stat.mtime = Date.now();
  fixture.entries.set(fresh.path, fresh);
  plugin = new IntegratedArchivePlugin(fixture.app as unknown as App, {} as PluginManifest);
  await plugin.onload();
  plugin.settings.staleArchiving = true;

  const command = (plugin as unknown as MockPlugin).commands.find((entry) => entry.id === "archive-stale-files");
  const check = command as unknown as { checkCallback(checking: boolean): boolean };
  check.checkCallback(false);
  await Bun.sleep(10);
  expect(notices).toContain("No stale files to archive.");
  expect(fresh.path).toBe("Projects/fresh.md");
});

test("restores to the picked folder", async () => {
  const fixture = makeApp();
  const file = new MockFile("Projects/note.md");
  fixture.setActive(file);
  plugin = new IntegratedArchivePlugin(fixture.app as unknown as App, {} as PluginManifest);
  await plugin.onload();
  expect(await plugin.archive(file as never)).toBe(true);
  expect(file.path).toBe("Archive/note.md");

  fixture.app.fuzzyChoices.push("Target");
  expect(await plugin.restoreTo(file as never)).toBe(true);
  expect(file.path).toBe("Target/note.md");
  expect(plugin.settings.archiveHistory).toEqual([]);
  expect(notices).toContain("Restored to Target/note.md");
});

test("restore to cancels without a choice", async () => {
  const fixture = makeApp();
  const file = new MockFile("Projects/note.md");
  fixture.setActive(file);
  plugin = new IntegratedArchivePlugin(fixture.app as unknown as App, {} as PluginManifest);
  await plugin.onload();
  expect(await plugin.archive(file as never)).toBe(true);

  // No queued choice: the picker closes without choosing.
  expect(await plugin.restoreTo(file as never)).toBe(false);
  expect(file.path).toBe("Archive/note.md");
});
