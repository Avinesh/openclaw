import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { truncateUtf16Safe } from "openclaw/plugin-sdk/memory-core-host-engine-foundation";
import {
  loadMemorySessionMetadataBatchAsync,
  sessionPathForFile,
  statSessionEntry,
  streamSessionEntry,
  type SessionEntryPage,
  type SessionTranscriptCorpusEntry,
} from "openclaw/plugin-sdk/memory-core-host-engine-sessions";
import type { MemorySearchResult } from "openclaw/plugin-sdk/memory-core-host-runtime-files";
import {
  formatMemoryDreamingDay,
  resolveMemoryDreamingWorkspaces,
} from "openclaw/plugin-sdk/memory-core-host-status";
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
  type SessionIngestionFileState,
} from "./dreaming-ingestion-state.js";
import { normalizeMemoryCoreWorkspaceKey } from "./dreaming-state.js";
import { captureMemoryMutationAuthority } from "./memory-mutation-authority.js";
import { getMemoryWorkspaceMaintenance } from "./memory-workspace-files.js";

export const SESSION_CORPUS_RELATIVE_DIR = path.join("memory", ".dreams", "session-corpus");
export const SESSION_INGESTION_SCORE = 0.58;
export const SESSION_INGESTION_MAX_MESSAGES_PER_SWEEP = 240;
const SESSION_INGESTION_MAX_MESSAGES_PER_FILE = 80;
const SESSION_INGESTION_MIN_MESSAGES_PER_FILE = 12;
const SESSION_INGESTION_MIN_SNIPPET_CHARS = 12;
const SESSION_INGESTION_MAX_SNIPPET_CHARS = 280;
const SESSION_INGESTION_MAX_TRACKED_SCOPES = 2048;
type BuildSessionEntryOptions = NonNullable<Parameters<typeof streamSessionEntry>[1]>;

export type SessionEntryOrigin = {
  agentId: string;
  sessionId: string;
  sessionKey?: string;
};

export type SessionAdmissionPolicy = {
  hookExternalContentSources: string[];
  channels: string[];
  chatTypes: string[];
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
  hash: string;
  lineNumber: number;
  scope: string;
  stateKey: string;
};

type SessionIngestionScan = {
  status: "absent" | "excluded" | "unavailable" | "unchanged" | "snapshot-changed" | "scanned";
  candidates: SessionIngestionCandidate[];
  fileState?: SessionIngestionFileState;
  progressBlockIndex?: number;
  uncertainHashes?: string[];
  scannedEndIndex: number;
};

type DayDisposition = "include" | "skip" | "block";

export function resolveSessionAgentsForWorkspace(params: {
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

export function sessionIngestionStateKeyFromCorpus(entry: SessionTranscriptCorpusEntry): string {
  return `${entry.agentId}:${sessionPathFromCorpus(entry)}`;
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

function normalizeSessionCorpusSnippet(value: string): string {
  return truncateUtf16Safe(value.replace(/\s+/g, " ").trim(), SESSION_INGESTION_MAX_SNIPPET_CHARS);
}

function hashSessionMessageId(value: string): string {
  return createHash("sha1").update(value).digest("hex");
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

export type LegacySessionLine = {
  contentIndex: number;
  hash: string;
  observedAt: number;
  rendered?: string;
  priorScopeSeen: boolean;
};

export type LegacySessionProgressReader = (params: {
  file: SessionIngestionFileState;
  agentId: string;
  stateKey: string;
  scope: string;
  lines: LegacySessionLine[];
  seen: ReadonlySet<string>;
}) => Promise<SessionIngestionFileState>;

export async function scanSessionIngestionSource(params: {
  source: SessionIngestionSource;
  previous?: SessionIngestionFileState;
  seenMessages: Record<string, string[]>;
  timezone?: string;
  maxCandidates?: number;
  verifyContent?: boolean;
  readLegacyProgress: LegacySessionProgressReader;
  acceptProvenance?: (provenance: SessionIngestionMessage["provenance"]) => boolean;
  classifyDay: (day: string) => DayDisposition;
}): Promise<SessionIngestionScan> {
  const emptyScan = (
    status: SessionIngestionScan["status"],
    fileState?: SessionIngestionFileState,
  ): SessionIngestionScan => ({
    status,
    candidates: [],
    ...(fileState ? { fileState } : {}),
    scannedEndIndex: fileState?.lastContentLine ?? 0,
  });
  const fingerprint = await statSessionSource(params.source);
  if (fingerprint === null) {
    return emptyScan("absent");
  }
  if (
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
    params.previous && params.previous.contentHash.length > 0 ? params.previous : undefined;
  if (params.previous && !previous && params.previous.lineCount > 0) {
    return emptyScan("snapshot-changed", params.previous);
  }
  const first = await scanSessionEntryLines(params, previous?.lastContentLine ?? 0, previous);
  if (!first) {
    // Tolerant readers collapse transient failures to null. The stat boundary
    // above owns absence, so retain any prior checkpoint here.
    return emptyScan("unavailable", params.previous);
  }
  const { summary } = first;
  const fileFingerprint = {
    mtimeMs: Math.floor(Math.max(0, summary.revisionMs ?? summary.mtimeMs)),
    size: Math.floor(Math.max(0, summary.size)),
  };
  const terminalState = {
    ...fileFingerprint,
    contentHash: summary.hash.trim(),
    entryIdsHash: first.entryIdsHash,
    lineCount: summary.lineCount,
    lastContentLine: summary.lineCount,
  };
  if (summary.generatedByDreamingNarrative || summary.generatedByCronRun) {
    return emptyScan("excluded", terminalState);
  }
  if (
    params.previous?.mtimeMs === fileFingerprint.mtimeMs &&
    params.previous.size === fileFingerprint.size &&
    params.previous.contentHash === terminalState.contentHash &&
    params.previous.entryIdsHash === first.entryIdsHash &&
    params.previous.lineCount === summary.lineCount &&
    params.previous.lastContentLine >= summary.lineCount
  ) {
    return { ...emptyScan("unchanged", params.previous), uncertainHashes: first.uncertainHashes };
  }
  const sameLength = previous?.lineCount === summary.lineCount;
  const contentMatches =
    previous &&
    previous.lineCount <= summary.lineCount &&
    previous.contentHash === (sameLength ? summary.hash : summary.prefixHash);
  const previousSnapshotMatches =
    contentMatches &&
    (!previous.entryIdsHash ||
      previous.entryIdsHash === (sameLength ? first.entryIdsHash : first.prefixIdsHash));
  if (
    previous &&
    !previousSnapshotMatches &&
    (!previous.entryIdsHash || previous.legacyUncertainContentIndexes?.length)
  ) {
    // No release ID witness (or unresolved positions): don't replace this checkpoint with a guess.
    return emptyScan("snapshot-changed", previous);
  }
  let carried = previousSnapshotMatches ? previous : undefined;
  let scan = first;
  if (carried && first.legacyLines) {
    carried = await params.readLegacyProgress({
      file: { ...terminalState, lastContentLine: carried.lastContentLine },
      agentId: params.source.agentId,
      stateKey: params.source.stateKey,
      scope: params.source.scope,
      seen: first.seen,
      lines: first.legacyLines,
    });
  }
  if (
    first.legacyLines ||
    (!previousSnapshotMatches &&
      previous &&
      (previous.lastContentLine > 0 || previous.completedRanges?.length) &&
      summary.lineCount > 0)
  ) {
    const rescan = await scanSessionEntryLines(params, carried?.lastContentLine ?? 0, carried);
    // A transcript that changed between both reads retries from its checkpoint next sweep.
    if (
      !rescan ||
      rescan.summary.hash !== summary.hash ||
      rescan.entryIdsHash !== first.entryIdsHash
    ) {
      return emptyScan("unavailable", params.previous);
    }
    scan = rescan;
  }
  return {
    status: "scanned",
    candidates: scan.candidates,
    uncertainHashes: scan.uncertainHashes,
    fileState: {
      ...terminalState,
      lastContentLine: scan.scannedEndIndex,
      ...(carried?.completedRanges ? { completedRanges: carried.completedRanges } : {}),
      ...(carried?.legacyUncertainContentIndexes
        ? { legacyUncertainContentIndexes: carried.legacyUncertainContentIndexes }
        : {}),
    },
    ...(scan.progressBlockIndex !== undefined
      ? { progressBlockIndex: scan.progressBlockIndex }
      : {}),
    scannedEndIndex: scan.scannedEndIndex,
  };
}

/** Stream candidates, or collect release-prefix evidence for the one-time migration. */
async function scanSessionEntryLines(
  params: Parameters<typeof scanSessionIngestionSource>[0],
  startIndex: number,
  previous?: SessionIngestionFileState,
) {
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
      ? buildSessionScope(origin.agentId, origin.sessionId)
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
    uncertainHashes: string[];
    seen: Set<string>;
    candidates: SessionIngestionCandidate[];
    progressBlockIndex: number | undefined;
    scannedEndIndex: number;
  } => ({
    rangeIndex: 0,
    ids: createHash("sha256"),
    prefixIdsHash: undefined,
    lastSourceLine: -1,
    part: 0,
    uncertainHashes: [],
    seen: new Set(params.seenMessages[params.source.scope]),
    legacyLines: previous && !previous.entryIdsHash ? [] : undefined,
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
    if (params.verifyContent && uncertain.has(index)) {
      // Hold matching physical copies, without claiming that any particular old ID was staged.
      state.uncertainHashes.push(messageHash(page, offset, lineNumber));
    }
    if (state.legacyLines ? index >= previous!.lineCount : index < startIndex) {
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
    if ((completed && completed[0] <= index) || uncertain.has(index)) {
      return;
    }
    const snippet = normalizeSessionCorpusSnippet(page.lines[offset] ?? "");
    if (snippet.length < SESSION_INGESTION_MIN_SNIPPET_CHARS) {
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
        hash: hashSessionMessageId(params.source.scope + suffix),
        priorScopeSeen: Boolean(
          priorScope && priorSeen?.size && priorSeen.has(hashSessionMessageId(priorScope + suffix)),
        ),
        observedAt: timestampMs || parsedProvenance.observedAt,
        rendered: rendered.startsWith(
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
  return { summary, ...state, entryIdsHash: state.ids.digest("base64url") };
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
