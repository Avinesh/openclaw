import { createHash } from "node:crypto";
import path from "node:path";
import { truncateUtf16Safe } from "openclaw/plugin-sdk/memory-core-host-engine-foundation";
import {
  streamSessionEntry,
  type SessionEntryPage,
} from "openclaw/plugin-sdk/memory-core-host-engine-sessions";
import type { MemorySearchResult } from "openclaw/plugin-sdk/memory-core-host-runtime-files";
import { formatMemoryDreamingDay } from "openclaw/plugin-sdk/memory-core-host-status";
import type { SessionIngestionFileState } from "./dreaming-ingestion-state.js";

const SESSION_INGESTION_MIN_SNIPPET_CHARS = 12;
const SESSION_INGESTION_MAX_SNIPPET_CHARS = 280;

type BuildSessionEntryOptions = NonNullable<Parameters<typeof streamSessionEntry>[1]>;

export type SessionEntryOrigin = {
  agentId: string;
  sessionId: string;
  sessionKey?: string;
};

export type SessionIngestionMessage = {
  day: string;
  snippet: string;
  rendered: string;
  provenance: NonNullable<MemorySearchResult["provenance"]>;
  sessionOrigin?: SessionEntryOrigin;
};

export type SessionIngestionSource = {
  agentId: string;
  absolutePath: string;
  foreign: boolean;
  contentRevision?: string;
  sessionPath: string;
  stateKey: string;
  scope: string;
  buildOptions: BuildSessionEntryOptions;
  sessionOrigin?: SessionEntryOrigin;
};

export type SessionIngestionCandidate = SessionIngestionMessage & {
  contentIndex: number;
  entryId?: string;
  hash: string;
  lineNumber: number;
  scope: string;
  stateKey: string;
};

export type LegacySessionLine = {
  contentIndex: number;
  entryId: string | null;
  // Includes the complete line, unlike the release's truncated seen hash and citation.
  contentKey: string;
  messageHash: string;
  completeCitation: boolean;
  hash: string;
  observedAt: number;
  rendered?: string;
  priorScopeSeen: boolean;
};

export type SessionLineSelection = {
  source: SessionIngestionSource;
  seenMessages: Record<string, string[]>;
  timezone?: string;
  maxCandidates?: number;
  acceptProvenance?: (provenance: SessionIngestionMessage["provenance"]) => boolean;
  classifyDay: (day: string) => "include" | "skip" | "block";
};

function normalizeSessionCorpusSnippet(value: string): string {
  return truncateUtf16Safe(value.replace(/\s+/g, " ").trim(), SESSION_INGESTION_MAX_SNIPPET_CHARS);
}

function hashSessionMessageId(value: string): string {
  return createHash("sha1").update(value).digest("hex");
}

/** Stream candidates, or collect release-prefix evidence for the one-time migration. */
export async function scanSessionEntryLines(
  params: SessionLineSelection,
  {
    previous,
    collectHeldIds = !previous?.legacyEntryHold,
    legacyLineCount = previous && !previous.entryIdsHash ? previous.lineCount : undefined,
  }: { previous?: SessionIngestionFileState; collectHeldIds?: boolean; legacyLineCount?: number },
) {
  const startIndex = previous?.lastContentLine ?? 0;
  const physicalSource = params.source.buildOptions.sessionId
    ? params.source.stateKey
    : path.resolve(params.source.absolutePath);
  const completedRanges = (previous?.entryIdsHash && previous.completedRanges) || [];
  const uncertain = new Set(
    previous?.entryIdsHash ? previous.legacyUncertainContentIndexes : undefined,
  );
  // Released SQLite readers also consulted the former file-backed session scope.
  const origin = params.source.sessionOrigin;
  const priorScope =
    previous && !previous.entryIdsHash && params.source.buildOptions.sessionId && origin
      ? `${origin.agentId}:${origin.sessionId}`
      : undefined;
  const priorSeen = priorScope ? new Set(params.seenMessages[priorScope]) : undefined;
  const renderCitation = (lineNumber: number, snippet: string) =>
    truncateUtf16Safe(
      `[${params.source.agentId}/${params.source.sessionPath}#L${lineNumber}] ${snippet}`,
      SESSION_INGESTION_MAX_SNIPPET_CHARS + 64,
    );
  const start = (): {
    rangeIndex: number;
    ids: ReturnType<typeof createHash>;
    prefixIdsHash: string | undefined;
    lastSourceLine: number;
    part: number;
    legacyLines: LegacySessionLine[] | undefined;
    heldIds: Set<string>;
    suffixIds: Set<string> | undefined;
    repeatedEntry: boolean;
    seen: Set<string>;
    candidates: SessionIngestionCandidate[];
    progressBlockIndex: number | undefined;
    scannedEndIndex: number;
  } => ({
    rangeIndex: 0,
    ids: createHash("sha256"),
    prefixIdsHash: previous?.lineCount === 0 ? createHash("sha256").digest("base64url") : undefined,
    lastSourceLine: -1,
    part: 0,
    heldIds: new Set<string>(),
    suffixIds: previous?.legacyRewrite ? new Set<string>() : undefined,
    repeatedEntry: false,
    seen: new Set(params.seenMessages[params.source.scope]),
    legacyLines: legacyLineCount !== undefined ? [] : undefined,
    candidates: new Array<SessionIngestionCandidate>(),
    progressBlockIndex: undefined,
    scannedEndIndex: startIndex,
  });
  let state = start();
  const messageHash = (page: SessionEntryPage, offset: number, lineNumber: number) => {
    const entryId = page.entryIds?.[offset];
    const time = page.messageTimestampsMs[offset] ?? 0;
    const line = page.lines[offset];
    return hashSessionMessageId(
      JSON.stringify(
        entryId && origin
          ? [origin.agentId, origin.sessionId, entryId, state.part, time, line]
          : [physicalSource, lineNumber, state.part, time, line],
      ),
    );
  };
  const scanLine = (index: number, page: SessionEntryPage, offset: number) => {
    const entryId = page.entryIds?.[offset] ?? null;
    state.ids.update(JSON.stringify(entryId ?? [physicalSource]) + "\n");
    if (index + 1 === previous?.lineCount) {
      state.prefixIdsHash = state.ids.copy().digest("base64url");
    }
    const lineNumber = page.lineMap[offset] ?? index + 1;
    state.part = state.lastSourceLine === lineNumber ? state.part + 1 : 0;
    state.lastSourceLine = lineNumber;
    const rewrittenPrefix = previous?.legacyRewrite?.heldLines;
    if (rewrittenPrefix !== undefined && index >= rewrittenPrefix && entryId && !state.part) {
      state.repeatedEntry = state.suffixIds!.has(entryId);
      state.suffixIds!.add(entryId);
    }
    if (
      collectHeldIds &&
      (uncertain.has(index) || (rewrittenPrefix !== undefined && index < rewrittenPrefix))
    ) {
      if (entryId) {
        state.heldIds.add(entryId);
      }
    }
    if (state.legacyLines ? index >= legacyLineCount! : index < startIndex) {
      return;
    }
    if (params.maxCandidates !== undefined && state.candidates.length >= params.maxCandidates) {
      return;
    }
    // Lines arrive in order; candidates stop at the first line after the cap.
    state.scannedEndIndex = index + 1;
    while (
      state.rangeIndex < completedRanges.length &&
      completedRanges[state.rangeIndex]![1] <= index
    ) {
      state.rangeIndex++;
    }
    const completed = completedRanges[state.rangeIndex];
    if (
      (completed && completed[0] <= index) ||
      uncertain.has(index) ||
      (rewrittenPrefix !== undefined &&
        (index < rewrittenPrefix || !entryId || state.repeatedEntry))
    ) {
      return;
    }
    const snippet = normalizeSessionCorpusSnippet(page.lines[offset] ?? "");
    if (!state.legacyLines && snippet.length < SESSION_INGESTION_MIN_SNIPPET_CHARS) {
      return;
    }
    const timestampMs = page.messageTimestampsMs[offset] ?? 0;
    const parsedProvenance = page.lineProvenance[offset]!;
    if (state.legacyLines) {
      const basis = timestampMs > 0 ? "ts:" + Math.floor(timestampMs) : "line:" + lineNumber;
      const suffix = "\n" + basis + "\n" + snippet;
      const rendered = renderCitation(lineNumber, snippet);
      state.legacyLines.push({
        contentIndex: index,
        entryId,
        contentKey: hashSessionMessageId(
          JSON.stringify([state.part, timestampMs, page.lines[offset], parsedProvenance]),
        ),
        messageHash: messageHash(page, offset, lineNumber),
        completeCitation: rendered.endsWith("] " + page.lines[offset]),
        hash: hashSessionMessageId(params.source.scope + suffix),
        priorScopeSeen: Boolean(
          priorScope && priorSeen?.size && priorSeen.has(hashSessionMessageId(priorScope + suffix)),
        ),
        observedAt: timestampMs || parsedProvenance.observedAt,
        rendered:
          snippet.length >= SESSION_INGESTION_MIN_SNIPPET_CHARS &&
          rendered.startsWith(
            `[${params.source.agentId}/${params.source.sessionPath}#L${lineNumber}] `,
          )
            ? rendered
            : undefined,
      });
      return;
    }
    // Foreign JSONL is caller-controlled; only canonical stores authenticate provenance.
    const provenance = params.source.foreign
      ? { ...parsedProvenance, originClass: "untrusted" as const }
      : parsedProvenance;
    if (params.acceptProvenance && !params.acceptProvenance(provenance)) {
      return;
    }
    // Rendered provenance already falls back to the export's activity time.
    const day = formatMemoryDreamingDay(timestampMs || provenance.observedAt, params.timezone);
    const disposition = params.classifyDay(day);
    if (disposition !== "include") {
      if (disposition === "block") {
        state.progressBlockIndex ??= index;
      }
      return;
    }
    const hash = messageHash(page, offset, lineNumber);
    if (state.seen.has(hash)) {
      return;
    }
    state.candidates.push({
      ...(entryId ? { entryId } : {}),
      contentIndex: index,
      day,
      hash,
      lineNumber,
      provenance,
      rendered: renderCitation(lineNumber, snippet),
      scope: params.source.scope,
      stateKey: params.source.stateKey,
      snippet,
      ...(params.source.sessionOrigin ? { sessionOrigin: params.source.sessionOrigin } : {}),
    });
    state.seen.add(hash);
  };
  const summary = await streamSessionEntry(
    params.source.absolutePath,
    { ...params.source.buildOptions, includeEntryIds: true },
    {
      ...(previous ? { prefixLineCount: previous.lineCount } : {}),
      onPage(page) {
        for (let offset = 0; offset < page.lines.length; offset++) {
          scanLine(page.startLine + offset, page, offset);
        }
      },
      onReset() {
        state = start();
      },
    },
  );
  if (!summary) {
    return null;
  }
  // A checkpoint beyond the export's end scanned nothing and clamps to its line count.
  state.scannedEndIndex = Math.min(state.scannedEndIndex, summary.lineCount);
  const file = {
    mtimeMs: Math.floor(Math.max(0, summary.revisionMs ?? summary.mtimeMs)),
    size: Math.floor(Math.max(0, summary.size)),
    contentHash: summary.hash.trim(),
    entryIdsHash: state.ids.digest("base64url"),
    lineCount: summary.lineCount,
    lastContentLine: state.scannedEndIndex,
  };
  return {
    summary,
    file,
    prefixIdsHash: state.prefixIdsHash,
    heldIds: state.heldIds,
    legacyLines: state.legacyLines,
    candidates: state.candidates,
    progressBlockIndex: state.progressBlockIndex,
  };
}
