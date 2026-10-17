<div align="center">

# Redraft

**Select a sentence, press <kbd>Ctrl</kbd>+<kbd>Space</kbd>, get three better ones.**

An AI rewriting editor that runs entirely in your browser. Bring your own model, point it at
your notes, and keep your words off everyone's server but the model's.

[![CI](https://github.com/meatcar/redraft/actions/workflows/ci.yml/badge.svg)](https://github.com/meatcar/redraft/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/meatcar/redraft)](https://github.com/meatcar/redraft/releases/latest)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue)](LICENSE)

[**Try it now**](https://meatcar.github.io/redraft/) ·
[Download](https://github.com/meatcar/redraft/releases/latest) ·
[How it works](#how-it-works)

![Redraft rewriting a sentence with three suggestions, steered by a prompt and a folder of notes](docs/screenshot.png)

<img src="docs/screenshot-mobile.png" alt="Redraft in a narrow viewport, suggestions under the document" width="300">

</div>

## Features

- **Three rewrites on demand.** Select any span and press <kbd>Ctrl</kbd>+<kbd>Space</kbd>
  (also on macOS).
- **Preview in place.** <kbd>Tab</kbd> / <kbd>Shift</kbd>+<kbd>Tab</kbd> or <kbd>Alt</kbd>+<kbd>1</kbd>–<kbd>3</kbd>
  (<kbd>Ctrl</kbd> on macOS) swaps each rewrite into the document; <kbd>Enter</kbd> keeps it as one undo step,
  <kbd>Esc</kbd> restores the original. Every shortcut also has a button, so it all works by touch.
- **Steer every suggestion.** Type "punchier", "for a board audience", or "follow the style
  guide" in the box at the bottom.
- **Ground it in your notes.** Fully index eligible text files in a local folder, within
  explicit memory-safety budgets. The model retrieves bounded sections only when needed
  and shows which files it consulted. Rejected folders are never used as partial context.
- **Bring your own model.** OpenRouter, OpenAI, or any OpenAI-compatible endpoint. Models are
  discovered from the endpoint; keys are stored per endpoint in your browser.
- **Client-side only.** Your document, notes, and key go straight from your browser to the
  model. There is no Redraft backend.
- **One verifiable file.** Each release is a single 2 MB HTML file with a GitHub build
  provenance attestation. Clean rebuilds must match byte for byte before publication. Open it
  from disk, offline from everything but your model.
- **Works on your phone.** Select with the usual handles and tap **Suggest**; rewrites slide
  up under the document.
- **Markdown editor with Vim mode**, built on CodeMirror 6.

## Quick start

1. Open **[meatcar.github.io/redraft](https://meatcar.github.io/redraft/)**, or download
   `redraft.html` from the [latest release](https://github.com/meatcar/redraft/releases/latest)
   and open it.
2. Click **Connect a model**, pick a provider, paste its API key, and choose a model.
3. Paste or open a markdown document, select some text, and press <kbd>Ctrl</kbd>+<kbd>Space</kbd>
   (or tap **Suggest**).

Optional: open **Limits: 24 MiB + session** beside **Context folder**, then pick your notes.
Eligible files: `.md`, `.mdx`, `.markdown`, `.txt`, `.rst`, `.org`, `.adoc`.
The app admits at most **24 MiB total, 1,000,000 bytes per file, and 6,000 scanned entries**;
`.git`, `node_modules`, and other file types are excluded and counted. Dense content can
hit a structural index budget before the byte limit. A folder limit or read failure rejects the
whole index with a reason and remediation, rather than quietly omitting eligible files.
Each page also has **100,000 filesystem credits and 128 MiB cumulative file reads**, shared
across folders, refreshes, searches and tools. Exhaustion requires reloading and reselecting;
forgetting does not reset it. These conservative budgets limit browser-native growth as
well as the index. They are not a universal RAM/OOM guarantee on low-memory devices.
See [all limits, measurements, and reproduction](docs/context-memory.md).

## Privacy and verification

Redraft has no server of its own. Requests go from your browser to the endpoint you choose,
and settings live in `localStorage`. A custom endpoint must allow CORS from the page's origin.

**GitHub Pages is a shared origin:** other projects at `meatcar.github.io` can read Redraft's
saved documents and API keys. A `/redraft/` path or `redraft:` key prefix does not isolate them.
For sensitive work, use the verified download or self-host on a dedicated origin you trust.
Local-file storage and endpoint CORS support vary by browser; keys remain stored there too.

Every release is built by [GitHub Actions](.github/workflows/release.yml), independently
rebuilt on a separate runner, then attested. To verify a download and rebuild its tagged source:

```sh
tag=vX.Y.Z # choose a release that includes the reproducibility check
gh release download "$tag" --repo meatcar/redraft --pattern redraft.html --dir release
gh attestation verify release/redraft.html --repo meatcar/redraft \
  --signer-workflow meatcar/redraft/.github/workflows/release.yml \
  --source-ref "refs/tags/$tag" --deny-self-hosted-runners
# In a clone of this repo, with Nix on x86_64-linux:
git fetch origin tag "$tag"
bash scripts/reproduce.sh "$tag" release/redraft.html
```

GitHub Pages serves the same attested bytes: the latest release at `/redraft/` and each
release at `/redraft/<tag>/`. An attestation proves where the file came from, not what it
does; reproducibility connects those bytes to source, not to safety. The release CSP blocks
remote scripts and JavaScript eval, but is not an endpoint-only network firewall.
See [build verification and security limits](docs/security.md) for the exact guarantees,
CSP exceptions, and remaining work.

## How it works

```
Ctrl+Space ─▶ sync context index ─▶ model loop with tools ─▶ exactly 3 { text, rationale }
                                    │
                                    ├─ read_around_selection, search_document
                                    └─ search_context, read_context_file
```

- The first prompt holds only the selection and your steering. The model calls tools when it
  needs more, so short requests stay short.
- The context folder is indexed in memory with MiniSearch (BM25+), one file at a time.
  The index stores terms and offsets, not complete file bodies. Each request resyncs
  changed, added, and deleted files, reclaiming old postings before replacements.
- Complete indexing is not complete model reading: searches accept up to 16 distinct words
  (excess words produce an error) and return up to six 1,500-character sections; file reads
  return 8,000-character ranges with explicit continuation offsets.
  The model gets six steps, and its provider's context window and rate limits still apply.
- Chromium reads folders live with permission through the File System Access API. Other
  browsers select a local snapshot that must be picked again after edits; neither uploads
  the folder to Redraft. Reloading forgets the index. Arbitrarily large or larger-than-RAM
  indexes are not supported; low-memory devices may need smaller folders still.
- Any OpenAI-compatible endpoint that supports `response_format: json_schema` works.

## Development

Requires [Nix](https://nixos.org) (or Bun 1.3+ on your own).

```sh
nix develop            # or: direnv allow
bun install
bun run dev            # http://localhost:3000
bun run build:html     # dist/redraft.html
```

Checks:

```sh
bun test
bun run check          # tsc, oxlint, fallow, treefmt
nix flake check
```

`bun run start` serves the app with `NODE_ENV=production`; the only server setting is
`PORT` (see `.env.example`). Releases are cut by pushing a `v*` tag.

Built with React 19, CodeMirror 6, shadcn/ui, Tailwind 4, the Vercel AI SDK, and
MiniSearch. Contributors and agents: see [AGENTS.md](AGENTS.md).

## License

[Apache License 2.0](LICENSE). Attributions are in [NOTICE](NOTICE); the single-file build
ends with an HTML comment holding the license of every bundled package.
