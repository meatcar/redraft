import { describe, expect, test } from "bun:test";

import { ContextIndex, chunkMarkdown } from "./context";
import {
  ContextWorkBudget,
  directorySource,
  snapshotSource,
  type DirectoryEntry,
  type FileSource,
} from "./files";

async function rejection(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return "resolved";
}

/** An editable folder; every write gets a newer timestamp, like a real file system. */
function folder(initial: Record<string, string>) {
  const files = new Map<string, File>();
  let clock = 1;
  const write = (path: string, text: string) =>
    files.set(path, new File([text], path, { lastModified: clock++ }));
  for (const [path, text] of Object.entries(initial)) write(path, text);
  const source: FileSource = {
    name: "notes",
    workBudget: new ContextWorkBudget(),
    list: async () =>
      [...files].map(([path, file]) => ({
        path,
        lastModified: file.lastModified,
        size: file.size,
        open: async () => files.get(path) ?? Promise.reject(new Error(`${path} is gone`)),
      })),
  };
  return { source, write, remove: (path: string) => files.delete(path) };
}

const corpus = () =>
  folder({
    "brand/voice.md":
      "# Voice\n\nWe write plainly.\n\n## Banned words\n\nNever say synergy or leverage.\n",
    "product/pricing.md": "# Pricing\n\nThe starter plan costs 12 dollars.\n",
    "readme.txt": "General notes about the zeppelin project.\n",
    "image.png": "synergy synergy synergy",
    "node_modules/pkg/doc.md": "synergy synergy synergy",
  });

const textsOf = (source: string, maxChars?: number) =>
  chunkMarkdown(source, maxChars).map((c) => source.slice(c.start, c.end));

describe("chunkMarkdown", () => {
  test("splits on headings and carries the heading trail", () => {
    const source = "# A\n\nalpha\n\n## B\n\nbeta\n\n# C\n\ngamma\n";
    const chunks = chunkMarkdown(source);
    expect(chunks.map((c) => [c.heading, source.slice(c.start, c.end)])).toEqual([
      ["A", "# A\n\nalpha"],
      ["A > B", "## B\n\nbeta"],
      ["C", "# C\n\ngamma"],
    ]);
  });

  test("ignores heading-like lines inside code fences", () => {
    const chunks = chunkMarkdown("# Real\n\n```sh\n# not a heading\n```\n");
    expect(chunks).toHaveLength(1);
    expect(chunks[0]?.heading).toBe("Real");
  });

  test("splits oversized sections on paragraph boundaries", () => {
    const paragraph = "word ".repeat(100).trim();
    const source = `# Long\n\n${[paragraph, paragraph, paragraph].join("\n\n\n")}`;
    const chunks = chunkMarkdown(source, 600);
    expect(chunks.length).toBeGreaterThan(1);
    for (const chunk of chunks) {
      expect(chunk.heading).toBe("Long");
      expect(chunk.end - chunk.start).toBeLessThanOrEqual(600);
    }
    expect(textsOf(source, 600).join("").replaceAll(/\s/g, "")).toBe(source.replaceAll(/\s/g, ""));
  });
});

describe("ContextIndex", () => {
  for (const operation of ["read", "search"] as const) {
    for (const stage of ["open", "text"] as const) {
      test.each([
        ["invalidated", "resolve"],
        ["forgotten", "resolve"],
        ["forgotten", "reject"],
        ["recovered", "resolve"],
        ["recovered", "reject"],
      ] as const)(`${operation} pending ${stage}: %s index, late %s`, async (state, outcome) => {
        const pending = Promise.withResolvers<void>();
        const entered = Promise.withResolvers<void>();
        let paused = false;
        let file = new File(["narwhal"], "a.md", { lastModified: 1 });
        const text = file.text.bind(file);
        file.text = async () => {
          if (paused && stage === "text") {
            entered.resolve();
            await pending.promise;
          }
          return text();
        };
        const source: FileSource = {
          name: "notes",
          workBudget: new ContextWorkBudget(),
          list: async () => [
            {
              path: "a.md",
              size: file.size,
              lastModified: file.lastModified,
              open: async () => {
                const current = file;
                if (paused && stage === "open") {
                  entered.resolve();
                  await pending.promise;
                }
                return current;
              },
            },
          ],
        };
        const index = await ContextIndex.open(source);
        paused = true;
        const reading = rejection(
          operation === "read" ? index.read("a.md") : index.search("narwhal"),
        );
        await entered.promise;
        if (state === "forgotten") await index.close();
        else {
          file = new File([" ".repeat(1_000_001)], "a.md", { lastModified: 2 });
          expect(await rejection(index.sync())).toMatch(/1 file.*1,000,000/);
          if (state === "recovered") {
            paused = false;
            file = new File(["wombat"], "a.md", { lastModified: 3 });
            await index.sync();
          }
        }
        const before = index.status;
        if (outcome === "resolve") pending.resolve();
        else pending.reject(new Error("late I/O failure"));
        expect(await reading).toMatch(
          state === "invalidated"
            ? /1 file.*1,000,000/
            : state === "forgotten"
              ? /forgotten/
              : /changed/,
        );
        expect(index.status).toEqual(before);
        if (state === "recovered") {
          expect(index.status.error).toBeNull();
          expect(await index.read("a.md")).toBe("wombat");
          expect((await index.search("wombat")).map((hit) => hit.path)).toEqual(["a.md"]);
          expect(await index.search("narwhal")).toEqual([]);
        } else expect(index.status.files).toBe(0);
      });
    }
  }

  test("a failed read cannot let an overlapping refresh report a partial index as complete", async () => {
    const a = new File(["narwhal"], "a.md", { lastModified: 1 });
    let b = new File(["old"], "b.md", { lastModified: 1 });
    const pendingA = Promise.withResolvers<File>();
    const pendingB = Promise.withResolvers<File>();
    const enteredA = Promise.withResolvers<void>();
    const enteredB = Promise.withResolvers<void>();
    let pause = false;
    const source: FileSource = {
      name: "notes",
      workBudget: new ContextWorkBudget(),
      list: async () =>
        [a, b].map((file) => ({
          path: file.name,
          size: file.size,
          lastModified: file.lastModified,
          open: async () => {
            if (!pause) return file;
            if (file === a) {
              enteredA.resolve();
              return pendingA.promise;
            }
            enteredB.resolve();
            return pendingB.promise;
          },
        })),
    };
    const index = await ContextIndex.open(source);
    pause = true;
    const reading = index.read("a.md").catch(String);
    await enteredA.promise;
    b = new File(["wombat"], "b.md", { lastModified: 2 });
    const syncing = index.sync().catch(String);
    await enteredB.promise;
    pendingA.reject(new Error("permission lost"));
    expect(await reading).toMatch(/permission lost/);
    pendingB.resolve(b);
    expect(await syncing).toMatch(/permission lost/);
    expect(index.status.files).toBe(0);
    expect(await rejection(index.search("narwhal"))).toMatch(/permission lost/);
    pause = false;
    await index.sync();
    expect(index.status.files).toBe(2);
    expect((await index.search("narwhal"))[0]?.path).toBe("a.md");
    expect((await index.search("wombat"))[0]?.path).toBe("b.md");
  });

  test("empty-file reads cannot bypass filesystem work limits", async () => {
    const file = new File([], "empty.md");
    Object.defineProperty(file, "webkitRelativePath", { value: "folder/empty.md" });
    const index = await ContextIndex.open(snapshotSource([file], new ContextWorkBudget()));
    for (let i = 0; i < 99997; i++) {
      // oxlint-disable-next-line no-await-in-loop
      await index.read("empty.md");
    }
    expect(await rejection(index.read("empty.md"))).toMatch(
      /filesystem-credit.*100,001.*100,000.*Reload/,
    );
    expect(index.status.files).toBe(0);
  });

  test("read work is bounded across reads, forgetting, and new folder selections", async () => {
    const file = new File(["narwhal ".padEnd(524288, " ")], "notes.md");
    Object.defineProperty(file, "webkitRelativePath", { value: "folder/notes.md" });
    const workBudget = new ContextWorkBudget();
    const source = snapshotSource([file], workBudget);
    const index = await ContextIndex.open(source);
    // NOTE: indexing plus 255 reads is exactly 128 MiB.
    for (let i = 0; i < 255; i++) {
      // oxlint-disable-next-line no-await-in-loop
      expect((await index.read("notes.md")).length).toBe(524288);
    }
    expect(await rejection(index.read("notes.md"))).toMatch(
      /read-byte.*134,742,016.*134,217,728.*Reload/,
    );
    expect(index.status.files).toBe(0);
    expect(await rejection(index.search("narwhal"))).toMatch(/read-byte/);
    await index.close();
    expect(await rejection(ContextIndex.open(snapshotSource([file], workBudget)))).toMatch(
      /read-byte/,
    );
  });

  test("scan work survives forgetting and reselection, with equality admitted", async () => {
    const workBudget = new ContextWorkBudget();
    const empty = new File([], "image.png");
    const root: DirectoryEntry = {
      kind: "directory",
      name: "images",
      values: async function* () {
        for (let i = 0; i < 4999; i++)
          yield { kind: "file" as const, name: `${i}.png`, getFile: async () => empty };
      },
    };
    let index = await ContextIndex.open(directorySource(root, workBudget));
    for (let i = 1; i < 20; i++) {
      // oxlint-disable-next-line no-await-in-loop
      await index.close();
      // oxlint-disable-next-line no-await-in-loop
      index = await ContextIndex.open(directorySource(root, workBudget));
    }
    expect(index.status.excludedFiles).toBe(4999);
    expect(await rejection(index.sync())).toMatch(/filesystem-credit.*100,001.*100,000.*Reload/);
    expect(index.status.files).toBe(0);
    expect(await rejection(index.search("anything"))).toMatch(/filesystem-credit/);
    await index.close();
    expect(await rejection(ContextIndex.open(directorySource(root, workBudget)))).toMatch(
      /filesystem-credit/,
    );
  });

  test("indexes only text files and finds content by relevance", async () => {
    const index = await ContextIndex.open(corpus().source);
    expect(index.status).toEqual({
      name: "notes",
      files: 3,
      chunks: 4,
      bytes: 164,
      excludedFiles: 2,
      ignoredDirectories: 0,
      error: null,
      syncing: false,
    });

    const hits = await index.search("which words are banned");
    expect(hits[0]?.path).toBe("brand/voice.md");
    expect(hits[0]?.heading).toBe("Voice > Banned words");
    expect(hits[0]?.text).toBe("## Banned words\n\nNever say synergy or leverage.");
  });

  test("matches longer words by prefix and short words exactly", async () => {
    const index = await ContextIndex.open(corpus().source);
    expect((await index.search("zeppel"))[0]?.path).toBe("readme.txt");
    expect(await index.search("sta")).toEqual([]);
  });

  test("accepts sixteen distinct query words and rejects excess words without losing the index", async () => {
    const index = await ContextIndex.open(folder({ "a.md": "narwhal", "b.md": "wombat" }).source);
    const query = [...Array.from({ length: 15 }, (_, i) => `missing${i}`), "narwhal"].join(" ");
    expect((await index.search(query)).map((hit) => hit.path)).toEqual(["a.md"]);
    expect(await rejection(index.search(`${query} wombat`))).toMatch(/16 distinct query words/);
    expect(index.status.files).toBe(2);
    expect((await index.search("wombat"))[0]?.path).toBe("b.md");
  });

  test("treats queries as words, folds accents, and matches any term without fuzzy matches", async () => {
    const notes = folder({
      "cafe.md": "# Café\n\nA résumé about the zeppelin.\n",
      "other.md": "# Other\n\nA wombat lives here.\n",
      "decomposed.md": "# Résumé\n\nThe nai\u0308ve author.\n",
    });
    const index = await ContextIndex.open(notes.source);
    expect((await index.search('CAFE + "resume"'))[0]?.path).toBe("cafe.md");
    expect((await index.search("naive"))[0]?.path).toBe("decomposed.md");
    expect((await index.search("missing zeppel"))[0]?.path).toBe("cafe.md");
    expect(await index.search("zepplin")).toEqual([]);
    expect(await index.search("* + : ()")).toEqual([]);
    const hits = await index.search("zeppelin wombat", 1);
    expect(hits).toHaveLength(1);
    expect(hits[0]!.score).toBeGreaterThan(0);
  });

  test("keeps non-Latin diacritics distinct", async () => {
    const index = await ContextIndex.open(
      folder({
        "accented.md": "άλφα й ё",
        "plain.md": "αλφα и е",
      }).source,
    );
    expect((await index.search("άλφα")).map(({ path }) => path)).toEqual(["accented.md"]);
    expect((await index.search("и")).map(({ path }) => path)).toEqual(["plain.md"]);
  });

  test("reads indexed files only", async () => {
    const notes = corpus();
    const index = await ContextIndex.open(notes.source);
    expect(await index.read("product/pricing.md")).toContain("12 dollars");
    expect(await rejection(index.read("image.png"))).toMatch(/not in the context/);
    expect(await rejection(index.read("node_modules/pkg/doc.md"))).toMatch(/not in the context/);
    notes.remove("product/pricing.md");
    expect(await rejection(index.read("product/pricing.md"))).toMatch(/gone/);
    expect(index.status.files).toBe(0);
  });

  test("follows added, edited, and deleted files", async () => {
    const notes = corpus();
    const index = await ContextIndex.open(notes.source);

    notes.write("new.md", "# Fresh\n\n## Facts\n\nA brand new quokka fact.\n");
    await index.sync();
    expect((await index.search("quokka"))[0]?.text).toContain("quokka fact");
    expect(index.status.chunks).toBe(6);

    notes.write("new.md", "# Fresh\n\nNow about a wombat, with a longer body than before.\n");
    await index.sync();
    expect(await index.search("quokka")).toEqual([]);
    expect((await index.search("wombat"))[0]?.text).toContain("about a wombat");
    expect(index.status.chunks).toBe(5);

    notes.remove("new.md");
    await index.sync();
    expect(await index.search("wombat")).toEqual([]);
    expect(index.status.files).toBe(3);
    expect(index.status.chunks).toBe(4);
    await index.close();
    expect(index.status.files).toBe(0);
    expect(await rejection(index.search("synergy"))).toMatch(/forgotten/);
  });

  test("drops hits from files edited since the last sync", async () => {
    const notes = corpus();
    notes.write("drift.md", "# Drift\n\nThe narwhal paragraph.\n");
    const index = await ContextIndex.open(notes.source);
    notes.write("drift.md", "# Drift\n\nShifted text, the narwhal moved further along.\n");
    expect(await index.search("narwhal")).toEqual([]);
    await index.sync();
    expect((await index.search("narwhal"))[0]?.text).toContain("moved");
  });

  test("rejects oversized files rather than quietly indexing the rest", async () => {
    const notes = folder({ "ok.md": "narwhal", "large.md": " ".repeat(1_000_001) });
    expect(await rejection(ContextIndex.open(notes.source))).toMatch(/1 file.*1,000,000/);
    notes.write("large.md", " ".repeat(1_000_000));
    const index = await ContextIndex.open(notes.source);
    expect(index.status.files).toBe(2);
    expect((await index.search("narwhal"))[0]?.path).toBe("ok.md");
  });

  test("enforces the total byte boundary before reading bodies and recovers after failure", async () => {
    const notes = folder({ "canary.md": "narwhal" });
    const index = await ContextIndex.open(notes.source);
    for (let i = 0; i < 25; i++) notes.write(`${i}.md`, " ".repeat(1_000_000));
    notes.write("edge.md", " ".repeat(165_817));
    await index.sync();
    expect(index.status.files).toBe(27);
    notes.write("edge.md", " ".repeat(165_818));
    expect(await rejection(index.sync())).toMatch(/25,165,825.*25,165,824/);
    expect(index.status.files).toBe(0);
    expect(await rejection(index.search("narwhal"))).toMatch(/25,165,824/);
    expect(await rejection(index.read("canary.md"))).toMatch(/25,165,824/);
    notes.remove("edge.md");
    await index.sync();
    expect((await index.search("narwhal"))[0]?.path).toBe("canary.md");
  });

  test("rejects excessive vocabulary and leaves no searchable partial index", async () => {
    const notes = folder({ "ok.md": "narwhal" });
    const index = await ContextIndex.open(notes.source);
    notes.write("dense.md", Array.from({ length: 110_000 }, (_, i) => `t${i}`).join(" "));
    expect(await rejection(index.sync())).toMatch(/vocabulary/);
    expect(index.status.files).toBe(0);
    expect(await rejection(index.search("narwhal"))).toMatch(/vocabulary/);
    notes.remove("dense.md");
    await index.sync();
    expect((await index.search("narwhal"))[0]?.path).toBe("ok.md");
  });
});

type Tree = { [name: string]: string | Tree };

/** Just enough of FileSystemDirectoryHandle for the walk. */
function fakeDir(name: string, tree: Tree): DirectoryEntry {
  const entries = Object.entries(tree).map(([entry, value]) =>
    typeof value === "string"
      ? {
          kind: "file" as const,
          name: entry,
          getFile: async () => new File([value], entry, { lastModified: 1 }),
        }
      : fakeDir(entry, value),
  );
  return {
    kind: "directory",
    name,
    values: async function* () {
      yield* entries;
    },
  };
}

const uploaded = (path: string) =>
  Object.defineProperty(new File(["x"], path.split("/").at(-1)!), "webkitRelativePath", {
    value: path,
  });

describe("folder sources", () => {
  test("a picked directory lists nested files relative to it, skipping ignored folders", async () => {
    const root = fakeDir("notes", {
      "a.md": "a",
      sub: { "b.md": "bb", deeper: { "c.txt": "ccc" } },
      node_modules: { "x.md": "x" },
      ".git": { HEAD: "ref" },
    });
    const source = directorySource(root);
    const files = (await source.list()).toSorted((a, b) => a.path.localeCompare(b.path));
    expect(source.name).toBe("notes");
    expect(files.map((f) => [f.path, f.size])).toEqual([
      ["a.md", 1],
      ["sub/b.md", 2],
      ["sub/deeper/c.txt", 3],
    ]);
    expect(await (await files.find((f) => f.path === "sub/b.md")!.open()).text()).toBe("bb");
  });

  test("an uploaded folder strips the folder name from paths", async () => {
    const source = snapshotSource([uploaded("notes/a.md"), uploaded("notes/sub/b.md")]);
    expect(source.name).toBe("notes");
    expect((await source.list()).map((f) => f.path)).toEqual(["a.md", "sub/b.md"]);
  });

  test("stops directory enumeration at the metadata limit", async () => {
    const root: DirectoryEntry = {
      kind: "directory",
      name: "many",
      values: async function* () {
        for (let i = 0; i < 6_001; i++)
          yield {
            kind: "file" as const,
            name: `${i}.png`,
            getFile: async () => new File([], `${i}.png`),
          };
      },
    };
    expect(await rejection(directorySource(root).list())).toMatch(/6,001.*6,000/);
  });
});
