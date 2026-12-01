import { resolve } from "node:path";

// NOTE: hash one file at a time; the server never materializes the corpus.
/* oxlint-disable no-await-in-loop */
const corpusRoot = ".cache/search-bench/github-docs/content";
const paths = [...new Bun.Glob("**/*.md").scanSync(corpusRoot)].toSorted();
const corpusHash = new Bun.CryptoHasher("sha256");
const manifest: { path: string; bytes: number; sha256: string }[] = [];
for (const path of paths) {
  const bytes = await Bun.file(`${corpusRoot}/${path}`).bytes();
  corpusHash.update(path).update("\0").update(bytes).update("\0");
  manifest.push({
    path,
    bytes: bytes.length,
    sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex"),
  });
}
const corpus = {
  files: manifest,
  bytes: manifest.reduce((sum, f) => sum + f.bytes, 0),
  sha256: corpusHash.digest("hex"),
};
if (corpus.sha256 !== "2c00672f19a62480570362db281a2716f2ff7dec84aade1e75865b6072cd3790")
  throw Error("Wrong pinned corpus");
const result = await Bun.build({
  entrypoints: ["scripts/search-memory-page.ts"],
  target: "browser",
  outdir: ".cache/context-memory",
  plugins: process.env.MEMORY_BASELINE
    ? [
        {
          name: "baseline-core",
          setup(build) {
            build.onResolve({ filter: /src\/core\/(context|files)$/ }, (args) => ({
              path: resolve(`.cache/context-memory/baseline/${args.path.split("/").at(-1)}.ts`),
            }));
          },
        },
      ]
    : [],
});
if (!result.success) throw new AggregateError(result.logs, "memory harness build failed");
Bun.serve({
  port: 3003,
  routes: {
    "/": () => new Response("Context memory harness", { headers: { "Content-Type": "text/html" } }),
    "/core.js": () =>
      new Response(Bun.file(".cache/context-memory/search-memory-page.js"), {
        headers: { "Content-Type": "application/javascript" },
      }),
    "/app.html": () =>
      new Response(Bun.file(".cache/context-memory/app.html"), {
        headers: { "Content-Type": "text/html" },
      }),
    "/manifest.json": () => Response.json(corpus),
  },
  fetch(request) {
    const file = Number(new URL(request.url).searchParams.get("file"));
    if (!Number.isInteger(file) || !manifest[file])
      return new Response("Not found", { status: 404 });
    return new Response(Bun.file(`${corpusRoot}/${manifest[file].path}`));
  },
});
console.log(
  JSON.stringify({ port: 3003, files: paths.length, bytes: corpus.bytes, sha256: corpus.sha256 }),
);
