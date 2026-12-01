import { FolderSearch, Loader2, X } from "lucide-react";
import { useRef, useState } from "react";

import { CONTEXT_LIMITS, ContextIndex, type ContextStatus } from "@core/context";
import {
  CONTEXT_WORK_LIMITS,
  FOLDER_LIMITS,
  directorySource,
  snapshotSource,
  type FileSource,
} from "@core/files";
import { Button } from "@/components/ui/button";

type Props = { value: ContextIndex | null; onChange: (value: ContextIndex | null) => void };

type Status = { kind: "idle" } | { kind: "indexing" } | { kind: "error"; message: string };

const isAbort = (error: unknown) => error instanceof DOMException && error.name === "AbortError";

/** Picks a folder in the browser and indexes it in memory; nothing is uploaded. */
export function ContextPicker({ value, onChange }: Props) {
  const [status, setStatus] = useState<Status>({ kind: "idle" });
  const fallbackInput = useRef<HTMLInputElement>(null);

  const open = async (source: FileSource) => {
    setStatus({ kind: "indexing" });
    try {
      await value?.close();
      onChange(null);
      onChange(await ContextIndex.open(source));
      setStatus({ kind: "idle" });
    } catch (error) {
      setStatus({ kind: "error", message: error instanceof Error ? error.message : String(error) });
    }
  };

  const pick = async () => {
    if (!window.showDirectoryPicker) {
      fallbackInput.current?.click();
      return;
    }
    try {
      await open(directorySource(await window.showDirectoryPicker({ id: "redraft-context" })));
    } catch (error) {
      if (!isAbort(error))
        setStatus({
          kind: "error",
          message: `Folder permission failed: ${String(error)}. Choose the folder again and allow access.${value ? " Previous context remains selected." : ""}`,
        });
    }
  };

  const summary = value?.status;
  const error = status.kind === "error" ? status.message : summary?.error;
  const indexing = status.kind === "indexing" || summary?.syncing;

  return (
    <div className="contents">
      <div className="flex shrink-0 items-center gap-2">
        <Button
          size="sm"
          variant="outline"
          onClick={() => void pick()}
          disabled={indexing}
          title="Indexed locally. Requested excerpts go only to your model."
          aria-label={summary ? `Context folder: ${summary.name}` : "Context folder"}
        >
          {indexing ? <Loader2 className="animate-spin" /> : <FolderSearch />}
          <span className="max-w-32 truncate max-sm:hidden">
            {summary ? summary.name : "Context folder"}
          </span>
        </Button>
        <input
          ref={(input) => {
            if (input) input.webkitdirectory = true;
            fallbackInput.current = input;
          }}
          type="file"
          multiple
          hidden
          disabled={indexing}
          aria-label="Context folder files"
          onChange={(e) => {
            const selected = e.target.files;
            if (selected && selected.length > FOLDER_LIMITS.entries) {
              setStatus({
                kind: "error",
                message: `Folder rejected: ${selected.length.toLocaleString("en-US")} files exceed the ${FOLDER_LIMITS.entries.toLocaleString("en-US")} entry limit. Choose a smaller folder.${value ? " Previous context remains selected." : ""}`,
              });
              e.target.value = "";
              return;
            }
            const files = [...(selected ?? [])];
            e.target.value = "";
            if (files.length > 0) void open(snapshotSource(files));
          }}
        />
        <ContextLimits summary={summary} />
        {summary && (
          <Button
            size="icon"
            variant="ghost"
            className="size-7"
            aria-label="Forget context folder"
            disabled={indexing}
            onClick={() => {
              setStatus({ kind: "indexing" });
              void value?.close().then(() => {
                onChange(null);
                setStatus({ kind: "idle" });
              });
            }}
          >
            <X />
          </Button>
        )}
      </div>
      {(indexing || error || summary || !window.showDirectoryPicker) && (
        <div className="order-last basis-full">
          {!window.showDirectoryPicker && (
            <p role="note" className="max-w-xl text-xs text-muted-foreground">
              This browser builds the entire folder file list before Redraft can check it. Very
              large selections can exhaust browser memory. Use Chromium’s live folder picker for
              large folders.
            </p>
          )}
          {indexing && (
            <p role="status" className="text-xs text-muted-foreground">
              Indexing… Context is unavailable until complete.
            </p>
          )}
          {error ? (
            <p role="alert" className="max-w-xl text-xs whitespace-normal text-destructive">
              {error}
            </p>
          ) : (
            status.kind === "idle" &&
            !indexing &&
            summary && (
              <p role="status" className="text-xs text-muted-foreground">
                Complete:{" "}
                <span>
                  {summary.files} files · {summary.chunks} sections
                </span>
                .{" "}
                <span>
                  {summary.excludedFiles} unsupported files or ignored paths;{" "}
                  {summary.ignoredDirectories} ignored directories excluded.
                </span>
              </p>
            )
          )}
        </div>
      )}
    </div>
  );
}

function ContextLimits({ summary }: { summary?: ContextStatus }) {
  return (
    <details className="relative text-xs">
      <summary className="cursor-pointer whitespace-nowrap text-muted-foreground">
        Limits: {CONTEXT_LIMITS.sourceBytes / 1024 / 1024} MiB + session
      </summary>
      <div className="fixed inset-x-4 top-20 z-50 max-h-[70dvh] overflow-auto rounded-md border bg-popover p-4 text-popover-foreground shadow-md sm:absolute sm:inset-x-auto sm:top-full sm:left-0 sm:mt-2 sm:w-[30rem]">
        <p className="font-semibold">Full local indexing, bounded model reads</p>
        <p className="mt-2">
          Reads every eligible file in full: .md, .mdx, .markdown, .txt, .rst, .org, .adoc. Other
          types and .git/node_modules are excluded and counted. Live scans do not enter ignored
          directories.
        </p>
        <p className="mt-2">
          Up to {CONTEXT_LIMITS.sourceBytes.toLocaleString("en-US")} source bytes total;{" "}
          {CONTEXT_LIMITS.fileBytes.toLocaleString("en-US")} bytes per file. Oversized files reject
          the folder, not silently disappear.
        </p>
        <p className="mt-2">
          Scan limits: {FOLDER_LIMITS.entries.toLocaleString("en-US")} entries,{" "}
          {FOLDER_LIMITS.pathChars.toLocaleString("en-US")} characters per path,{" "}
          {FOLDER_LIMITS.totalPathChars.toLocaleString("en-US")} path characters total.
        </p>
        <p className="mt-2">
          Index limits: {CONTEXT_LIMITS.chunks.toLocaleString("en-US")} sections,{" "}
          {CONTEXT_LIMITS.terms.toLocaleString("en-US")} vocabulary terms,{" "}
          {CONTEXT_LIMITS.postings.toLocaleString("en-US")} term postings,{" "}
          {CONTEXT_LIMITS.indexChars.toLocaleString("en-US")} expanded heading/body/path characters.
          Dense content can reach these before the byte limit. No partial index is used.
        </p>
        <p className="mt-2">
          Per page: {CONTEXT_WORK_LIMITS.filesystemCredits.toLocaleString("en-US")} filesystem
          credits and {CONTEXT_WORK_LIMITS.readBytes / 1024 / 1024} MiB cumulative file reads,
          shared across all folders, refreshes, searches and file tools. Each scan charges its root
          and visited entries; each file open charges its path components, even for empty files.
          Failed scans can consume their reserved allowance. This limits browser filesystem growth.
          Exhaustion disables context: reload and reselect. Forgetting does not reset these budgets.
        </p>
        <p className="mt-2">
          Search accepts at most {CONTEXT_LIMITS.queryTerms} distinct query words and returns up to
          6 sections of 1,500 characters. Excess words reject the query, not silently disappear.
          File tools return 8,000 characters per range and can request later offsets. The model has
          6 steps; it does not read the whole folder into its prompt. Provider context windows and
          rate limits also apply.
        </p>
        <p className="mt-2">
          The index uses browser RAM, not unlimited storage. Use a smaller folder on low-memory
          devices. Nothing is sent to Redraft; only requested tool results go to your model. Live
          folders need read permission; folder-input snapshots need picking again after edits.
          Reloading forgets the index.
        </p>
        {summary && !summary.error && !summary.syncing && (
          <p className="mt-2">
            Coverage: {summary.files} eligible files, {summary.bytes.toLocaleString("en-US")} bytes
            fully indexed. Excluded: {summary.excludedFiles} unsupported files or ignored paths;{" "}
            {summary.ignoredDirectories} ignored directories (contents not counted).
          </p>
        )}
      </div>
    </details>
  );
}
