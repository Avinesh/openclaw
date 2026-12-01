import path from "node:path";
import { extractErrorCode } from "openclaw/plugin-sdk/error-runtime";
import { readSessionTranscriptRawDelta } from "openclaw/plugin-sdk/session-transcript-runtime";
import { asNullableRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  advanceSessionIngestionCheckpoint,
  type SessionIngestionFileState,
} from "./dreaming-ingestion-state.js";
import { readWorkspaceText } from "./memory-workspace-files.js";
import { readSessionBackfillReservations } from "./session-backfill-lifecycle.js";
import { mergeHeldEntryIds } from "./session-ingestion-holds.js";
import {
  scanSessionEntryLines,
  type LegacySessionLine,
  type SessionIngestionSource,
} from "./session-ingestion-lines.js";
import {
  SESSION_CORPUS_RELATIVE_DIR,
  mergeTrackedMessageHashes,
  sessionHoldScope,
  type LegacySessionProgressReader,
} from "./session-ingestion.js";

type RewindPosition = { scope: string; stateKey: string; contentIndex: number; hash: string };

type LegacyRecovery = {
  sources: readonly SessionIngestionSource[];
  files: Record<string, SessionIngestionFileState>;
  seenMessages: Record<string, string[]>;
  rewind: RewindPosition[];
};

// Count references in bounded raw pages. The release size counts serialized event envelopes,
// including parent links and separators; an archive need not contain the SQLite session header.
async function readIdentityByteWeights(source: SessionIngestionSource, size: number) {
  const origin = source.sessionOrigin;
  if (!origin?.sessionKey) {
    return undefined;
  }
  const { agentId, sessionId, sessionKey } = origin;
  const counts = new Map<string, number>();
  let bytes = -1;
  let cursor: string | undefined;
  do {
    const page = await readSessionTranscriptRawDelta({
      agentId,
      sessionId,
      sessionKey,
      storePath: source.buildOptions.storePath,
      cursor,
    });
    if (page.kind !== "page" || page.requiredBytes !== undefined) {
      return undefined;
    }
    let pageBytes = 0;
    for (const { event } of page.events) {
      pageBytes += Buffer.byteLength(JSON.stringify(event)) + 1;
      const row = asNullableRecord(event);
      if (!row || row.type === "session") {
        continue;
      }
      for (const id of [row.id, row.parentId]) {
        if (typeof id === "string") {
          counts.set(id, (counts.get(id) ?? 0) + 1);
        }
      }
    }
    if (pageBytes !== page.serializedBytes) {
      return undefined;
    }
    bytes += pageBytes;
    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor);
  return bytes === size ? counts : undefined;
}

type ArchiveProjection = {
  source: SessionIngestionSource;
  file: SessionIngestionFileState;
  lines: LegacySessionLine[];
};

async function reconcileRetainedSnapshot(
  params: Parameters<LegacySessionProgressReader>[0],
  confirmed: ReadonlySet<number>,
  archives: readonly SessionIngestionSource[],
  recovery: LegacyRecovery | undefined,
  journal: Awaited<ReturnType<typeof readSessionBackfillReservations>>,
) {
  const { source, lines, previous, file } = params;
  const sameBytes = previous.size === file.size;
  const keys = new Set(lines.map((line) => line.contentKey));
  const held = new Set<string>();
  const versions = new Map<string, { replaced: Set<number>; copies: ArchiveProjection[] }>();
  let weights: Promise<Map<string, number> | undefined> | undefined;
  nextArchive: for (const archive of archives) {
    const snapshot = await scanSessionEntryLines(
      { source: archive, seenMessages: {}, classifyDay: () => "include" },
      { legacyLineCount: Infinity },
    );
    const copy = snapshot?.legacyLines;
    if (
      !copy ||
      snapshot.summary.generatedByDreamingNarrative ||
      snapshot.summary.generatedByCronRun
    ) {
      continue;
    }
    for (const line of copy) {
      if (line.entryId && keys.has(line.contentKey)) {
        held.add(line.entryId);
      }
    }
    if (
      snapshot.summary.lineCount !== file.lineCount ||
      lines.length !== file.lineCount ||
      copy.length !== lines.length
    ) {
      continue;
    }
    const identities = new Map<string, string>();
    const replaced = new Set<number>();
    for (const [i, line] of lines.entries()) {
      const other = copy[i]!;
      if (!line.entryId || !other.entryId || line.contentKey !== other.contentKey) {
        continue nextArchive;
      }
      if (line.entryId === other.entryId) {
        continue;
      }
      if (
        !confirmed.has(i) ||
        !line.completeCitation ||
        (identities.has(line.entryId) && identities.get(line.entryId) !== other.entryId)
      ) {
        continue nextArchive;
      }
      identities.set(line.entryId, other.entryId);
      replaced.add(i);
    }
    let bytes = file.size;
    if (replaced.size) {
      weights ??= readIdentityByteWeights(source, file.size);
      const counts = await weights;
      if (!counts) {
        continue;
      }
      for (const [id, old] of identities) {
        const refs = counts.get(id);
        if (!refs) {
          continue nextArchive;
        }
        bytes +=
          refs * (Buffer.byteLength(JSON.stringify(old)) - Buffer.byteLength(JSON.stringify(id)));
      }
    }
    if (bytes !== previous.size) {
      continue;
    }
    const version = versions.get(snapshot.file.entryIdsHash) ?? { replaced, copies: [] };
    version.copies.push({
      source: archive,
      lines: copy,
      file: { ...snapshot.file, lastContentLine: 0 },
    });
    versions.set(snapshot.file.entryIdsHash, version);
  }
  if (sameBytes && !versions.size) {
    return undefined;
  }
  const match = versions.size === 1 ? versions.values().next().value : undefined;
  if (sameBytes && (!match || match.replaced.size)) {
    // Both the current IDs and these retained IDs reproduce the released bytes. Keep the
    // disagreement local to their positions; an unrelated pending turn is still eligible.
    const uncertain = new Set<number>();
    const ids = new Set<string>();
    for (const version of versions.values()) {
      for (const i of version.replaced) {
        uncertain.add(i);
        ids.add(lines[i]!.entryId!);
        ids.add(version.copies[0]!.lines[i]!.entryId!);
      }
    }
    return {
      file: advanceSessionIngestionCheckpoint(
        {
          ...file,
          legacyUncertainContentIndexes: [...uncertain].toSorted((a, b) => a - b),
          legacyEntryHold: mergeHeldEntryIds(undefined, sessionHoldScope(source), ids),
        },
        file.lastContentLine,
        [...confirmed].filter((i) => !uncertain.has(i)),
      ),
    };
  }
  if (!match || !recovery) {
    // Multiple plausible histories, or no version that explains the bytes: don't credit either ID.
    return {
      file: {
        ...file,
        lastContentLine: file.lineCount,
        legacyRewrite: { heldLines: file.lineCount, witness: file.contentHash + file.entryIdsHash },
        legacyEntryHold: mergeHeldEntryIds(undefined, sessionHoldScope(source), held),
      },
    };
  }
  const cursor = Math.min(file.lastContentLine, match.replaced.values().next().value ?? Infinity);
  const complete = lines
    .filter(
      ({ contentIndex: i }) =>
        !match.replaced.has(i) && (i < file.lastContentLine || confirmed.has(i)),
    )
    .map(({ contentIndex }) => contentIndex);
  return {
    file: advanceSessionIngestionCheckpoint(
      { ...file, legacyUncertainContentIndexes: [] },
      cursor,
      complete,
    ),
    adoptCopies() {
      const adoptHashes = (
        target: SessionIngestionSource,
        evidence: LegacySessionLine[],
        positions: Iterable<number>,
      ) => {
        const { scope, stateKey } = target;
        const hashes: string[] = [];
        for (const i of positions) {
          const hash = evidence[i]!.messageHash;
          hashes.push(hash);
          if (
            journal.reserved({
              stateKey: source.stateKey,
              scope: source.scope,
              contentIndex: i,
              hash: lines[i]!.hash,
            })
          ) {
            recovery.rewind.push({ scope, stateKey, contentIndex: i, hash });
          }
        }
        if (hashes.length) {
          recovery.seenMessages[scope] = mergeTrackedMessageHashes(
            recovery.seenMessages[scope] ?? [],
            hashes,
          );
        }
      };
      // If the original returns to SQLite, its historical receipt still names it, not the replacement.
      adoptHashes(source, match.copies[0]!.lines, match.replaced);
      const positions = [...confirmed];
      for (const copy of match.copies) {
        const key = copy.source.stateKey;
        const current = recovery.files[key];
        // The physical checkpoint outlives the bounded seen cache across date gaps.
        if (
          !current ||
          (current.entryIdsHash === copy.file.entryIdsHash &&
            current.contentHash === copy.file.contentHash)
        ) {
          recovery.files[key] = advanceSessionIngestionCheckpoint(
            current ?? copy.file,
            current?.lastContentLine ?? 0,
            positions,
          );
        }
        adoptHashes(copy.source, copy.lines, positions);
      }
    },
  };
}

/** Interpret released receipts against the source they describe; a reserved append may have failed. */
export function createLegacyProgressReader(
  workspaceDir: string,
  recovery?: LegacyRecovery,
): LegacySessionProgressReader {
  let journal: ReturnType<typeof readSessionBackfillReservations> | undefined;
  return async (params) => {
    const { file, previous, lines, source, seen } = params;
    const { agentId, stateKey, scope } = source;
    const differentBytes =
      !previous.entryIdsHash &&
      previous.lineCount === file.lineCount &&
      previous.size !== file.size;
    const edited = previous.entryIdsHash !== undefined;
    const useReleaseHash = !edited || previous.entryIdsHash === params.observedPrefixIds;
    const archives =
      !edited &&
      previous.lineCount === file.lineCount &&
      source.buildOptions.sessionId &&
      source.sessionOrigin
        ? (recovery?.sources.filter(
            (other) =>
              !other.foreign &&
              !other.buildOptions.sessionId &&
              sessionHoldScope(other) === sessionHoldScope(source),
          ) ?? [])
        : [];
    const compareArchives = differentBytes || archives.length > 0;
    const exact = new Set<number>();
    let rangeIndex = 0;
    const counts = new Map<string, number>();
    const citations = new Map<string, number>();
    const disputed = new Set<string>();
    const byDay = new Map<number, LegacySessionLine[]>();
    const staged = new Set<number>();
    for (const line of lines) {
      const { contentIndex, hash, rendered } = line;
      counts.set(hash, (counts.get(hash) ?? 0) + 1);
      if (rendered) {
        citations.set(rendered, (citations.get(rendered) ?? 0) + 1);
      }
      if (edited && contentIndex >= previous.lastContentLine) {
        const ranges = previous.completedRanges ?? [];
        while (rangeIndex < ranges.length && ranges[rangeIndex]![1] <= contentIndex) {
          rangeIndex++;
        }
        if (!ranges[rangeIndex] || ranges[rangeIndex]![0] > contentIndex) {
          continue;
        }
      }
      if (contentIndex < file.lastContentLine || line.priorScopeSeen) {
        // A release cursor describes positions, not which of two colliding IDs was staged.
        disputed.add(hash);
        if (!compareArchives || line.priorScopeSeen) {
          continue;
        }
      }
      if (!useReleaseHash || !seen.has(hash)) {
        journal ??= readSessionBackfillReservations(workspaceDir);
        const receipts = await journal;
        if (
          edited &&
          receipts.reserved({ stateKey, scope, contentIndex, hash: line.messageHash })
        ) {
          exact.add(contentIndex);
        } else if (!useReleaseHash || !receipts.reserved({ stateKey, scope, contentIndex, hash })) {
          continue;
        }
      }
      const day = Math.floor(line.observedAt / 86_400_000);
      const bucket = byDay.get(day) ?? [];
      bucket.push(line);
      byDay.set(day, bucket);
    }
    const uncertain = new Set<number>();
    for (const [day, positions] of byDay) {
      const appended = new Set<string>();
      const wanted = new Set(positions.map(({ rendered }) => rendered));
      // The release didn't save its timezone. Only these local dates can contain this UTC day.
      for (const offset of [0, -1, 1]) {
        const date = new Date((day + offset) * 86_400_000).toISOString().slice(0, 10);
        const filePath = path.join(workspaceDir, SESSION_CORPUS_RELATIVE_DIR, date + ".txt");
        const text = await readWorkspaceText(workspaceDir, filePath).catch((error: unknown) => {
          if (extractErrorCode(error) === "ENOENT") {
            return "";
          }
          throw error;
        });
        for (const line of text.split(/\r?\n/u)) {
          if (wanted.has(line)) {
            appended.add(line);
          }
        }
      }
      for (const { contentIndex, hash, rendered, completeCitation } of positions) {
        if (rendered && !appended.has(rendered) && !seen.has(hash)) {
          continue;
        }
        if (
          exact.has(contentIndex) &&
          rendered &&
          appended.has(rendered) &&
          !(await journal)?.hasBaseline(agentId)
        ) {
          staged.add(contentIndex);
        } else if (counts.get(hash)! > 1) {
          disputed.add(hash);
        } else if (
          rendered &&
          appended.has(rendered) &&
          (!edited || completeCitation) &&
          citations.get(rendered) === 1 &&
          (seen.has(hash) || !(await journal)?.hasBaseline(agentId))
        ) {
          staged.add(contentIndex);
        } else {
          uncertain.add(contentIndex);
        }
      }
    }

    for (const { hash, contentIndex, priorScopeSeen } of lines) {
      if (priorScopeSeen || (disputed.has(hash) && counts.get(hash)! > 1)) {
        uncertain.add(contentIndex);
      }
    }
    if (compareArchives && (!uncertain.size || differentBytes)) {
      journal ??= readSessionBackfillReservations(workspaceDir);
      const restored = await reconcileRetainedSnapshot(
        params,
        uncertain.size ? new Set() : staged,
        archives,
        recovery,
        await journal,
      );
      if (restored) {
        return restored;
      }
    }
    if (!file.lastContentLine && !staged.size && !uncertain.size && !edited) {
      return { file };
    }
    return {
      file: advanceSessionIngestionCheckpoint(
        { ...file, legacyUncertainContentIndexes: [...uncertain].toSorted((a, b) => a - b) },
        file.lastContentLine,
        [...staged],
      ),
    };
  };
}
