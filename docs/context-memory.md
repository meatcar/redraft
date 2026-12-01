# Context folders: coverage, limits, and memory

Redraft can fully ingest and search a substantial folder, but **not an arbitrarily large
in-memory index**. It admits all eligible files or rejects the whole index. It does not
silently drop oversized eligible files, truncate their indexed text, or use a failed index
as partial context. Use a smaller curated folder if a budget is exceeded. Use a separate
disk-backed/out-of-core search system for data larger than RAM; this implementation is not one.

This audit starts from the pushed MiniSearch prototype
[`e0f7d61`](https://github.com/meatcar/redraft/commit/e0f7d618298bb0b3068f97db1a2027eab74ed9a6),
not the older local `main` or the independently changing `origin/main` UI.

## What “read in full” means

Every admitted eligible file is decoded with the browser's UTF-8 `File.text()` and all of
that text is passed through chunking and tokenization. Blank/whitespace-only files count
as processed even though they have no searchable terms. Invalid UTF-8 is decoded with
replacement characters; this is text search, not a lossless binary document store.
Markdown headings establish section trails; the other supported text formats use the same
chunker, not format-specific parsers. Ranking remains MiniSearch BM25+, OR, accent-folded
Latin words, no fuzzy matching, prefixes from four characters. It is not semantic search.

Full index coverage does **not** mean the model receives the entire folder. Tools retrieve
relevant excerpts. A source citation means consulted, not read exhaustively or verified.
No hosted model's judgment or context-window capacity is established by a local tool test.

## Limits and who sets them

All numeric app limits below are Redraft policy, not MiniSearch or browser guarantees.
The upfront **Limits: 24 MiB** disclosure lists them before selection. The completion state
reports fully processed files/sections and exclusions; expanded coverage reports bytes.
Folder-index failures remain visible with reasons and remediation, without a “Complete” label.

| Boundary                             |         Inclusive app limit | Reason / behavior beyond it                                                                                       |
| ------------------------------------ | --------------------------: | ----------------------------------------------------------------------------------------------------------------- |
| Eligible source bytes                |         25,165,824 (24 MiB) | Metadata preflight; rejects before any body reads                                                                 |
| One eligible file                    |             1,000,000 bytes | Bounds decoding/tokenization working set; oversized count and examples reject the folder                          |
| Scanned entries                      |                       6,000 | Bounds handle/metadata/native-browser growth; live directories and unsupported files count; snapshots count files |
| One relative path                    |          2,048 UTF-16 units | Bounds path/depth amplification                                                                                   |
| Total scanned paths                  |        600,000 UTF-16 units | Bounds retained metadata strings; includes directories                                                            |
| Indexed chunks                       |                      40,000 | Bounds document maps and broad-query result sets                                                                  |
| Normalized vocabulary                |               100,000 terms | Bounds dictionary/radix-tree growth                                                                               |
| Raw unique term-field-chunk postings |                   2,200,000 | Conservative posting count; normalization can merge entries                                                       |
| Expanded heading/body/path text      |     33,554,432 UTF-16 units | Bounds repeated heading/path amplification, not just source bytes                                                 |
| Per-page filesystem work             |             100,000 credits | Bounds cumulative scans and opens across every folder/index on the page; reload required on exhaustion            |
| Per-page decoded read work           | 134,217,728 (128 MiB) bytes | Counts every indexed, snippet and tool body read, including repeats; charged before decoding; reload required     |

A scan charges one credit for its root and each visited entry. A file open charges one
credit per relative-path component, before resolving handles, including empty/unchanged
files. This closes the zero-byte/tiny-read loophole in a byte-only work budget. Concurrent
scans reserve their maximum allowance; known unused credits are refunded. A failed scan
without a reliable count conservatively consumes its reservation. Forgetting, reselection,
deletion and index reclamation **do not refund page work**. Reload and reselect after
exhaustion; use a smaller scope for more refreshes. These are deliberately finite work
budgets, not promises of an unlimited number of submissions.

Only `.md`, `.mdx`, `.markdown`, `.txt`, `.rst`, `.org`, `.adoc` are eligible (case-insensitive).
Live scans do not traverse `.git` and `node_modules`; their directory count is reported,
but the unknown number/bytes of their contents is not fabricated. Other file types and
ignored snapshot paths are counted as exclusions. A scan stopped at a budget cannot know
the whole folder's size/count; its error reports the observed stopping point rather than
claiming complete enumeration. Split folders or choose a shallower/smaller scope to retry.

Entries are not just eligible files. The original MDN comparison fixture has 3,005 Markdown
files / 16,832,046 bytes but requires 3,004 directories: at least 6,009 scanned entries,
already above the 6,000-entry policy. The cached folder has 6,322 entries with other files.
This whole folder exceeds live-picker admission despite fitting the source-byte limit;
choose a smaller subtree. The GitHub Docs ingestion result is not evidence that every
similarly sized folder is admitted. No limit was raised merely to fit this second fixture.

The native directory picker needs a secure context, browser support, user activation, and
read permission. Permission revocation/read failures reject the index. Cancellation keeps
the current selection; picker/preflight rejection explicitly says when previous context
remains selected. A successfully selected replacement closes the old index before opening
the new one. The folder-input fallback is a local snapshot, not a server upload. Its browser
must enumerate a FileList before JavaScript can check the count: app preflight cannot bound
that native picker operation. A visible pre-selection warning recommends Chromium's live
picker for large folders. Completion describes the last successful scan, not a continuous
file watch. Re-pick snapshots after edits. Live refreshes detect changes by
size and modification time, not content hashes; edits preserving both can be missed.
Reloading forgets all index data.

The app does not persist or duplicate context into OPFS/IndexedDB/localStorage. OPFS is used
**only by the test harness** for real incremental browser files. Its disk quota, free space,
eviction, and supported APIs are browser constraints, not index capacity. Real live-folder
reads use the original files. Browser RAM limits, allocator overhead, other tabs and the
device's available memory remain outside app control. These are conservative admission
budgets, **not a hard browser-RAM quota or an OOM guarantee on every device**.

| Model-facing boundary                          | App policy / owner                                                                                                                           |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Context search                                 | At most 16 distinct query words; excess words reject the query without invalidating the complete index; up to 6 chunks of 1,500 UTF-16 units |
| Context file read                              | Up to 8,000 UTF-16 units per response; optional nonnegative offset, reported next offset/total or EOF; read errors are not paginated away    |
| Model loop                                     | 6 steps (rounds, not a universal cap on parallel tool calls); existing app-loop ceiling, not a measured memory bound                         |
| Document tools                                 | Around-selection: up to 6,000 units each side; document search: 5 excerpts up to 1,500 units                                                 |
| Steering                                       | 4,000 characters, validated by the app                                                                                                       |
| Model context, output, rate and account limits | External provider/model; varies by chosen endpoint, may reject requests                                                                      |

The search/read character limits apply to source excerpts. Heading/path metadata and
continuation/EOF markers add response text; these are not exact model-token ceilings.

The original 1 MB file, 32-word query, 6-result, 8,000-character read and 6-step settings were
existing defaults; no historical measured-capacity rationale was established for those
values. Their observable effects bound file decoding, query work, response size and loop
rounds, respectively; they are not universal capacity claims. The query ceiling is now 16:
repeated 32-word broad searches on the joint-limit index reached 900.6 MiB browser PSS
before the filesystem guard stopped work. The same control with 16 words completed ten
additional broad-search/refresh cycles, then safely rejected at 100,001 filesystem credits
(550.0 MiB renderer / 881.7 MiB browser PSS). Excess query words now produce an explicit
error instead of silently dropping words; index coverage is unaffected. The old read tool said “Read a
whole file” while returning only the first 8,000 characters plus a marker. It now explicitly
offers ranges and continuation. Six steps do not promise that an entire 1 MB file, let alone
a folder, will enter one model conversation. Parallel tool calls and accumulated model
messages, an arbitrarily large open editor document, provider responses, and other tabs are
not covered by the folder-index budgets. No “unlimited”/“no limit” claim was found in the
checked prototype UI, README, comparison report or MiniSearch README. Absence of an aggregate
cap was not evidence of unlimited support: MiniSearch's own README explicitly requires
that the indexed data fit process memory.

There is no fixed lifetime submission counter in the app without context. That absence is
not a promise of unlimited/free model calls, unlimited editor size, or RAM safety for all
other app data. With context, each suggestion rescans before the model loop, so even an
unchanged folder spends filesystem credits. Actual provider account/rate/context/output
limits remain external and cannot be inferred from a dependency's marketing.

## Safeguards and verified growth mechanisms

- Directory metadata and indexing bodies are read serially, with scan and source-byte preflight.
  The old batch size of 64 bounded concurrent reads, not accumulated index memory.
  Native directory metadata is scanned in a disposable inline worker; returned records
  contain paths/sizes/timestamps, not handles or bodies. Workers are terminated and blob
  URLs revoked. Fresh snippet/file opens resolve paths only when needed.
- Chunk production streams into admission checks. A small file with enormous repeated
  heading trails cannot construct an unbounded array of expanded headings before checking.
- Every added chunk is checked for sections, expanded characters, vocabulary and postings.
  Indexing decodes one file at a time; a default search can reread up to six files concurrently
  for snippets, each still subject to the per-file and page-work limits. MiniSearch stores
  no `storedFields` bodies.
- Term/heading strings are detached from V8 substring backing storage. In the controlled
  same-corpus run this reduced post-GC external/backing storage from about 18.9 MB to about
  56 KB, with identical file/chunk coverage. Snippet/tool ranges are detached as well.
- Changed/deleted IDs are discarded and **vacuumed before replacements**, even for edits
  below MiniSearch's automatic-vacuum thresholds. Counters and per-file term memberships
  are subtracted, so updates reclaim structural capacity. Page-work credits intentionally
  remain spent. There is one live index, not
  an old/new full-index rebuild pair. Concurrent sync calls share one promise.
- Any scan/read/admission failure clears maps, postings and vocabulary and blocks both
  search and reads until a complete successful retry (reload for spent page work). No partial fallback is used. Close
  waits for an active sync and clears it. Stale or grown files are not read as indexed snippets.
- A read failure during a concurrent refresh invalidates that refresh's generation. Recovery
  waits for invalidation to finish and indexes the complete folder again. A gated real-index
  regression reproduced the earlier race that could otherwise label a one-file remainder complete.
- Pending reads and searches check their generation after I/O and before returning results.
  Late completions reject after invalidation or forgetting; stale errors cannot clear a recovered index.

## Measured support envelope

Linux x86_64 orb, Chrome 155.0.8059.79, Bun 1.3.13; 2,079,354,880 physical RAM bytes
(1,983.0 MiB), no swap, 1,610,612,736-byte workload cgroup maximum (1,536 MiB).
Final trials leave Chrome's heap limit at its default (1,043,070,976 bytes reported by
`performance.memory.jsHeapSizeLimit`). Earlier diagnostic trials explicitly capped V8
old space at 384 MiB (reported total heap limit 387 MiB); those are retained but are not
the final support evidence. Neither setting is a renderer/browser RSS cap. The external watchdog
closes the test target at renderer RSS >700 MiB or whole-browser PSS >900 MiB to protect
the orb. Final cgroup OOM/OOM-kill counters remain zero; watchdog stops are not proven OOMs.

The sampler identifies the real renderer PID with a CDP trace marker. It samples `/proc`
RSS and PSS nominally every 25 ms, refreshing the browser-PID descendant tree every 250 ms.
Whole-browser PSS includes browser, renderer, utility and zygote descendants; summed RSS is
also retained but double-counts shared pages and is **not** total physical RAM. PSS and RSS
are OS measurements, not engine-only or net-heap subtraction. Post-GC CDP JS, embedder and
external/backing-store sizes are separate. Final sampling continues through phase-end GC;
GC is used to inspect retention, not forced between individual files. Shorter peaks and
new processes between refreshes can be missed. Process snapshots are not atomic. These are
individual reproducible trials on one constrained machine, not confidence intervals or a
mathematical allocator bound. The two peak columns may occur at different instants/phases.

PSS excludes unmapped filesystem page cache and non-browser harness processes. The cgroup
can approach its maximum due to reclaimable OPFS page cache; that is not renderer retention.
All fixtures are generated/read serially. Burst, exact-work and repick phases perform **no
forced GC between their operations**; phase-end GC only measures retention afterwards.

### Final guarded primary trials

These measurements precede the [pending-read repair](#follow-up-pending-reads). The measured
app SHA-256 is `9fe26de2a7953e281e294d92e257c225014d3992665728711fa131cd467c68d3`.
The memory matrix was not rerun for that repair; its existing samples and source snapshots
remain unchanged rather than being attributed to the updated bundle.

All 17 final driver invocations exited successfully, without a watchdog stop or renderer
exit. “Pass” includes the explicitly expected rejection cases; it does not mean those inputs
were accepted. Peaks include fixture generation and phase-end GC, not just indexing.

| Executed case                            | Peak renderer RSS, MiB | Peak whole-browser PSS, MiB | Decisive result                                                                                                                |
| ---------------------------------------- | ---------------------: | --------------------------: | ------------------------------------------------------------------------------------------------------------------------------ |
| Pinned GitHub Docs, full lifecycle       |                  331.1 |                       704.8 | All 3,760 files / 20,530,560 bytes; 29,947 chunks; no missing paths; 16 edits, deletion, emptying, forget                      |
| Packaged app, same corpus                |                  290.3 |                       608.5 | Exactly 3,760 body reads / 20,530,560 bytes; complete coverage disclosed; forget                                               |
| Packaged app repeated selections/reload  |                  314.5 |                       748.9 | Five complete selections; sixth fails explicitly; reload completely indexes all 3,760 again                                    |
| Real-corpus burst, 128 edits requested   |                  349.4 |                       727.3 | 18 complete edits; filesystem work then stops the burst; search/read/reselection blocked                                       |
| 21.6 MB prose burst, 128 edits requested |                  188.5 |                       494.3 | 41 complete edits; cumulative read budget then stops it                                                                        |
| Nine admission equalities / first-over   |                  318.2 |                       617.4 | Every equality accepted; first-over clears index and blocks search                                                             |
| Dense combined envelope                  |                  381.9 |                       705.1 | 24 MiB, 6,000 entries, near joint chunk/term/posting/expanded limits; broad query, five unchanged rescans, then safe rejection |
| Dense envelope plus broad-search churn   |                  550.0 |                       881.7 | Same admitted index; ten additional broad-query/refresh cycles without GC; then safe filesystem-credit rejection               |
| Six broad searches per refresh           |                  537.4 |                       858.8 | 60 additional sequential searches across ten refreshes without GC; then safe filesystem-credit rejection                       |
| 21.6 MB prose, lifecycle                 |                  167.1 |                       473.6 | 24 files, 12 two-file edits, current/old canary checks, deletion and forget                                                    |
| 21.6 MB Unicode, lifecycle               |                  162.2 |                       476.7 | Same lifecycle with multilingual/emoji data                                                                                    |
| 900 KB amplified heading                 |                  155.2 |                       467.9 | Expanded-text guard rejects before explosive chunk accumulation                                                                |
| Empty-file read work                     |                  203.9 |                       576.4 | 99,998 native body reads including indexing; first excess credit blocked                                                       |
| Decoded-read equality                    |                  139.8 |                       454.3 | Exactly 256 × 512 KiB reads admitted; next read rejected before decoding                                                       |
| Metadata-scan equality                   |                  195.4 |                       565.4 | Twenty 4,999-entry scans + roots = 100,000 credits; next root blocked                                                          |
| Real-folder metadata-only churn          |                  233.8 |                       619.5 | 22 complete scans; next scan stops at filesystem-credit exhaustion                                                             |
| 2.16 GB mixed input, packaged app        |                  195.9 |                       478.2 | Larger than physical RAM and cgroup; rejected in metadata preflight with **zero body reads**                                   |

These are finite tested recoveries, not indefinite reload/endurance claims. The final
reports have `safe-` names; earlier `final-` reports predate the 16-word query guard and are
retained as historical controls, including its failing 32-word joint-search trial.
The earlier 845.4 MiB joint-control run is also retained as a diagnostic: its driver recorded
a cached core-bundle hash before server readiness. The corrected driver hashes the served
bundles after readiness; the repeated trial above has matching app/core hashes with the
other final trials. Runtime query-boundary assertions passed in both runs. The peak varies
between runs; the report does not treat the lower value as a guaranteed ceiling.
The combined admitted index contained exactly 40,000 chunks, 99,913 terms, 2,199,490 postings,
31,830,345 expanded units, and 5,973 explicitly excluded unsupported files; its remaining
27 eligible files included whitespace padding up to the exact source-byte boundary.

The real lifecycle returns to exactly 20,077 terms / 2,031,209 postings after deleting its
edit fixture, then zero terms/postings/chunks after emptying. JS used heap falls from
68,460,756 bytes after initial indexing to 991,960 after forgetting; RSS is not promised to
fall to the same baseline. Search canaries distinguish current edits from removed versions.
The packaged-app counters independently confirm all eligible bodies were read once; the
core manifest check additionally verifies each indexed path and its byte size.

### Historical diagnostics, not the final guarded implementation

| Executed case                                                 | Peak renderer RSS, MiB | Peak whole-browser PSS, MiB | Decisive result                                                 |
| ------------------------------------------------------------- | ---------------------: | --------------------------: | --------------------------------------------------------------- |
| Unchanged packaged app, 2.16 GB, same full-process accounting |                  572.1 |                       902.4 | Watchdog stopped indexing; completion not established           |
| Default heap, no scan worker, 32-edit burst attempted         |                  398.5 |                       902.9 | Watchdog; structural index caps alone were insufficient         |
| Disposable scan workers, 32-edit burst                        |                  349.5 |                       797.9 | Completed, but did not prove indefinite native-memory stability |
| Same workers, 128-edit burst attempted                        |                  381.9 |                       906.5 | Watchdog; led to shared page-work budgets                       |

The huge fixture is larger than both physical RAM and the workload limit. Generation
holds only one file at a time.
The earlier unchanged run is also preserved: 621.8 MiB renderer RSS / 915.3 MiB PSS from
CDP-reported processes only, and 159.4 MiB generation RSS. That earlier PSS omitted zygote
descendants; do not compare it as identical accounting to the final full-tree runs.

These caps were selected against measured structure, not just file count. The real corpus
uses 2,031,209 postings and 24,097,473 expanded units; an initial 1-million-posting pilot
incorrectly excluded it and was rejected. A 20,000-entry / 50,000-chunk / 2.5-million-posting
combined pilot reached 912.5 MiB PSS, and a denser 10,000-entry pilot reached 909.8 MiB;
both hit the watchdog. The final smaller metadata/chunk/posting envelope completed the
combined test. It intentionally leaves little posting headroom above this real corpus:
dense technical data may need a smaller scope even when its source fits 24 MiB. Equality
and one-over fixtures validate every numeric admission boundary, including expanded
headings and unsupported-file metadata, rather than treating bytes as a RAM estimator.

Retention is not the same as RSS. Earlier real-corpus runs reclaimed JS to about 0.9 MiB
after forgetting, while browser/native/cache memory stayed elevated. Metadata-only scans
also grew browser memory with a flat JS heap, independently of bodies/postings. The exact
native allocator/cache cause remains unproven. Disposable workers reduce this growth,
but the 128-edit failure disproves unlimited-lifetime safety without work admission.

The 100,000-credit and 128 MiB read-work budgets are conservative **jointly tested work
limits**, not RAM-to-source-byte ratios. Exact equality/first-over cases validate each,
including 99,998 empty body reads that a byte-only budget would not stop. The full real
folder spends 18,816 credits on initial scanning/indexing (4,385 scan + 14,431 path-open
credits), so refresh/reselection capacity is finite and depends on the folder and tools.
The fixed version is allowed to stop safely before completing a requested 128-cycle run;
that rejection is not misreported as 128 successful edits. Reloading resets page work and
the index, but the browser controls native cache/RSS release. Other tabs and low-memory
devices can still reduce the safe envelope; there is no universal OOM guarantee.

## Follow-up: pending reads

Review reproduced a fail-closed race: `read()` or search snippet I/O could begin before a
refresh rejected an oversized file, then return old text after the index was cleared. A
late I/O rejection could also clear an index that had successfully recovered. Read/open and
decode continuations now check their original generation, as do public read/search returns.
The error path checks generation before invalidating anything. Forgetting does not wait
for pending I/O; its results reject when that I/O settles.

Twenty gated public-interface cases cover `read()`/`search()`, pending `open()`/`text()`,
invalidation, forgetting, and recovery followed by late success or failure. All 20 failed
before the fix and pass afterwards; recovered indexes remain searchable and readable.
The full suite now passes 86 tests / 614 assertions, and check/build pass. The updated
packaged app SHA-256 is `894ef95d931751ddcfc3126c6f47696531cac2ba6cefe7874164eaae59f8c78d`.
The audit thread retains the separate `context-race-*.txt` red/green, suite, check and build
evidence. No UI, indexing policy or original memory samples changed in this follow-up.

A separate parent review reran the pre-repair packaged real-app workflow: all 3,760 bodies /
20,530,560 bytes / 29,947 chunks, every fixture hash verified, no watchdog/crash, peaks
281.0 MiB renderer RSS / 582.1 MiB browser PSS. Its product hash matches the measured app
above, but its non-minified harness hash differs. Its uploaded samples are retained
separately in the audit thread, not relabeled as one of this checkout's 17 trials.

The [independent review evidence](context-memory-review.json.gz) also retains a fresh run
of the updated `894ef95d…` packaged app: all 3,760 bodies / 20,530,560 bytes / 29,947 chunks,
every fixture hash verified, no watchdog or crash, 282.6 MiB renderer RSS / 587.7 MiB browser
PSS. The final artifact is 2,253,940 HTML bytes / 636,795 gzip bytes (Bun 1.3.13, level 9).
It includes parent-reproduced race red/green logs (20 failures before, 20 passes after),
86-test/check/build logs, and the updated context source snapshots. A separate pre-repair
browser run independently accepted all nine admission equalities and rejected their first
excess, clearing files and terms. These are additional finite checks, not a rerun or
replacement of the original 17-case memory matrix.

## Evidence and reproduction

The [machine-readable summary](context-memory-results.json) and [raw samples/logs](context-memory-raw.json.gz)
accompany this report. They distinguish
unchanged failures, rejected pilot budgets, final supported runs and post-GC snapshots.
Watchdog termination is **not** called a proven browser OOM. The older engine performance
harness materializes the corpus; it is not used as bounded-app-memory evidence.

Executed verification:

- `direnv exec . bun test`: **86 passed, 0 failed, 614 assertions** across eight files
  after the pending-read repair (the original compressed archive records 66 / 518).
- `direnv exec . bun run check`: typecheck, oxlint, fallow and format checks passed;
  zero functions above the configured complexity thresholds.
- Red logs retain the unchanged implementation's oversized-file, aggregate, vocabulary,
  metadata and continuation failures. The early metadata red test used the abandoned
  20,000-entry pilot; final browser tests exercise 6,000 and 6,001. A separate original-tool
  red run verifies the missing continuation, and an intermediate regression verifies that
  an error must not disappear when requesting a later range.
- Additional red/green regressions cover cumulative read work, zero-byte read/open work,
  and read failures clearing the index. Shared-budget tests prevent forgetting/reselection
  from bypassing spent work. Browser trials independently exercise these real I/O paths.
- Query regression: exactly 16 distinct words search successfully; 17 reject explicitly,
  with the full index still searchable. The preceding 32-word implementation resolved the
  over-limit query instead; the failing assertion and the browser watchdog control are retained.
- Final browser runs cover equality and one-over for all nine admission budgets, dense
  combined limits, full real-corpus coverage, repeated edits/reclamation, deletion, empty
  folders, forgetting and metadata-only churn. Raw logs preserve the rejected pilots.
- Packaged-UI assertions and inspected captures cover upfront limits, full real-corpus
  completion, exclusions, aggregate rejection, failed resync, and narrow/scrolling layouts.
  A pointer recording opens and closes the disclosure across neighboring controls.

The final pointer clip uses a 1 fps source at 960 × 540 CSS pixels / 2× scale: higher-rate
native recordings failed with encoder backlog in this orb. It shows pointer positions and
open/closed disclosure states, not smooth motion, exact hover timing, or proof of scrolling.
Separate DOM assertions and top/bottom narrow captures verify scrolling and coverage visibility.

The [audit thread](https://ampcode.com/threads/T-01a14f80-5bb3-77c9-8201-de6e219178c6)
contains the reviewable screenshots and recording. The raw evidence also retains the UI
fixture/driver source, DOM facts and media hashes; it does not include the 2.16 GB fixture.

The new harness hashes/fetches/writes/reads back one file at a time and uses real OPFS
directory/file handles, `directorySource`, `ContextIndex`, and the packaged HTML app. Only
the native picker result is replaced with the prepared OPFS handle. No search/index/file
bodies are mocked. Real-corpus per-path byte coverage is checked independently against a
manifest; every OPFS file is individually SHA-256 verified after writing.

Pinned GitHub Docs content:

- Source commit: [`dae83f7`](https://github.com/github/docs/commit/dae83f7d28f3b8e10015bd6b6d8b72267cedceca).
- 3,760 markdown files, 20,530,560 source bytes, 625 directories including the root.
- Largest file: 173,491 bytes; longest file path: 186 UTF-16 units; total file paths:
  282,203 units (directory paths are additional scan metadata).
- Sorted path-NUL-bytes-NUL SHA-256:
  `2c00672f19a62480570362db281a2716f2ff7dec84aade1e75865b6072cd3790`.
- Supplied disposable archive SHA-256:
  `98b7863c023ffdec9973992ff7bb4e13952076f5caeb26676b35020402414f30`.
  Transferred parts/archive were verified, extracted to the cache, then deleted. No new
  external corpus download was performed for this audit.

Reproduce from this checkout with the pinned corpus already available at
`.cache/search-bench/github-docs/content` (fetching it elsewhere requires network permission):

```sh
mkdir -p .cache/context-memory
direnv exec . bun scripts/build-html.ts .cache/context-memory/app.html
amp orb service start context-memory --command 'direnv exec . bun scripts/search-memory-server.ts'
direnv exec . bun scripts/search-memory-measure.js safe boundaries
CASES=combined direnv exec . bun scripts/search-memory-measure.js safe-combined boundaries
CASES=combined WORK_EXHAUSTION=1 direnv exec . bun scripts/search-memory-measure.js safe-joint boundaries
CASES=combined WORK_EXHAUSTION=1 SEARCHES_PER_REFRESH=6 direnv exec . bun scripts/search-memory-measure.js safe-six-query boundaries
direnv exec . bun scripts/search-memory-measure.js safe real
CAPTURE=1 direnv exec . bun scripts/search-memory-measure.js safe real-app
CAPTURE=1 direnv exec . bun scripts/search-memory-measure.js safe app-churn
direnv exec . bun scripts/search-memory-measure.js safe burst
direnv exec . bun scripts/search-memory-measure.js safe body-work
direnv exec . bun scripts/search-memory-measure.js safe metadata
direnv exec . bun scripts/search-memory-measure.js safe tiny-reads
direnv exec . bun scripts/search-memory-measure.js safe reads-exact
direnv exec . bun scripts/search-memory-measure.js safe scans-exact
direnv exec . bun scripts/search-memory-measure.js safe prose
direnv exec . bun scripts/search-memory-measure.js safe unicode
direnv exec . bun scripts/search-memory-measure.js safe amplified
direnv exec . bun scripts/search-memory-measure.js safe huge
amp orb service stop context-memory
direnv exec . bun test
direnv exec . bun run check
```

For the visual workflow, keep the server running after the huge case, restore
`raw.sources` entries for `.cache/context-memory/capture.ts`, `capture-init.js` and
`desktop-chrome.sh` from the compressed evidence, make the wrapper executable, then run
`direnv exec . bun .cache/context-memory/capture.ts`. Close its `context-ui` agent-browser
session afterwards. This reuses the huge OPFS fixture and creates the small handbook/demo
folder incrementally. The real-corpus completion captures use the `real-app` fixture instead.

Runs are **serial** and reuse only a disposable browser profile; `REUSE=1` skips seeding
only when the previous corpus is known to be intact. The huge case incrementally writes
2,400 mixed prose/Unicode/high-vocabulary files of 900,000 bytes each (2,160,000,000 bytes).
No command loads the full corpus into RAM. Do not run unrelated browsers or memory-heavy
commands alongside trials. Generated bundles, source fixtures, profiles and scratch logs
stay under ignored `.cache/`; retained evidence includes measurements and returned search
excerpts, not the full corpus. The UI demo uses a deterministic browser-local model stand-in;
it exercises real tool execution, not a hosted model or an OS permission dialog. Narrow
Chromium captures are viewport checks, not physical-phone/Safari verification. Visual captures
use installed FreeSans/FreeSerif/DejaVu Sans Mono overrides to normalize this orb's font
fallbacks, following the existing README-capture method; product font CSS is unchanged.

Remaining gaps: other browser engines/devices and arbitrarily many churn cycles; native
picker allocation before a FileList reaches JavaScript; external model quality/limits and
parallel-tool/message accumulation; actual OS permission UI; arbitrary adversarial
combinations beyond the combined stress case. The packaged HTML was served over localhost;
live folder selection from a downloaded `file://` page was not exercised. All are distinct
from complete eligible-file ingestion within the measured app envelope. No topics/capability
claims were added, and no shared GitHub metadata was changed.

For the unchanged app, build the pinned prototype in a disposable `git archive` checkout
with the same installed dependencies, serve that HTML as `.cache/context-memory/app.html`,
and run the huge case with label `before`. Its expected failure is watchdog termination,
not success. Restore the fixed app bundle afterwards. For a baseline core run, copy the
prototype `context.ts`/`files.ts` into `.cache/context-memory/baseline/` and start the server
with `MEMORY_BASELINE=1`; do not change the working implementation. Remove disposable
source checkouts before running the test suite, so test discovery does not include them.
