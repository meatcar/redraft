/** A text file in the context folder, addressed by its path inside the folder. */
export type SourceFile = {
  path: string;
  lastModified: number;
  size: number;
  /** Reads the file as it is now, which may differ from the listed metadata. */
  open: () => Promise<File>;
};

/** A folder the user picked; list() returns what is in it right now. */
export type FileSource = {
  name: string;
  list: () => Promise<SourceFile[]>;
  readonly ignoredDirectories?: number;
  readonly workBudget?: ContextWorkBudget;
};

export const FOLDER_LIMITS = {
  entries: 6_000,
  pathChars: 2048,
  totalPathChars: 600_000,
} as const;

export const CONTEXT_WORK_LIMITS = {
  filesystemCredits: 100_000,
  readBytes: 128 * 1024 * 1024,
} as const;

export class ContextWorkLimitError extends Error {
  constructor(kind: string, used: number, limit: number) {
    super(
      `Page context ${kind} budget exhausted (${used.toLocaleString("en-US")} requested; limit ${limit.toLocaleString("en-US")}). Reload this page to release browser filesystem resources, then pick the folder again. Forgetting or reselecting does not reset this budget`,
    );
  }
}

export class ContextWorkBudget {
  private scanned = 0;
  private readBytes = 0;

  open(path: string): void {
    const next = this.scanned + path.split("/").length;
    if (next > CONTEXT_WORK_LIMITS.filesystemCredits)
      throw new ContextWorkLimitError(
        "filesystem-credit",
        next,
        CONTEXT_WORK_LIMITS.filesystemCredits,
      );
    this.scanned = next;
  }

  async read(file: File): Promise<string> {
    const next = this.readBytes + file.size;
    if (next > CONTEXT_WORK_LIMITS.readBytes)
      throw new ContextWorkLimitError("read-byte", next, CONTEXT_WORK_LIMITS.readBytes);
    this.readBytes = next;
    return file.text();
  }

  async scan<T extends { entries: number }>(run: (entries: number) => Promise<T>): Promise<T> {
    const entries = Math.min(
      FOLDER_LIMITS.entries,
      CONTEXT_WORK_LIMITS.filesystemCredits - this.scanned - 1,
    );
    if (entries < 0)
      throw new ContextWorkLimitError(
        "filesystem-credit",
        this.scanned + 1,
        CONTEXT_WORK_LIMITS.filesystemCredits,
      );
    this.scanned += entries + 1;
    try {
      const result = await run(entries);
      this.scanned -= entries - result.entries;
      return result;
    } catch (error) {
      if (error instanceof Error && "entries" in error && typeof error.entries === "number") {
        this.scanned -= entries - error.entries;
        if (entries < FOLDER_LIMITS.entries && error.entries > entries)
          throw new ContextWorkLimitError(
            "filesystem-credit",
            this.scanned,
            CONTEXT_WORK_LIMITS.filesystemCredits,
          );
      }
      throw error;
    }
  }
}

export const contextWorkBudget = new ContextWorkBudget();

function scanBudget(limits: { entries: number; pathChars: number; totalPathChars: number }) {
  let pathChars = 0;
  const admit = (path: string) => {
    admit.entries++;
    pathChars += path.length;
    if (admit.entries > limits.entries)
      throw new Error(
        `Folder scan stopped at ${admit.entries.toLocaleString("en-US")} entries; limit ${limits.entries.toLocaleString("en-US")}. Choose a smaller folder.`,
      );
    if (path.length > limits.pathChars || pathChars > limits.totalPathChars)
      throw new Error(
        "Folder paths exceed 2,048 characters each or 600,000 characters total. Choose a shallower or smaller folder.",
      );
  };
  admit.entries = 0;
  return admit;
}

const IGNORED_DIRS = new Set(["node_modules", ".git"]);

export const isIgnoredPath = (path: string) =>
  path.split("/").some((segment) => IGNORED_DIRS.has(segment));

type FileEntry = { kind: "file"; name: string; getFile: () => Promise<File> };

/** The part of FileSystemDirectoryHandle the walk uses. */
export type DirectoryEntry = {
  kind: "directory";
  name: string;
  values: () => AsyncIterable<DirectoryEntry | FileEntry>;
};

async function scanDirectory(
  root: DirectoryEntry,
  limits: Parameters<typeof scanBudget>[0],
  ignoredNames: string[],
  createBudget: typeof scanBudget,
  retainOpen: boolean,
) {
  const files: (Omit<SourceFile, "open"> & { open?: SourceFile["open"] })[] = [];
  let ignoredDirectories = 0;
  const ignored = new Set(ignoredNames);
  const admit = createBudget(limits);
  // NOTE: adapted from browser-fs-access getFiles(), © 2020 Google LLC, Apache-2.0. Modified: TS port, lazy reads, relative paths, skipped dirs.
  // see https://github.com/GoogleChromeLabs/browser-fs-access/blob/main/src/fs-access/directory-open.mjs
  async function walk(dir: DirectoryEntry, prefix: string): Promise<void> {
    for await (const entry of dir.values()) {
      const path = `${prefix}${entry.name}`;
      admit(path);
      if (entry.kind === "file") {
        // oxlint-disable-next-line no-await-in-loop
        const { lastModified, size } = await entry.getFile();
        files.push({
          path,
          lastModified,
          size,
          ...(retainOpen ? { open: () => entry.getFile() } : {}),
        });
      } else if (ignored.has(entry.name)) {
        ignoredDirectories++;
      } else {
        // oxlint-disable-next-line no-await-in-loop
        await walk(entry, `${path}/`);
      }
    }
  }
  try {
    await walk(root, "");
  } catch (error) {
    throw Object.assign(new Error(String(error)), { entries: admit.entries });
  }
  return { files, ignoredDirectories, entries: admit.entries };
}

async function isolatedScan(root: FileSystemDirectoryHandle, entries: number) {
  // NOTE: self-contained functions keep the disposable worker inside the single-file app.
  const code = `self.onmessage = async ({data}) => {
    try {
      const result = await (${scanDirectory.toString()})(data.root, data.limits, data.ignored, ${scanBudget.toString()}, false);
      self.postMessage({result});
    } catch (error) { self.postMessage({error: String(error), entries: error.entries}); }
  };`;
  const url = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
  let worker: Worker | undefined;
  try {
    worker = new Worker(url);
    const active = worker;
    return await new Promise<Awaited<ReturnType<typeof scanDirectory>>>((resolve, reject) => {
      active.addEventListener("message", ({ data }) =>
        data.error
          ? reject(Object.assign(new Error(data.error), { entries: data.entries }))
          : resolve(data.result),
      );
      active.addEventListener("error", (event) =>
        reject(new Error(`Folder scan failed: ${event.message}`)),
      );
      active.postMessage(
        { root, limits: { ...FOLDER_LIMITS, entries }, ignored: [...IGNORED_DIRS] },
        [],
      );
    });
  } finally {
    worker?.terminate();
    URL.revokeObjectURL(url);
  }
}

async function openPath(root: FileSystemDirectoryHandle, path: string) {
  const parts = path.split("/");
  let dir = root;
  for (const part of parts.slice(0, -1)) {
    // oxlint-disable-next-line no-await-in-loop
    dir = await dir.getDirectoryHandle(part);
  }
  return (await dir.getFileHandle(parts.at(-1)!)).getFile();
}

/**
 * A File System Access directory, walked again on every list() so edits, additions, and
 * deletions show up. Files are read lazily through their handles.
 */
export function directorySource(
  root: DirectoryEntry,
  workBudget: ContextWorkBudget = contextWorkBudget,
): FileSource {
  let ignoredDirectories = 0;
  const nativeRoot =
    typeof FileSystemDirectoryHandle !== "undefined" && root instanceof FileSystemDirectoryHandle
      ? root
      : null;
  return {
    name: root.name,
    workBudget,
    get ignoredDirectories() {
      return ignoredDirectories;
    },
    list: async () => {
      const scan = await workBudget.scan((entries) =>
        nativeRoot
          ? isolatedScan(nativeRoot, entries)
          : scanDirectory(root, { ...FOLDER_LIMITS, entries }, [...IGNORED_DIRS], scanBudget, true),
      );
      ignoredDirectories = scan.ignoredDirectories;
      return scan.files.map((file) =>
        Object.assign(file, { open: file.open ?? (() => openPath(nativeRoot!, file.path)) }),
      );
    },
  };
}

/** Files from `<input webkitdirectory>`: a snapshot taken when the user picked the folder. */
export function snapshotSource(
  files: readonly File[],
  workBudget: ContextWorkBudget = contextWorkBudget,
): FileSource {
  const name = files[0]?.webkitRelativePath.split("/")[0] ?? "folder";
  return {
    name,
    workBudget,
    list: async () => {
      const scan = await workBudget.scan(async (entries) => {
        if (files.length > entries)
          throw Object.assign(
            new Error(
              `Folder contains ${files.length.toLocaleString("en-US")} files; limit ${entries.toLocaleString("en-US")}. Choose a smaller folder.`,
            ),
            { entries: entries + 1 },
          );
        const admit = scanBudget({ ...FOLDER_LIMITS, entries });
        const listed = files.map((file) => {
          const path = file.webkitRelativePath.split("/").slice(1).join("/") || file.name;
          admit(path);
          return { path, lastModified: file.lastModified, size: file.size, open: async () => file };
        });
        return { files: listed, entries: admit.entries };
      });
      return scan.files;
    },
  };
}
