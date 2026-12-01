import fs from "node:fs/promises";
import path from "node:path";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import {
  listSessionTranscriptCorpusEntriesForAgent,
  loadMemorySessionMetadataBatchAsync,
  sessionPathForFile,
  statSessionEntry,
  type SessionTranscriptCorpusEntry,
} from "openclaw/plugin-sdk/memory-core-host-engine-sessions";
import type { MemorySearchResult } from "openclaw/plugin-sdk/memory-core-host-runtime-files";
import { resolveMemoryDreamingWorkspaces } from "openclaw/plugin-sdk/memory-core-host-status";
import {
  appendRegularFile,
  assertNoSymlinkParentsSync,
  root,
} from "openclaw/plugin-sdk/security-runtime";
import {
  asNullableRecord,
  normalizeTrimmedStringList,
  uniqueStrings,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  SESSION_INGESTION_MAX_TRACKED_MESSAGES_PER_SESSION,
  hasHeldSessionHistory,
  type LegacyEntryHold,
  type SessionIngestionFileState,
} from "./dreaming-ingestion-state.js";
import { normalizeMemoryCoreWorkspaceKey } from "./dreaming-state.js";
import { findForgottenMemorySessionIds } from "./memory-entry-origins.js";
import { captureMemoryMutationAuthority } from "./memory-mutation-authority.js";
import { getMemoryWorkspaceMaintenance } from "./memory-workspace-files.js";
import { holdMatchingSessionCopies, mergeHeldEntryIds } from "./session-ingestion-holds.js";
import {
  scanSessionEntryLines,
  type SessionLineSelection,
  type SessionIngestionSource,
  type SessionIngestionMessage,
  type SessionIngestionCandidate,
  type SessionEntryOrigin,
  type LegacySessionLine,
} from "./session-ingestion-lines.js";

export const SESSION_CORPUS_RELATIVE_DIR = path.join("memory", ".dreams", "session-corpus");
export const SESSION_INGESTION_SCORE = 0.58;
export const SESSION_INGESTION_MAX_MESSAGES_PER_SWEEP = 240;
const SESSION_INGESTION_MAX_MESSAGES_PER_FILE = 80;
const SESSION_INGESTION_MIN_MESSAGES_PER_FILE = 12;
const SESSION_INGESTION_MAX_TRACKED_SCOPES = 2048;
export type SessionAdmissionPolicy = {
  hookExternalContentSources: string[];
  channels: string[];
  chatTypes: string[];
};

type SessionIngestionScan = {
  status: "absent" | "excluded" | "unavailable" | "unchanged" | "scanned";
  candidates: SessionIngestionCandidate[];
  fileState?: SessionIngestionFileState;
  progressBlockIndex?: number;
};

function resolveSessionAgentsForWorkspace(params: {
  cfg: OpenClawConfig;
  workspaceDir: string;
}): string[] {
  const { cfg, workspaceDir } = params;
  const target = normalizeMemoryCoreWorkspaceKey(workspaceDir);
  const workspaces = resolveMemoryDreamingWorkspaces(cfg);
  const match = workspaces.find(
    (entry) => normalizeMemoryCoreWorkspaceKey(entry.workspaceDir) === target,
  );
  if (!match) {
    return [];
  }
  return uniqueStrings(match.agentIds.filter((agentId) => agentId.trim().length > 0)).toSorted();
}

export function resolveSessionIngestionFileCap(sourceCount: number): number {
  return Math.min(
    SESSION_INGESTION_MAX_MESSAGES_PER_FILE,
    Math.max(
      SESSION_INGESTION_MIN_MESSAGES_PER_FILE,
      Math.ceil(SESSION_INGESTION_MAX_MESSAGES_PER_SWEEP / Math.max(1, sourceCount)),
    ),
  );
}

function buildSessionScope(agentId: string, sessionId: string): string {
  return `${agentId}:${sessionId}`;
}

function sessionPathFromCorpus(entry: SessionTranscriptCorpusEntry): string {
  return entry.transcriptSource === "sqlite"
    ? path.join("sessions", entry.agentId, entry.sessionId).replace(/\\/g, "/")
    : sessionPathForFile(entry.sessionFile);
}

export function sessionIngestionSourceFromCorpus(
  entry: SessionTranscriptCorpusEntry,
  purpose: "dreaming" | "backfill",
): SessionIngestionSource | null {
  const sessionPath = sessionPathFromCorpus(entry);
  if (
    entry.sessionKind !== "interactive" ||
    (purpose === "dreaming"
      ? entry.artifactKind !== "active-session" ||
        /\.checkpoint\..+\.jsonl$/i.test(path.basename(entry.sessionFile))
      : entry.generatedByDreamingNarrative || entry.generatedByCronRun)
  ) {
    return null;
  }
  const scope =
    entry.transcriptSource === "sqlite"
      ? `${entry.agentId}:${sessionPath}`
      : buildSessionScope(entry.agentId, entry.sessionId);
  return {
    agentId: entry.agentId,
    absolutePath: entry.sessionFile,
    foreign: false,
    contentRevision: entry.contentRevision,
    sessionPath,
    stateKey: `${entry.agentId}:${sessionPath}`,
    scope,
    sessionOrigin: {
      agentId: entry.agentId,
      sessionId: entry.sessionId,
      ...(entry.sessionKey ? { sessionKey: entry.sessionKey } : {}),
    },
    buildOptions: {
      sessionKind: "interactive",
      ...(entry.transcriptSource === "sqlite"
        ? { agentId: entry.agentId, sessionId: entry.sessionId }
        : {}),
      ...(entry.sessionKey ? { sessionKey: entry.sessionKey } : {}),
      ...(entry.storePath ? { storePath: entry.storePath } : {}),
      ...(entry.updatedAtMs !== undefined ? { updatedAtMs: entry.updatedAtMs } : {}),
      ...(entry.generatedByDreamingNarrative ? { generatedByDreamingNarrative: true } : {}),
      ...(entry.generatedByCronRun ? { generatedByCronRun: true } : {}),
    },
  };
}

export function resolveAdmissionPolicy(
  pluginConfig?: Record<string, unknown>,
): SessionAdmissionPolicy | undefined {
  const exclusions = asNullableRecord(
    asNullableRecord(pluginConfig?.memoryPolicy)?.excludeSessions,
  );
  if (!exclusions) {
    return undefined;
  }
  const policy = {
    hookExternalContentSources: normalizeTrimmedStringList(exclusions.hookExternalContentSources),
    channels: normalizeTrimmedStringList(exclusions.channels),
    chatTypes: normalizeTrimmedStringList(exclusions.chatTypes),
  };
  return Object.values(policy).some((entries) => entries.length > 0) ? policy : undefined;
}

export async function sessionExclusionReasons(
  sources: readonly SessionIngestionSource[],
  policy: SessionAdmissionPolicy | undefined,
  forgottenSessionIds: ReadonlySet<string>,
): Promise<ReadonlyMap<SessionIngestionSource, string>> {
  const reasons = new Map<SessionIngestionSource, string>();
  const scopes = new Map<
    string,
    {
      agentId: string;
      storePath?: string;
      sessions: Array<{ source: SessionIngestionSource; sessionId: string; sessionKey?: string }>;
    }
  >();
  for (const source of sources) {
    if (!source.sessionOrigin) {
      continue;
    }
    const { agentId, sessionId, sessionKey } = source.sessionOrigin;
    if (forgottenSessionIds.has(sessionId)) {
      reasons.set(source, "forgotten");
      continue;
    }
    if (!policy) {
      continue;
    }
    const storePath = source.buildOptions.storePath;
    const key = JSON.stringify([agentId, storePath]);
    const scope = scopes.get(key);
    const session = { source, sessionId, sessionKey };
    if (scope) {
      scope.sessions.push(session);
    } else {
      scopes.set(key, { agentId, storePath, sessions: [session] });
    }
  }
  if (!policy) {
    return reasons;
  }
  // Resolve each store as one batch before applying its exclusion policy.
  for (const scope of scopes.values()) {
    const metadata = new Map(
      (
        await loadMemorySessionMetadataBatchAsync({
          agentId: scope.agentId,
          storePath: scope.storePath,
          sessions: scope.sessions.map(({ sessionId, sessionKey }) => ({ sessionId, sessionKey })),
        })
      ).map((entry) => [entry.sessionId, entry]),
    );
    for (const { source, sessionId, sessionKey } of scope.sessions) {
      const entry = metadata.get(sessionId);
      if (!entry || (sessionKey !== undefined && entry.sessionKey !== sessionKey)) {
        continue;
      }
      const reason =
        entry.hookExternalContentSource &&
        policy.hookExternalContentSources.includes(entry.hookExternalContentSource)
          ? `hookExternalContentSource:${entry.hookExternalContentSource}`
          : entry.channel && policy.channels.includes(entry.channel)
            ? `channel:${entry.channel}`
            : entry.chatType && policy.chatTypes.includes(entry.chatType)
              ? `chatType:${entry.chatType}`
              : undefined;
      if (reason) {
        reasons.set(source, reason);
      }
    }
  }
  return reasons;
}

export async function listLiveSessionIngestionSources(params: {
  cfg: OpenClawConfig;
  workspaceDir: string;
  files: Record<string, SessionIngestionFileState>;
  admissionPolicy?: SessionAdmissionPolicy;
}) {
  const agentIds = resolveSessionAgentsForWorkspace(params);
  const nextFiles = { ...params.files };
  const sources: SessionIngestionSource[] = [];
  const archives: SessionIngestionSource[] = [];
  for (const agentId of agentIds) {
    const knownStateKeys = new Set<string>();
    const corpus = await listSessionTranscriptCorpusEntriesForAgent(agentId, {
      config: params.cfg,
      includeRetainedSqlite: true,
      includeContentRevision: false,
    });
    const forgottenSessionIds = await findForgottenMemorySessionIds({
      agentId,
      sessionIds: corpus.map((entry) => entry.sessionId),
    });
    const selectedSources: SessionIngestionSource[] = [];
    const retained: SessionIngestionSource[] = [];
    for (const entry of corpus) {
      knownStateKeys.add(`${entry.agentId}:${sessionPathFromCorpus(entry)}`);
      const source = sessionIngestionSourceFromCorpus(entry, "dreaming");
      if (source) {
        selectedSources.push(source);
      } else if (entry.transcriptSource !== "sqlite") {
        const previous = params.files[`${agentId}:sessions/${agentId}/${entry.sessionId}`];
        if (previous && !previous.entryIdsHash) {
          const archive = sessionIngestionSourceFromCorpus(entry, "backfill");
          if (archive) {
            retained.push(archive);
          }
        }
      }
    }
    const excludedReasons = await sessionExclusionReasons(
      [...selectedSources, ...retained],
      params.admissionPolicy,
      forgottenSessionIds,
    );
    archives.push(...retained.filter((source) => !excludedReasons.has(source)));
    for (const source of selectedSources) {
      const excludedReason = excludedReasons.get(source);
      if (excludedReason) {
        // Record exclusion before reading transcript content; the empty
        // fingerprint makes removing the policy re-admit this session.
        const previous = params.files[source.stateKey];
        nextFiles[source.stateKey] =
          excludedReason !== "forgotten" && previous && hasHeldSessionHistory(previous)
            ? { ...previous, excludedReason }
            : {
                mtimeMs: source.buildOptions.updatedAtMs ?? 0,
                size: 0,
                contentHash: "",
                lineCount: 0,
                lastContentLine: 0,
                excludedReason,
              };
        continue;
      }
      sources.push(source);
    }
    // Prune ordinary stale checkpoints. An absent source can still identify a held turn in a copy.
    for (const stateKey of Object.keys(nextFiles)) {
      if (
        stateKey.startsWith(`${agentId}:`) &&
        !knownStateKeys.has(stateKey) &&
        !hasHeldSessionHistory(nextFiles[stateKey])
      ) {
        delete nextFiles[stateKey];
      }
    }
  }

  return { sortedSources: sources.toSorted(compareSessionIngestionSources), nextFiles, archives };
}

export function foreignSessionIngestionSource(
  agentId: string,
  archiveFile: string,
): SessionIngestionSource {
  const absolutePath = path.resolve(archiveFile);
  const normalizedPath = absolutePath.replaceAll("\\", "/");
  return {
    agentId,
    absolutePath,
    foreign: true,
    sessionPath: sessionPathForFile(absolutePath),
    stateKey: `session-backfill:${normalizedPath}`,
    scope: `archive:${agentId}:${normalizedPath}`,
    buildOptions: { sessionKind: "interactive" },
  };
}

async function statSessionSource(source: SessionIngestionSource) {
  if (source.buildOptions.agentId && source.buildOptions.storePath) {
    try {
      const stat = await statSessionEntry(source.absolutePath, source.buildOptions);
      return stat
        ? {
            mtimeMs: Math.floor(Math.max(0, stat.revisionMs ?? stat.mtimeMs)),
            size: Math.floor(stat.size),
          }
        : null;
    } catch {
      return undefined;
    }
  }
  const stat = await fs.stat(source.absolutePath).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  });
  return stat
    ? { mtimeMs: Math.floor(Math.max(0, stat.mtimeMs)), size: Math.floor(stat.size) }
    : null;
}

export type LegacySessionProgressReader = (params: {
  file: SessionIngestionFileState;
  source: SessionIngestionSource;
  previous: SessionIngestionFileState;
  observedPrefixIds: string | undefined;
  lines: LegacySessionLine[];
  seen: ReadonlySet<string>;
}) => Promise<{ file: SessionIngestionFileState; adoptCopies?: () => void }>;

export function compareSessionIngestionSources(
  left: SessionIngestionSource,
  right: SessionIngestionSource,
): number {
  return (
    left.agentId.localeCompare(right.agentId) || left.sessionPath.localeCompare(right.sessionPath)
  );
}

export function sessionHoldScope(source: SessionIngestionSource): string {
  const origin = source.sessionOrigin;
  return origin ? JSON.stringify([origin.agentId, origin.sessionId]) : source.scope;
}

export async function scanSessionIngestionSource(
  params: SessionLineSelection & {
    previous?: SessionIngestionFileState;
    verifyContent?: boolean;
    knownHolds?: readonly LegacyEntryHold[];
    readLegacyProgress: LegacySessionProgressReader;
  },
): Promise<SessionIngestionScan> {
  const emptyScan = (
    status: SessionIngestionScan["status"],
    fileState?: SessionIngestionFileState,
  ): SessionIngestionScan => ({
    status,
    candidates: [],
    ...(fileState ? { fileState } : {}),
  });
  const fingerprint = await statSessionSource(params.source);
  if (fingerprint === null) {
    return emptyScan("absent");
  }
  const needsHoldWitness =
    params.previous?.legacyUncertainContentIndexes?.length && !params.previous.legacyEntryHold;
  if (
    !hasHeldSessionHistory(params.previous) &&
    !params.verifyContent &&
    fingerprint &&
    params.previous?.mtimeMs === fingerprint.mtimeMs &&
    params.previous.size === fingerprint.size &&
    params.previous.entryIdsHash !== undefined &&
    params.previous.contentHash.length > 0 &&
    params.previous.lastContentLine >= params.previous.lineCount
  ) {
    return emptyScan("unchanged", params.previous);
  }
  // Appends usually keep the checkpoint's prefix: scan from its end while streaming, and only
  // rescan from the start when the completed export shows the prefix changed.
  const previous =
    params.previous?.contentHash || params.previous?.lineCount ? params.previous : undefined;
  const first = await scanSessionEntryLines(params, { previous });
  if (!first) {
    // Tolerant readers collapse transient failures to null. The stat boundary
    // above owns absence, so retain any prior checkpoint here.
    return emptyScan("unavailable", params.previous);
  }
  const { summary, file } = first;
  const sameExport = (other: typeof first) =>
    other.file.contentHash === file.contentHash &&
    other.file.entryIdsHash === file.entryIdsHash &&
    other.file.size === file.size;
  const terminalState = { ...file, lastContentLine: summary.lineCount };
  if (summary.generatedByDreamingNarrative || summary.generatedByCronRun) {
    return emptyScan(
      "excluded",
      hasHeldSessionHistory(params.previous) ? params.previous : terminalState,
    );
  }
  if (
    !needsHoldWitness &&
    !params.previous?.excludedReason &&
    params.previous?.mtimeMs === file.mtimeMs &&
    params.previous.size === file.size &&
    params.previous.contentHash === terminalState.contentHash &&
    params.previous.entryIdsHash === file.entryIdsHash &&
    params.previous.lineCount === summary.lineCount &&
    params.previous.lastContentLine >= summary.lineCount
  ) {
    return emptyScan("unchanged", params.previous);
  }
  const sameLength = previous?.lineCount === summary.lineCount;
  const contentMatches =
    previous &&
    previous.lineCount <= summary.lineCount &&
    previous.contentHash === (sameLength ? summary.hash : summary.prefixHash);
  const observedPrefixIds = sameLength ? file.entryIdsHash : first.prefixIdsHash;
  const previousSnapshotMatches =
    contentMatches && (!previous.entryIdsHash || previous.entryIdsHash === observedPrefixIds);
  let carried = previousSnapshotMatches ? previous : undefined;
  // Identical ordered IDs still bind release receipts to these positions after a text edit.
  // Rebuild completion from the surviving seen/journal and corpus instead of carrying the cursor.
  const editedImport =
    previous?.entryIdsHash &&
    !previousSnapshotMatches &&
    previous.legacyUncertainContentIndexes?.length === 0 &&
    !hasHeldSessionHistory(previous);
  let legacyLines = first.legacyLines;
  if (editedImport) {
    const evidence = await scanSessionEntryLines(params, { legacyLineCount: previous.lineCount });
    if (!evidence || !sameExport(evidence)) {
      return emptyScan("unavailable", previous);
    }
    legacyLines = evidence.legacyLines;
  }
  const rewitness =
    previous &&
    !previousSnapshotMatches &&
    (!previous.contentHash || !previous.entryIdsHash || hasHeldSessionHistory(previous));
  if (rewitness) {
    // Nothing in the replacement is proven new. Witness it for the next append; don't transplant offsets.
    carried = {
      ...terminalState,
      legacyRewrite: {
        heldLines: summary.lineCount,
        witness: terminalState.contentHash + file.entryIdsHash,
      },
      ...(previous.legacyEntryHold ? { legacyEntryHold: previous.legacyEntryHold } : {}),
    };
  }
  let scan = first;
  let adoptCopies: (() => void) | undefined;
  if (legacyLines && previous && (previousSnapshotMatches || editedImport)) {
    const progress = await params.readLegacyProgress({
      file: { ...terminalState, lastContentLine: carried?.lastContentLine ?? 0 },
      source: params.source,
      previous,
      observedPrefixIds,
      seen: new Set(params.seenMessages[params.source.scope]),
      lines: legacyLines,
    });
    carried = progress.file;
    adoptCopies = progress.adoptCopies;
  }
  if (
    rewitness ||
    legacyLines ||
    (!previousSnapshotMatches &&
      previous &&
      (previous.lastContentLine > 0 || previous.completedRanges?.length) &&
      summary.lineCount > 0)
  ) {
    const rescan = await scanSessionEntryLines(params, {
      previous: carried,
      collectHeldIds: Boolean(rewitness || legacyLines) || !carried?.legacyEntryHold,
    });
    // A transcript that changed between both reads retries from its checkpoint next sweep.
    if (!rescan || !sameExport(rescan)) {
      return emptyScan("unavailable", params.previous);
    }
    scan = rescan;
    adoptCopies?.();
  }
  const scope = sessionHoldScope(params.source);
  const savedHold = hasHeldSessionHistory(carried)
    ? mergeHeldEntryIds(carried?.legacyEntryHold, scope, scan.heldIds)
    : undefined;
  const { candidates } = scan;
  const fileState = {
    ...terminalState,
    lastContentLine: scan.file.lastContentLine,
    ...(carried?.legacyRewrite ? { legacyRewrite: carried.legacyRewrite } : {}),
    ...(savedHold ? { legacyEntryHold: savedHold } : {}),
    ...(carried?.completedRanges ? { completedRanges: carried.completedRanges } : {}),
    ...(carried?.legacyUncertainContentIndexes
      ? { legacyUncertainContentIndexes: carried.legacyUncertainContentIndexes }
      : {}),
  };
  const copied = new Set<SessionIngestionCandidate>();
  const nextFile = holdMatchingSessionCopies(
    fileState,
    scope,
    params.knownHolds,
    candidates,
    (candidate) => copied.add(candidate),
  );
  return {
    status: "scanned",
    candidates: copied.size ? candidates.filter((candidate) => !copied.has(candidate)) : candidates,
    fileState: nextFile,
    ...(scan.progressBlockIndex !== undefined
      ? { progressBlockIndex: scan.progressBlockIndex }
      : {}),
  };
}

export function mergeTrackedMessageHashes(existing: string[], additions: string[]): string[] {
  const merged = [...new Set([...existing, ...additions])];
  return merged.slice(-SESSION_INGESTION_MAX_TRACKED_MESSAGES_PER_SESSION);
}

export function trimTrackedSessionScopes(seenMessages: Record<string, string[]>) {
  const keep = new Set(
    Object.keys(seenMessages).toSorted().slice(-SESSION_INGESTION_MAX_TRACKED_SCOPES),
  );
  return Object.fromEntries(Object.entries(seenMessages).filter(([scope]) => keep.has(scope)));
}

export async function appendSessionCorpusLines(params: {
  workspaceDir: string;
  day: string;
  lines: SessionIngestionMessage[];
}): Promise<Array<MemorySearchResult & { sessionOrigin?: SessionEntryOrigin }>> {
  if (params.lines.length === 0) {
    return [];
  }
  const relativePath = path.posix.join("memory", ".dreams", "session-corpus", `${params.day}.txt`);
  const absolutePath = path.join(
    params.workspaceDir,
    SESSION_CORPUS_RELATIVE_DIR,
    `${params.day}.txt`,
  );
  const content = `${params.lines.map((entry) => entry.rendered).join("\n")}\n`;
  const files = getMemoryWorkspaceMaintenance(params.workspaceDir);
  const assertCurrent = captureMemoryMutationAuthority();
  assertCurrent?.();
  const existingLines = files
    ? await files.appendCorpus(absolutePath, content, assertCurrent)
    : await appendSessionCorpusText(absolutePath, content);
  return params.lines.map((entry, index) => ({
    path: relativePath,
    startLine: existingLines + index + 1,
    endLine: existingLines + index + 1,
    score: SESSION_INGESTION_SCORE,
    snippet: entry.snippet,
    source: "memory",
    provenance: entry.provenance,
    ...(entry.sessionOrigin ? { sessionOrigin: entry.sessionOrigin } : {}),
  }));
}

/** Native file append; session admission and checkpoints stay with the caller. */
export async function appendSessionCorpusText(filePath: string, content: string): Promise<number> {
  const assertCurrent = captureMemoryMutationAuthority();
  assertCurrent?.();
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const existing = await fs.readFile(filePath, "utf-8").catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return "";
    }
    throw error;
  });
  const normalized = existing.replace(/\r\n/g, "\n");
  const existingLines = normalized
    ? (normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized).split("\n").length
    : 0;
  if (assertCurrent) {
    const assertAppendCurrent = () => {
      assertCurrent();
      assertNoSymlinkParentsSync({
        rootDir: path.parse(path.resolve(filePath)).root,
        targetPath: path.dirname(filePath),
        allowMissing: false,
        allowRootChildSymlink: true,
        requireDirectories: true,
        messagePrefix: "Refusing to append under",
      });
    };
    assertAppendCurrent();
    const directory = await root(path.dirname(filePath), {
      hardlinks: "reject",
      symlinks: "reject",
      mode: 0o600,
      assertBeforeMutation: assertAppendCurrent,
    });
    await directory.append(path.basename(filePath), content, {
      assertBeforeMutation: assertAppendCurrent,
      durable: false,
    });
  } else {
    await appendRegularFile({ filePath, content, rejectSymlinkParents: true });
  }
  return existingLines;
}
