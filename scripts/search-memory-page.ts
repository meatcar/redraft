import { ContextIndex } from "../src/core/context";
import { directorySource } from "../src/core/files";

// NOTE: fixture writes and sync phases are serial to bound the harness's own memory.
/* oxlint-disable no-await-in-loop */
export let index: ContextIndex | null = null;
export let reads = 0;
const originalText: (this: File) => Promise<string> = Reflect.get(File.prototype, "text");
File.prototype.text = function () {
  reads++;
  return originalText.call(this);
};

export async function root() {
  return (await navigator.storage.getDirectory()).getDirectoryHandle("memory", { create: true });
}

export async function clear() {
  await index?.close?.();
  index = null;
  const storage = await navigator.storage.getDirectory();
  await storage.removeEntry("memory", { recursive: true }).catch(() => {});
  reads = 0;
}

function uniqueBody(bytes: number, file: number, revision: number) {
  let text = `canary${file}revision${revision} `;
  for (let i = 0; text.length < bytes; i++) text += `t${file}r${revision}n${i} `;
  return text;
}

function body(kind: string, bytes: number, file: number, revision: number) {
  let text = `canary${file}revision${revision} `;
  if (kind === "unique") text = uniqueBody(bytes, file, revision);
  else if (kind === "headings") {
    text += `\n# ${"h".repeat(500000)}\n\n`;
    text += "## Section\n\nbody\n\n".repeat(Math.ceil(bytes / 18));
  } else {
    const fragment =
      kind === "unicode"
        ? "Café naïve άλφα й שלום 中文 日本語 😀\n\n"
        : "The support plan costs 12 dollars. Write plainly and keep the user's facts.\n\n";
    text += fragment.repeat(Math.ceil(bytes / fragment.length));
  }
  // NOTE: fixtures have exact byte sizes even for multi-byte UTF-8 text.
  const encoded = new TextEncoder().encode(text);
  return encoded.slice(0, bytes);
}

export async function seed(count: number, bytes: number, kind = "prose", revision = 0) {
  const dir = await root();
  for (let file = 0; file < count; file++) {
    const handle = await dir.getFileHandle(`note-${file}.md`, { create: true });
    const writer = await handle.createWritable();
    await writer.write(
      body(
        kind === "mixed" ? ["prose", "unicode", "unique"][file % 3]! : kind,
        bytes,
        file,
        revision,
      ),
    );
    await writer.close();
  }
  return { count, bytes: count * bytes, kind, revision };
}

export async function open() {
  reads = 0;
  try {
    index = await ContextIndex.open(directorySource(await root()));
    return { status: index.status, reads };
  } catch (error) {
    return { error: String(error), reads };
  }
}

export async function sync() {
  reads = 0;
  try {
    await index!.sync();
    return { status: index!.status, reads };
  } catch (error) {
    return { error: String(error), reads };
  }
}

export async function probe(query: string) {
  try {
    return { hits: await index!.search(query), status: index!.status };
  } catch (error) {
    return { error: String(error), status: index!.status };
  }
}

export async function remove(count: number) {
  const dir = await root();
  for (let file = 0; file < count; file++) await dir.removeEntry(`note-${file}.md`);
}

export async function seedReal() {
  const manifest = await (await fetch("/manifest.json")).json();
  let bytes = 0;
  for (let i = 0; i < manifest.files.length; i++) {
    const file = manifest.files[i];
    const data = await (await fetch(`/fixture?file=${i}`)).arrayBuffer();
    await write(file.path, data);
    const stored = await (await (await fileHandle(file.path)).getFile()).arrayBuffer();
    const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", stored))]
      .map((x) => x.toString(16).padStart(2, "0"))
      .join("");
    if (hash !== file.sha256 || stored.byteLength !== file.bytes)
      throw Error(`Fixture mismatch: ${file.path}`);
    bytes += stored.byteLength;
  }
  return {
    files: manifest.files.length,
    bytes,
    sha256: manifest.sha256,
    everyOpfsFileVerified: true,
  };
}

export async function enumerate() {
  return (await directorySource(await root()).list()).length;
}

export async function seedScanBoundary() {
  for (let i = 0; i < 4999; i++) await write(`${i}.png`, "");
  return { entries: 4999, rootCredits: 1 };
}

export function stats() {
  if (!index) return null;
  const engine = Reflect.get(index, "searchIndex");
  return {
    status: index.status,
    reads,
    terms: engine.termCount,
    dirt: engine.dirtCount,
    storedFields: Reflect.get(engine, "_storedFields").size,
    postings: Reflect.get(index, "postings"),
    indexChars: Reflect.get(index, "indexChars"),
  };
}

export async function coverage() {
  const manifest = await (await fetch("/manifest.json")).json();
  const indexed: Map<string, { size: number }> = Reflect.get(index!, "indexed");
  const missing = manifest.files.filter(
    (file: { path: string; bytes: number }) => indexed.get(file.path)?.size !== file.bytes,
  );
  return {
    expectedFiles: manifest.files.length,
    expectedBytes: manifest.bytes,
    missing: missing.map((file: { path: string }) => file.path),
    ...stats(),
  };
}

export async function empty() {
  const dir = await root();
  for await (const entry of dir.values()) await dir.removeEntry(entry.name, { recursive: true });
}

async function fileHandle(path: string) {
  const parts = path.split("/");
  let dir = await root();
  for (const part of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(part, { create: true });
  return dir.getFileHandle(parts.at(-1)!, { create: true });
}

async function write(path: string, text: string | ArrayBuffer) {
  const writer = await (await fileHandle(path)).createWritable();
  await writer.write(text);
  await writer.close();
}

async function padBytes(bytes: number) {
  const count = Math.floor(bytes / 1_000_000);
  for (let i = 0; i < count; i++) await write(`padding-${i}.md`, " ".repeat(1_000_000));
  await write("padding-edge.md", " ".repeat(bytes % 1_000_000));
  return count + 1;
}

async function seedCombined() {
  let bytes = 0;
  for (let file = 0; file < 10; file++) {
    let text = `# ${"h".repeat(580)}\n`;
    for (let row = 0; row < 3999; row++) {
      const id = file * 3999 + row;
      const uniqueCount = 2 + Number(id % 2 === 0);
      const words = Array.from({ length: 50 }, (_, i) =>
        i < uniqueCount && id < 39940 ? `u${id * 3 + i}x` : `a${i}`,
      );
      text += `## s\n${words.join(" ")}\n`;
    }
    await write(`p${file}.md`, text);
    bytes += text.length;
  }
  for (let i = 10 + (await padBytes(25_165_824 - bytes)); i < 6000; i++)
    await write(`${String(i).padStart(96, "0")}.png`, "");
}

async function exceedCombined() {
  const text = await (await (await fileHandle("p0.md")).getFile()).text();
  let at = 0;
  const changed = text.replaceAll("a3 ", (term) => (at++ < 511 ? `${term}extra ` : term));
  await write("p0.md", changed);
  const padding = await (await (await fileHandle("padding-edge.md")).getFile()).text();
  await write("padding-edge.md", padding.slice(changed.length - text.length));
}

const boundaryWriters: Record<string, (over: boolean) => Promise<void>> = {
  bytes: async (over) => {
    await padBytes(25_165_824 + Number(over));
  },
  file: async (over) => {
    await write("max.md", "x".repeat(1_000_000 + Number(over)));
  },
  vocabulary: async (over) => {
    let text = "";
    for (let i = 0; i < 99998 + Number(over); i++) text += `t${String(i).padStart(8, "0")} `;
    await write("v.md", text);
  },
  chunks: async (over) => {
    await write("c.md", "# h\nx\n".repeat(40000 + Number(over)));
  },
  postings: async (over) => {
    const section = `# h\n${Array.from({ length: 51 }, (_, i) => `a${i}`).join(" ")}\n`;
    if (!over) for (let i = 1; i < 10; i++) await write(`p${i}.md`, section.repeat(4000));
    await write(
      "p0.md",
      (over ? section.replace("a0", "a0 extra") : section) + section.repeat(3999),
    );
  },
  combined: async (over) => {
    if (over) await exceedCombined();
    else await seedCombined();
  },
  expanded: async (over) => {
    const first = 2006;
    const each = 1014;
    const count = Math.floor((33554432 - first) / each);
    const pad = 33554432 - first - count * each + Number(over);
    await write(
      "e.md",
      `# ${"h".repeat(1000)}\n\n## s\n${"x".repeat(1 + pad)}\n${"## s\nx\n".repeat(count - 1)}`,
    );
  },
  entries: async (over) => {
    if (!over) for (let i = 0; i < 6000; i++) await write(`${String(i).padStart(6, "0")}.png`, "");
    else await write("extra.png", "");
  },
  paths: async (over) => {
    if (!over) for (let i = 0; i < 6000; i++) await write(`${String(i).padStart(96, "0")}.png`, "");
    else {
      await (await root()).removeEntry(`${"0".repeat(96)}.png`);
      await write(`${"0".repeat(97)}.png`, "");
    }
  },
  path: async (over) => {
    const prefix = `${"p".repeat(250)}/`.repeat(8);
    if (over)
      await (async () => {
        let dir = await root();
        for (const part of prefix.split("/").filter(Boolean))
          dir = await dir.getDirectoryHandle(part);
        await dir.removeEntry(`${"f".repeat(37)}.md`);
      })();
    await write(`${prefix}${"f".repeat(37 + Number(over))}.md`, "sentinel");
  },
};

export async function boundary(kind: string, over = false) {
  if (!over) await clear();
  const writer = boundaryWriters[kind];
  if (!writer) throw Error(`Unknown boundary: ${kind}`);
  await writer(over);
  return { kind, over };
}
