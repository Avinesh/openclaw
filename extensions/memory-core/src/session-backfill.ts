import path from "node:path";
import { listSessionTranscriptCorpusEntriesForAgent } from "openclaw/plugin-sdk/memory-core-host-engine-sessions";
import type { MemorySearchResult } from "openclaw/plugin-sdk/memory-core-host-runtime-files";
import { removeBackfillDiaryEntries, writeBackfillDiaryEntries } from "./dreaming-dreams-file.js";
import {
  advanceSessionIngestionCheckpoint,
  readSessionIngestionState,
  writeSessionIngestionState,
  type SessionIngestionFileState,
} from "./dreaming-ingestion-state.js";
import {
  findForgottenMemorySessionIds,
  recordMemoryEntryOrigins,
  type MemoryEntryOrigin,
} from "./memory-entry-origins.js";
import { withMemoryMutationAuthority } from "./memory-mutation-authority.js";
import { withMemoryWorkspaceLock } from "./memory-workspace-lock.js";
import { previewGroundedRemForFile } from "./rem-evidence.js";
import type {
  SessionBackfillDay,
  SessionBackfillExecution,
  SessionBackfillResult,
} from "./session-backfill-contract.js";
import {
  drainSessionBackfill,
  SESSION_BACKFILL_TOP_CANDIDATE_LIMIT,
} from "./session-backfill-drain.js";
import {
  markSessionBackfillRewindBaseline,
  recordSessionBackfillRewindBatch,
  resetSessionBackfillIngestionState,
  rewindSessionBackfillIngestionState,
} from "./session-backfill-lifecycle.js";
import { normalizeSessionBackfillSelection } from "./session-backfill-selection.js";
import { createLegacyProgressReader } from "./session-ingestion-legacy.js";
import {
  SESSION_INGESTION_MAX_MESSAGES_PER_SWEEP,
  SESSION_INGESTION_SCORE,
  appendSessionCorpusLines,
  foreignSessionIngestionSource,
  mergeTrackedMessageHashes,
  resolveAdmissionPolicy,
  resolveSessionIngestionFileCap,
  scanSessionIngestionSource,
  sessionExclusionReasons,
  sessionIngestionSourceFromCorpus,
  trimTrackedSessionScopes,
  type SessionIngestionCandidate,
  type SessionIngestionSource,
  type SessionAdmissionPolicy,
  type SessionEntryOrigin,
} from "./session-ingestion.js";
import { buildPromotionMarker, hashMemoryContent } from "./short-term-promotion-memory-write.js";
import {
  readShortTermRecallEntries,
  recordShortTermRecalls,
  removeGroundedShortTermCandidates,
} from "./short-term-promotion.js";

const SESSION_BACKFILL_QUERY_PREFIX = "__dreaming_session_backfill__";

export type MemorySessionBackfillOptions = {
  agent?: string;
  from?: string;
  to?: string;
  limitDays?: number;
  rem?: boolean;
  apply?: boolean;
  rollback?: boolean;
  archiveFiles?: string[];
  json?: boolean;
};

type SessionBackfillScan = {
  stateKey: string;
  revision: string;
  fileState: SessionIngestionFileState;
  endIndex: number;
  // Priority follows timestamps; the durable consumption cursor follows transcript order.
  byTime: Map<string, SessionIngestionCandidate>;
  byLine: Map<string, number>;
  uncertainHashes: string[];
};

type SessionBackfillDrain = { scans?: Map<string, SessionBackfillScan> };

type RunSessionBackfillParams = {
  assertCurrent?: () => void;
  agentId: string;
  workspaceDir: string;
  workspaceFileMode?: import("./workspace-file-mode.js").WorkspaceFileMode;
  pluginConfig?: Record<string, unknown>;
  from?: string;
  to?: string;
  limitDays?: number;
  rem?: boolean;
  apply?: boolean;
  rollback?: boolean;
  archiveFiles?: string[];
  nowMs?: number;
  timezone?: string;
};

async function listSessionBackfillSources(params: {
  agentId: string;
  archiveFiles: string[];
  admissionPolicy?: SessionAdmissionPolicy;
}): Promise<SessionIngestionSource[]> {
  const corpus = await listSessionTranscriptCorpusEntriesForAgent(params.agentId, {
    includeRetainedSqlite: true,
  });
  const forgottenSessionIds = await findForgottenMemorySessionIds({
    agentId: params.agentId,
    sessionIds: corpus.map((entry) => entry.sessionId),
  });
  const candidates = corpus
    .map((entry) => sessionIngestionSourceFromCorpus(entry, "backfill"))
    .filter((entry) => entry !== null);
  const excludedReasons = await sessionExclusionReasons(
    candidates,
    params.admissionPolicy,
    forgottenSessionIds,
  );
  const sources = candidates.filter((source) => !excludedReasons.has(source));
  const canonicalPaths = new Set(sources.map((entry) => path.resolve(entry.absolutePath)));
  for (const archiveFile of params.archiveFiles) {
    // Foreign files do not inherit canonical session identity from a matching basename.
    const source = foreignSessionIngestionSource(params.agentId, archiveFile);
    if (!canonicalPaths.has(source.absolutePath)) {
      sources.push(source);
      canonicalPaths.add(source.absolutePath);
    }
  }
  return sources.toSorted((a, b) =>
    a.sessionPath === b.sessionPath
      ? a.absolutePath.localeCompare(b.absolutePath)
      : a.sessionPath.localeCompare(b.sessionPath),
  );
}

function compareSessionBackfillCandidates(
  a: SessionIngestionCandidate,
  b: SessionIngestionCandidate,
): number {
  if (a.day !== b.day) {
    return a.day.localeCompare(b.day);
  }
  if (a.provenance.observedAt !== b.provenance.observedAt) {
    return a.provenance.observedAt - b.provenance.observedAt;
  }
  if (a.scope !== b.scope) {
    return a.scope.localeCompare(b.scope);
  }
  return a.lineNumber - b.lineNumber;
}

async function collectSessionBackfillCandidates(params: {
  workspaceDir: string;
  sources: SessionIngestionSource[];
  files: Record<string, SessionIngestionFileState>;
  seenMessages: Record<string, string[]>;
  from?: string;
  to?: string;
  timezone?: string;
  drain?: SessionBackfillDrain;
}) {
  const candidates = new Map<string, SessionIngestionCandidate>();
  const scans = new Map<string, SessionBackfillScan>();
  const readLegacyProgress = createLegacyProgressReader(params.workspaceDir);
  const held = new Set<string>();
  const legacyProgress: NonNullable<SessionBackfillResult["legacyProgress"]> = [];
  const perFileCap = resolveSessionIngestionFileCap(params.sources.length);

  for (const source of params.sources) {
    const sourceKey = JSON.stringify([source.stateKey, source.absolutePath]);
    const revision = JSON.stringify([source.contentRevision, source.buildOptions, source.scope]);
    const checkpoint = params.files[source.stateKey];
    let pending = params.drain?.scans?.get(sourceKey);
    if (
      !pending ||
      !source.contentRevision ||
      pending.revision !== revision ||
      pending.fileState.contentHash !== checkpoint?.contentHash ||
      pending.fileState.entryIdsHash !== checkpoint.entryIdsHash ||
      pending.fileState.lastContentLine !== checkpoint.lastContentLine ||
      JSON.stringify(pending.fileState.completedRanges) !==
        JSON.stringify(checkpoint.completedRanges) ||
      JSON.stringify(pending.fileState.legacyUncertainContentIndexes) !==
        JSON.stringify(checkpoint.legacyUncertainContentIndexes)
    ) {
      const scan = await scanSessionIngestionSource({
        source,
        previous: params.files[source.stateKey],
        seenMessages: params.seenMessages,
        timezone: params.timezone,
        verifyContent: true,
        readLegacyProgress,
        classifyDay: (day) =>
          (params.from === undefined || day >= params.from) &&
          (params.to === undefined || day <= params.to)
            ? "include"
            : "block",
        // Canonical parsing emits `agent` only inside an authenticated owner
        // turn; replies to non-owner input retain the turn's untrusted taint.
        acceptProvenance: (provenance) =>
          provenance.originClass === "owner" || provenance.originClass === "agent",
      });
      if (scan.status === "snapshot-changed") {
        legacyProgress.push({ source: source.stateKey, status: "snapshot-changed" });
      } else if (scan.fileState?.legacyUncertainContentIndexes && scan.status !== "scanned") {
        legacyProgress.push(
          legacyPositionReport(source.stateKey, scan.fileState.legacyUncertainContentIndexes),
        );
      }
      if (scan.status !== "scanned" || !scan.fileState) {
        for (const hash of scan.uncertainHashes ?? []) {
          held.add(hash);
        }
        continue;
      }
      const byLine = new Map(
        scan.candidates.map((candidate) => [candidate.hash, candidate.contentIndex] as const),
      );
      pending = {
        stateKey: source.stateKey,
        revision,
        fileState: scan.fileState,
        endIndex: Math.min(scan.scannedEndIndex, scan.progressBlockIndex ?? Infinity),
        byLine,
        uncertainHashes: scan.uncertainHashes ?? [],
        byTime: new Map(
          scan.candidates
            .toSorted(compareSessionBackfillCandidates)
            .map((candidate) => [candidate.hash, candidate]),
        ),
      };
    }
    for (const hash of pending.uncertainHashes) {
      held.add(hash);
    }
    scans.set(sourceKey, pending);
  }
  for (const pending of scans.values()) {
    if (held.size) {
      const copies: number[] = [];
      for (const [hash, index] of pending.byLine) {
        if (held.has(hash)) {
          copies.push(index);
          pending.uncertainHashes.push(hash);
          pending.byLine.delete(hash);
          pending.byTime.delete(hash);
        }
      }
      if (copies.length) {
        pending.fileState = {
          ...pending.fileState,
          legacyUncertainContentIndexes: [
            ...(pending.fileState.legacyUncertainContentIndexes ?? []),
            ...copies,
          ].toSorted((a, b) => a - b),
        };
      }
    }
    if (pending.fileState.legacyUncertainContentIndexes) {
      legacyProgress.push(
        legacyPositionReport(pending.stateKey, pending.fileState.legacyUncertainContentIndexes),
      );
    }
    let count = 0;
    for (const candidate of pending.byTime.values()) {
      if (!candidates.has(candidate.hash)) {
        candidates.set(candidate.hash, candidate);
      }
      if (++count === perFileCap) {
        break;
      }
    }
  }
  const selected = [...candidates.values()]
    .toSorted(compareSessionBackfillCandidates)
    .slice(0, SESSION_INGESTION_MAX_MESSAGES_PER_SWEEP);
  const byDay = new Map<string, SessionIngestionCandidate[]>();
  for (const candidate of selected) {
    const bucket = byDay.get(candidate.day) ?? [];
    bucket.push(candidate);
    byDay.set(candidate.day, bucket);
  }
  if (params.drain) {
    params.drain.scans = scans;
  }
  return { byDay, scans, legacyProgress };
}

function legacyPositionReport(source: string, uncertainContentIndexes: number[]) {
  return {
    source,
    status: "positions-only" as const,
    ...(uncertainContentIndexes.length ? { uncertainContentIndexes } : {}),
  };
}

function summarizeDay(day: string, candidates: SessionIngestionCandidate[]): SessionBackfillDay {
  return {
    day,
    candidateCount: candidates.length,
    topCandidates: candidates
      .slice(0, SESSION_BACKFILL_TOP_CANDIDATE_LIMIT)
      .map((entry) => entry.snippet),
  };
}

async function buildSessionBackfillDiaryEntries(params: {
  agentId: string;
  days: Array<{ day: string; candidates: SessionIngestionCandidate[] }>;
  rem?: boolean;
}) {
  const origins: MemoryEntryOrigin[] = [];
  const markLine = (day: string, line: string, sources: SessionIngestionCandidate[]) => {
    // Diary dedupe keeps identical day/text blocks; their marker must accumulate every source.
    const entryKey = `memory:session-backfill:${hashMemoryContent(JSON.stringify([day, line]))}`;
    for (const source of sources) {
      const origin = source.sessionOrigin;
      if (origin) {
        origins.push({
          entryKey,
          ...origin,
          sessionKey: origin.sessionKey ?? null,
          originClass: source.provenance.originClass,
          observedAt: source.provenance.observedAt,
        });
      }
    }
    return `${buildPromotionMarker(entryKey)}\n${line}`;
  };
  const entries = params.days.map(({ day, candidates }) => {
    let bodyLines: string[] | undefined;
    if (params.rem) {
      const relPath = `memory/${day}.md`;
      const file = previewGroundedRemForFile({
        relPath,
        content: `## Session transcript\n\n${candidates.map((candidate) => candidate.rendered).join("\n")}\n`,
        formatItem: (line, refs) =>
          markLine(
            day,
            line,
            candidates.filter((_, index) =>
              refs.some((ref) => {
                // The virtual markdown input has a heading and blank line before its candidates.
                const [start, end = start] = ref
                  .slice(relPath.length + 1)
                  .split("-")
                  .map(Number);
                return index + 3 >= start! && index + 3 <= end!;
              }),
            ),
          ),
      });
      if (
        file.facts.length ||
        file.reflections.length ||
        file.memoryImplications.length ||
        file.candidates.length
      ) {
        bodyLines = file.renderedMarkdown.replace(/^##\s+/gm, "").split("\n");
      }
    }
    bodyLines ??= [
      `Session backfill found ${candidates.length} trusted candidate${candidates.length === 1 ? "" : "s"}.`,
      ...candidates
        .slice(0, SESSION_BACKFILL_TOP_CANDIDATE_LIMIT)
        .map((candidate) => markLine(day, `- ${candidate.snippet}`, [candidate])),
    ];
    return { isoDay: day, sourcePath: `memory/.dreams/session-corpus/${day}.txt`, bodyLines };
  });
  // Reserve lineage before publication, even when subsequent corpus/staging work fails.
  await recordMemoryEntryOrigins({ agentId: params.agentId, origins });
  return entries;
}

function coalesceBackfillClaims(
  results: Array<MemorySearchResult & { sessionOrigin?: SessionEntryOrigin }>,
) {
  const claims = new Map<
    string,
    Pick<MemorySearchResult, "path" | "startLine" | "endLine" | "snippet">
  >();
  return results.flatMap((result) => {
    const snippet = result.snippet.replace(/^(?:Assistant|User):\s*/i, "").trim();
    const key = snippet.replace(/\s+/g, " ").toLowerCase();
    if (!key) {
      return [];
    }
    const claim = claims.get(key) ?? {
      path: result.path,
      startLine: result.startLine,
      endLine: result.endLine,
      snippet,
    };
    claims.set(key, claim);
    // Share the first citation for query/day dedupe, but retain each source's
    // identity so coalescing a claim cannot discard its deletion lineage.
    return [{ ...result, ...claim }];
  });
}

async function applySessionBackfillDays(params: {
  workspaceDir: string;
  days: Array<{ day: string; candidates: SessionIngestionCandidate[] }>;
  nowMs: number;
  timezone?: string;
}): Promise<number> {
  const before = await readShortTermRecallEntries({
    workspaceDir: params.workspaceDir,
    nowMs: params.nowMs,
  });
  for (const day of params.days) {
    const results = await appendSessionCorpusLines({
      workspaceDir: params.workspaceDir,
      day: day.day,
      lines: day.candidates,
    });
    const grounded = coalesceBackfillClaims(results);
    if (grounded.length === 0) {
      continue;
    }
    await recordShortTermRecalls({
      workspaceDir: params.workspaceDir,
      query: `${SESSION_BACKFILL_QUERY_PREFIX}:${day.day}`,
      signalType: "grounded",
      results: grounded.map((result) => ({
        source: "memory",
        path: result.path,
        startLine: result.startLine,
        endLine: result.endLine,
        snippet: result.snippet,
        score: SESSION_INGESTION_SCORE,
        dayBucket: day.day,
        provenance: result.provenance,
        sessionOrigin: result.sessionOrigin,
      })),
      dedupeByQueryPerDay: true,
      nowMs: params.nowMs,
      ...(params.timezone !== undefined ? { timezone: params.timezone } : {}),
    });
  }
  const after = await readShortTermRecallEntries({
    workspaceDir: params.workspaceDir,
    nowMs: params.nowMs,
  });
  return Math.max(0, after.length - before.length);
}

export async function executeSessionBackfillBatch(
  params: RunSessionBackfillParams,
  drain?: SessionBackfillDrain,
): Promise<SessionBackfillExecution> {
  const workspaceDir = params.workspaceDir.trim();
  if (!workspaceDir) {
    throw new Error("Memory session-backfill requires a resolvable workspace directory.");
  }
  if (params.rem && params.apply) {
    throw new Error("Memory session-backfill --rem cannot be combined with --apply.");
  }
  // Acquire/release the workspace lease outside request authority so accepted cleanup settles.
  const run = () => executeSessionBackfillBatchCore({ ...params, workspaceDir }, drain);
  const assertCurrent = params.assertCurrent;
  const execute = assertCurrent ? () => withMemoryMutationAuthority(assertCurrent, run) : run;
  return params.apply || params.rem || params.rollback
    ? withMemoryWorkspaceLock(workspaceDir, execute)
    : execute();
}

async function executeSessionBackfillBatchCore(
  params: RunSessionBackfillParams,
  drain?: SessionBackfillDrain,
): Promise<SessionBackfillExecution> {
  const workspaceDir = params.workspaceDir;
  const nowMs = Number.isFinite(params.nowMs) ? (params.nowMs as number) : Date.now();
  if (params.rollback) {
    // Backfill diary markers and grounded-only candidates are a shared artifact
    // class with rem-backfill; the stable removal APIs intentionally clear both.
    const removals = [
      removeBackfillDiaryEntries({ workspaceDir }),
      removeGroundedShortTermCandidates({ workspaceDir }),
    ] as const;
    try {
      const [diary, staged] = await Promise.all(removals);
      const rewind = await rewindSessionBackfillIngestionState({
        workspaceDir,
        agentId: params.agentId,
      });
      if (!rewind.completeCoverage && (diary.removed > 0 || staged.removed > 0)) {
        // Applies from before the rewind journal shipped have no owned offsets to restore.
        // Without this agent-scoped reset, rollback deletes artifacts but re-apply finds nothing.
        await resetSessionBackfillIngestionState({ workspaceDir, agentId: params.agentId });
      }
      await markSessionBackfillRewindBaseline({ workspaceDir, agentId: params.agentId });
      return {
        result: {
          agentId: params.agentId,
          workspaceDir,
          applied: false,
          rem: false,
          days: [],
          candidateCount: 0,
          stagedEntries: 0,
          writtenDiaryEntries: 0,
          replacedDiaryEntries: 0,
          rollback: {
            removedDiaryEntries: diary.removed,
            removedStagedEntries: staged.removed,
          },
        },
        continuation: { advanced: false, hasMore: false },
      };
    } finally {
      // Keep request authority and the workspace lease until both accepted removals settle.
      await Promise.allSettled(removals);
    }
  }

  const { from, to, limitDays } = normalizeSessionBackfillSelection(params);
  const state = await readSessionIngestionState(workspaceDir);
  const sources = await listSessionBackfillSources({
    agentId: params.agentId,
    archiveFiles: params.archiveFiles ?? [],
    admissionPolicy: resolveAdmissionPolicy(params.pluginConfig),
  });
  const collected = await collectSessionBackfillCandidates({
    workspaceDir,
    sources,
    files: state.files,
    seenMessages: state.seenMessages,
    drain,
    ...(from !== undefined ? { from } : {}),
    ...(to !== undefined ? { to } : {}),
    ...(params.timezone !== undefined ? { timezone: params.timezone } : {}),
  });
  const selectedDays = [...collected.byDay.keys()]
    .toSorted()
    .slice(0, limitDays)
    .map((day) => ({ day, candidates: collected.byDay.get(day) ?? [] }));
  const days = selectedDays.map((entry) => summarizeDay(entry.day, entry.candidates));
  const candidateCount = days.reduce((sum, day) => sum + day.candidateCount, 0);
  const selectedHashes = selectedDays.flatMap((day) =>
    day.candidates.map((candidate) => candidate.hash),
  );
  const consumed: SessionIngestionCandidate[] = [];
  const nextFiles = { ...state.files };
  let hasMore = false;
  for (const scan of collected.scans.values()) {
    const stagedLines: number[] = [];
    for (const hash of selectedHashes) {
      const physical = scan.byTime.get(hash);
      if (physical) {
        consumed.push(physical);
        stagedLines.push(physical.contentIndex);
        scan.byTime.delete(hash);
        scan.byLine.delete(hash);
      }
    }
    hasMore ||= scan.byTime.size > 0;
    scan.fileState = advanceSessionIngestionCheckpoint(
      scan.fileState,
      Math.min(scan.endIndex, scan.byLine.values().next().value ?? Infinity),
      stagedLines,
    );
    nextFiles[scan.stateKey] = scan.fileState;
  }
  const continuation = { advanced: Boolean(params.apply) && candidateCount > 0, hasMore };
  let writtenDiaryEntries = 0;
  let replacedDiaryEntries = 0;
  let stagedEntries = 0;

  if (selectedDays.length > 0 && (params.rem || params.apply)) {
    const diaryEntries = await buildSessionBackfillDiaryEntries({
      agentId: params.agentId,
      days: selectedDays,
      rem: params.rem,
    });
    const diary = await writeBackfillDiaryEntries({
      workspaceDir,
      workspaceFileMode: params.workspaceFileMode,
      entries: diaryEntries,
      preserveExisting: true,
      ...(params.timezone !== undefined ? { timezone: params.timezone } : {}),
    });
    writtenDiaryEntries = diary.written;
    replacedDiaryEntries = diary.replaced;
  }

  if (params.apply) {
    // Reserve every physical position for rollback before appending the shared line.
    await recordSessionBackfillRewindBatch({
      workspaceDir,
      candidates: consumed.map(({ contentIndex, hash, scope, stateKey }) => ({
        contentIndex,
        hash,
        scope,
        stateKey,
      })),
    });
    if (selectedDays.length > 0) {
      stagedEntries = await applySessionBackfillDays({
        workspaceDir,
        days: selectedDays,
        nowMs,
        ...(params.timezone !== undefined ? { timezone: params.timezone } : {}),
      });
    }
    const nextSeenMessages = { ...state.seenMessages };
    const hashesByScope = new Map<string, string[]>();
    for (const { scope, hash } of consumed) {
      const hashes = hashesByScope.get(scope) ?? [];
      hashes.push(hash);
      hashesByScope.set(scope, hashes);
    }
    for (const [scope, hashes] of hashesByScope) {
      nextSeenMessages[scope] = mergeTrackedMessageHashes(nextSeenMessages[scope] ?? [], hashes);
    }
    await writeSessionIngestionState(workspaceDir, {
      ...state,
      files: nextFiles,
      seenMessages: trimTrackedSessionScopes(nextSeenMessages),
    });
  }

  return {
    result: {
      agentId: params.agentId,
      workspaceDir,
      applied: Boolean(params.apply),
      ...(collected.legacyProgress.length ? { legacyProgress: collected.legacyProgress } : {}),
      rem: Boolean(params.rem),
      days,
      candidateCount,
      stagedEntries,
      writtenDiaryEntries,
      replacedDiaryEntries,
    },
    continuation,
  };
}

// The CLI owns drain-to-completion. Cursor-driven clients must keep using
// executeSessionBackfillBatch so one request remains one bounded transaction.
export async function runSessionBackfill(
  params: RunSessionBackfillParams,
): Promise<SessionBackfillResult> {
  if (!params.apply || params.rollback) {
    return (await executeSessionBackfillBatch(params)).result;
  }

  const drain: SessionBackfillDrain = {};
  return await drainSessionBackfill({
    executeBatch: () => executeSessionBackfillBatch(params, drain),
  });
}
