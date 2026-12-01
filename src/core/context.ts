import MiniSearch from "minisearch";

import {
  ContextWorkLimitError,
  contextWorkBudget,
  FOLDER_LIMITS,
  isIgnoredPath,
  type ContextWorkBudget,
  type FileSource,
  type SourceFile,
} from "./files";

const TEXT_FILE = /\.(md|mdx|markdown|txt|rst|org|adoc)$/i;
export const CONTEXT_LIMITS = {
  fileBytes: 1_000_000,
  sourceBytes: 24 * 1024 * 1024,
  chunks: 40_000,
  terms: 100_000,
  postings: 2_200_000,
  indexChars: 32 * 1024 * 1024,
  queryTerms: 16,
} as const;
const MIN_PREFIX_CHARS = 4;

export type Chunk = { heading: string; start: number; end: number };
export type ContextHit = { path: string; heading: string; text: string; score: number };
export type ContextStatus = {
  name: string;
  files: number;
  chunks: number;
  bytes: number;
  excludedFiles: number;
  ignoredDirectories: number;
  error: string | null;
  syncing: boolean;
};

type IndexedFile = {
  mtime: number;
  size: number;
  chunks: number[];
  postings: number;
  indexChars: number;
  terms: Set<string>;
};
type IndexedChunk = Chunk & { path: string };
type SearchDocument = { id: number; heading: string; body: string; path: string };

export function chunkMarkdown(source: string, maxChars = 1500): Chunk[] {
  return [...chunksOf(source, maxChars)];
}

function* sectionsOf(source: string): Generator<Chunk> {
  const trail: string[] = [];
  let heading = "";
  let start = 0;
  let pos = 0;
  let inFence = false;

  function* flush(end: number): Generator<Chunk> {
    const range = trimRange(source, start, end);
    if (range) yield { heading, ...range };
  }

  for (const line of source.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    const match = inFence ? null : /^(#{1,6})\s+(.*)$/.exec(line);
    if (match?.[1] && match[2] !== undefined) {
      yield* flush(pos);
      start = pos;
      const depth = match[1].length;
      trail.length = depth;
      trail[depth - 1] = match[2].trim();
      // NOTE: detach slices; V8 substrings can retain complete file bodies.
      heading = ` ${trail.filter(Boolean).join(" > ")}`.slice(1);
    }
    pos += line.length + 1;
  }
  yield* flush(source.length);
}

function* chunksOf(source: string, maxChars: number): Generator<Chunk> {
  for (const section of sectionsOf(source)) yield* splitSection(source, section, maxChars);
}

function trimRange(source: string, start: number, end: number) {
  while (start < end && /\s/.test(source[start] ?? "")) start++;
  while (end > start && /\s/.test(source[end - 1] ?? "")) end--;
  return start < end ? { start, end } : null;
}

function* splitSection(source: string, section: Chunk, maxChars: number): Generator<Chunk> {
  if (section.end - section.start <= maxChars) {
    yield section;
    return;
  }
  let last: Chunk | undefined;
  const body = source.slice(section.start, section.end);
  let paragraphStart = 0;
  for (const separator of body.matchAll(/\n{2,}|$/g)) {
    for (let at = paragraphStart; at < separator.index; at += maxChars) {
      const start = section.start + at;
      const end = section.start + Math.min(at + maxChars, separator.index);
      if (last && end - last.start <= maxChars) last.end = end;
      else {
        if (last) yield last;
        last = { heading: section.heading, start, end };
      }
    }
    paragraphStart = separator.index + separator[0].length;
  }
  if (last) yield last;
}

const words = (text: string) =>
  text
    .normalize("NFC")
    .toLowerCase()
    .match(/[\p{L}\p{N}][\p{L}\p{N}\p{M}]*/gu)
    ?.map((term) => ` ${term}`.slice(1)) ?? [];

const normalizeTerm = (term: string) =>
  term
    .normalize("NFD")
    .replace(/(\p{Script=Latin})\p{M}+/gu, "$1")
    .normalize("NFC");

const isIndexable = (file: SourceFile) => TEXT_FILE.test(file.path) && !isIgnoredPath(file.path);

function checkBudget(label: string, actual: number, limit: number) {
  if (actual > limit)
    throw new Error(
      `${label}: ${actual.toLocaleString("en-US")} exceeds ${limit.toLocaleString("en-US")}`,
    );
}

/**
 * Full-text index over one picked folder, held in memory.
 * sync() follows the folder's current state; search() reads snippets from the files themselves.
 */
export class ContextIndex {
  private files = new Map<string, SourceFile>();
  private indexed = new Map<string, IndexedFile>();
  private chunks = new Map<number, IndexedChunk>();
  private termFiles = new Map<string, number>();
  private postings = 0;
  private indexChars = 0;
  private bytes = 0;
  private excludedFiles = 0;
  private listedFiles: number | null = null;
  private closed = false;
  private error: Error | null = null;
  private nextId = 1;
  private searchIndex = new MiniSearch<SearchDocument>({
    fields: ["heading", "body", "path"],
    autoVacuum: false,
    tokenize: words,
    processTerm: normalizeTerm,
    searchOptions: {
      boost: { heading: 2, body: 1, path: 1.5 },
      combineWith: "OR",
      prefix: (term) => term.length >= MIN_PREFIX_CHARS,
      fuzzy: false,
    },
  });
  private syncing: Promise<void> | null = null;
  private invalidating: Promise<never> | null = null;
  private generation = 0;
  private readonly workBudget: ContextWorkBudget;

  private constructor(private readonly source: FileSource) {
    this.workBudget = source.workBudget ?? contextWorkBudget;
  }

  static async open(source: FileSource): Promise<ContextIndex> {
    const index = new ContextIndex(source);
    await index.sync();
    return index;
  }

  get status(): ContextStatus {
    return {
      name: this.source.name,
      files: this.indexed.size,
      chunks: this.chunks.size,
      bytes: this.bytes,
      excludedFiles: this.excludedFiles,
      ignoredDirectories: this.source.ignoredDirectories ?? 0,
      error: this.error?.message ?? null,
      syncing: this.syncing !== null,
    };
  }

  /** Re-lists the folder and reindexes changed files; concurrent calls share one sync. */
  sync(): Promise<void> {
    this.syncing ??= Promise.resolve(this.invalidating)
      .catch(() => {})
      .then(async () => {
        const generation = this.generation;
        await this.syncNow(generation);
        this.assertCurrent(generation);
        this.error = null;
      })
      .catch((error: unknown) => this.fail(error))
      .finally(() => {
        this.syncing = null;
      });
    return this.syncing;
  }

  private fail(error: unknown): Promise<never> {
    if (this.invalidating) return this.invalidating;
    if (error === this.error) return Promise.reject(error);
    const reason = (error instanceof Error ? error.message : String(error)).replace(/\.$/, "");
    this.error = new Error(
      `Context unavailable: ${reason}.${this.listedFiles === null ? "" : ` Rejected all ${this.listedFiles.toLocaleString("en-US")} eligible files.`} No partial index is used.${error instanceof ContextWorkLimitError ? "" : " Split the files or choose a smaller folder, then retry."}`,
    );
    this.generation++;
    this.invalidating = this.clear()
      .then(() => {
        throw this.error!;
      })
      .finally(() => {
        this.invalidating = null;
      });
    return this.invalidating;
  }

  private assertCurrent(generation: number) {
    if (this.closed || generation !== this.generation)
      throw (
        this.error ??
        new Error(this.closed ? "Context folder forgotten" : "Context folder changed; retry")
      );
  }

  async close(): Promise<void> {
    this.closed = true;
    await this.syncing?.catch(() => {});
    await this.clear();
    this.error = new Error("Context folder forgotten. Pick a folder to use context again.");
  }

  private async clear() {
    this.searchIndex.removeAll();
    await this.searchIndex.vacuum();
    this.files.clear();
    this.indexed.clear();
    this.chunks.clear();
    this.termFiles.clear();
    this.postings = this.indexChars = this.bytes = 0;
    this.nextId = 1;
  }

  async search(query: string, limit = 6): Promise<ContextHit[]> {
    await this.syncing;
    if (this.error) throw this.error;
    if (this.closed) throw new Error("Context folder forgotten");
    const generation = this.generation;
    const terms = [...new Set(words(query))];
    if (terms.length > CONTEXT_LIMITS.queryTerms)
      throw new Error(
        `Context search accepts at most ${CONTEXT_LIMITS.queryTerms} distinct query words. Shorten the query and retry; the complete index remains available.`,
      );
    const match = terms.join(" ");
    if (!match) return [];
    const rows = this.searchIndex
      .search(match)
      .slice(0, limit)
      .map(({ id, score }) => Object.assign({ score }, this.chunks.get(Number(id))!));

    const sources = new Map<string, Promise<string | null>>();
    const sourceOf = (row: IndexedChunk) => {
      let source = sources.get(row.path);
      if (!source) {
        source = this.readUnchanged(row.path);
        sources.set(row.path, source);
      }
      return source;
    };
    const hits = await Promise.all(
      rows.map(async (row) => {
        const source = await sourceOf(row);
        if (source === null) return [];
        const text = ` ${source.slice(row.start, row.end)}`.slice(1);
        return [{ path: row.path, heading: row.heading, text, score: row.score }];
      }),
    );
    this.assertCurrent(generation);
    return hits.flat();
  }

  async read(path: string): Promise<string> {
    await this.syncing;
    if (this.error) throw this.error;
    if (this.closed) throw new Error("Context folder forgotten");
    if (!this.files.has(path)) throw new Error(`${path} is not in the context folder`);
    const generation = this.generation;
    const text = await this.readUnchanged(path);
    this.assertCurrent(generation);
    if (text === null) throw new Error(`${path} changed; sync the context folder and retry`);
    return text;
  }

  /** Returns the file text only if it still matches the indexed version, so offsets stay valid. */
  private async readUnchanged(path: string) {
    const generation = this.generation;
    const row = this.indexed.get(path)!;
    try {
      this.workBudget.open(path);
      const current = await this.files.get(path)!.open();
      this.assertCurrent(generation);
      if (current.lastModified !== row.mtime || current.size !== row.size) return null;
      const text = await this.workBudget.read(current);
      this.assertCurrent(generation);
      return text;
    } catch (error) {
      this.assertCurrent(generation);
      return this.fail(error);
    }
  }

  private async list() {
    if (this.closed) throw new Error("Context folder forgotten");
    this.listedFiles = null;
    const all = await this.source.list();
    if (this.closed) throw new Error("Context folder forgotten");
    checkBudget("Folder files", all.length, FOLDER_LIMITS.entries);
    const listed = all.filter(isIndexable);
    this.listedFiles = listed.length;
    this.excludedFiles = all.length - listed.length;
    const oversized = listed.filter((file) => file.size > CONTEXT_LIMITS.fileBytes);
    if (oversized.length)
      throw new Error(
        `${oversized.length} file(s) exceed 1,000,000 bytes each (${oversized
          .slice(0, 3)
          .map((f) => f.path)
          .join(", ")})`,
      );
    const bytes = listed.reduce((sum, file) => sum + file.size, 0);
    checkBudget("Source bytes", bytes, CONTEXT_LIMITS.sourceBytes);
    return { listed, bytes };
  }

  private async syncNow(generation: number) {
    const { listed, bytes } = await this.list();
    this.assertCurrent(generation);
    const present = new Set(listed.map((f) => f.path));
    const changed = listed.filter((f) => {
      const row = this.indexed.get(f.path);
      return !row || row.mtime !== f.lastModified || row.size !== f.size;
    });
    const changedPaths = new Set(changed.map((file) => file.path));

    for (const path of this.indexed.keys()) {
      if (!present.has(path) || changedPaths.has(path)) this.forget(path);
    }
    // NOTE: reclaim old postings before admitting replacements, including sub-threshold edits.
    if (this.searchIndex.dirtCount)
      await this.searchIndex.vacuum({ batchSize: 1000, batchWait: 1 });
    for (const file of changed) {
      this.workBudget.open(file.path);
      // oxlint-disable-next-line no-await-in-loop
      const current = await file.open();
      if (current.size !== file.size || current.lastModified !== file.lastModified)
        throw new Error(`${file.path} changed while indexing; retry`);
      // oxlint-disable-next-line no-await-in-loop
      const text = await this.workBudget.read(current);
      this.assertCurrent(generation);
      this.index(file, text);
    }
    this.files = new Map(listed.map((f) => [f.path, f]));
    this.bytes = bytes;
  }

  private forget(path: string) {
    const file = this.indexed.get(path)!;
    for (const id of file.chunks) {
      this.searchIndex.discard(id);
      this.chunks.delete(id);
    }
    this.postings -= file.postings;
    this.indexChars -= file.indexChars;
    for (const term of file.terms) {
      const remaining = this.termFiles.get(term)! - 1;
      if (remaining) this.termFiles.set(term, remaining);
      else this.termFiles.delete(term);
    }
    this.indexed.delete(path);
  }

  private index(file: SourceFile, source: string) {
    const chunks: number[] = [];
    const terms = new Set<string>();
    let postings = 0;
    let indexChars = 0;
    for (const chunk of chunksOf(source, 1500)) {
      checkBudget("Sections", this.chunks.size + 1, CONTEXT_LIMITS.chunks);
      const body = source.slice(chunk.start, chunk.end);
      const chars = chunk.heading.length + body.length + file.path.length;
      checkBudget("Expanded index characters", this.indexChars + chars, CONTEXT_LIMITS.indexChars);
      let count = 0;
      for (const field of [chunk.heading, body, file.path]) {
        const unique = new Set(words(field));
        count += unique.size;
        for (const raw of unique) {
          const term = normalizeTerm(raw);
          if (terms.has(term)) continue;
          terms.add(term);
          this.termFiles.set(term, (this.termFiles.get(term) ?? 0) + 1);
          checkBudget("Index vocabulary", this.termFiles.size, CONTEXT_LIMITS.terms);
        }
      }
      checkBudget("Term postings", this.postings + count, CONTEXT_LIMITS.postings);
      const id = this.nextId++;
      this.searchIndex.add({
        id,
        heading: chunk.heading,
        body,
        path: file.path,
      });
      this.postings += count;
      postings += count;
      this.indexChars += chars;
      indexChars += chars;
      this.chunks.set(id, { ...chunk, path: file.path });
      chunks.push(id);
    }
    this.indexed.set(file.path, {
      mtime: file.lastModified,
      size: file.size,
      chunks,
      postings,
      indexChars,
      terms,
    });
  }
}
