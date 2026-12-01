import { createHash } from "node:crypto";
import { asNonNegativeFiniteNumber } from "openclaw/plugin-sdk/number-runtime";
import {
  asNullableRecord,
  normalizeStringEntries,
} from "openclaw/plugin-sdk/string-coerce-runtime";
import {
  DREAMING_DAILY_INGESTION_NAMESPACE,
  DREAMING_SESSION_INGESTION_FILES_NAMESPACE,
  DREAMING_SESSION_INGESTION_HOLDS_NAMESPACE,
  DREAMING_SESSION_INGESTION_SEEN_NAMESPACE,
  readMemoryCoreWorkspaceEntries,
  SESSION_SEEN_HASHES_PER_CHUNK,
  writeMemoryCoreWorkspaceEntries,
} from "./dreaming-state.js";

export const DAILY_MEMORY_FILENAME_RE = /^(\d{4}-\d{2}-\d{2})(?:-[^/]+)?\.md$/i;

export type DailyMemoryFile = {
  fileName: string;
  day: string;
  canonical: boolean;
};

export function parseDailyMemoryFileName(fileName: string): DailyMemoryFile | null {
  const match = fileName.match(DAILY_MEMORY_FILENAME_RE);
  const day = match?.[1];
  return day
    ? {
        fileName,
        day,
        canonical: fileName.toLowerCase() === `${day}.md`,
      }
    : null;
}

export function compareDailyMemoryFilesByNewestDay(
  left: DailyMemoryFile,
  right: DailyMemoryFile,
): number {
  const dayOrder = right.day.localeCompare(left.day);
  if (dayOrder !== 0) {
    return dayOrder;
  }
  if (left.canonical !== right.canonical) {
    return left.canonical ? -1 : 1;
  }
  return left.fileName.localeCompare(right.fileName);
}

const MEMORY_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

export const SESSION_INGESTION_MAX_TRACKED_MESSAGES_PER_SESSION = 4096;

export type DailyIngestionFileState = {
  mtimeMs: number;
  size: number;
  lastDreamingDayIngested?: string;
};

export type DailyIngestionState = {
  version: 1;
  files: Record<string, DailyIngestionFileState>;
};

export type LegacyEntryHold = { scope: string; hashes: string };

export type SessionIngestionFileState = {
  mtimeMs: number;
  size: number;
  /** Canonical hash of the full exported snapshot described by lineCount. */
  contentHash: string;
  /** Ordered entry IDs for that same snapshot; older readers may drop this witness. */
  entryIdsHash?: string;
  lineCount: number;
  /** Consumption cursor within that snapshot; it may trail lineCount. */
  lastContentLine: number;
  /** Half-open runs staged beyond the cursor, valid only for this witnessed snapshot. */
  completedRanges?: [number, number][];
  /** Release progress is positional only. Listed indexes are held, not attributed to an ID. */
  legacyUncertainContentIndexes?: number[];
  /** The replacement was observed, not staged. Only its witnessed suffix can contain new turns. */
  legacyRewrite?: { heldLines: number; witness: string };
  legacyEntryHold?: LegacyEntryHold;
  excludedReason?: string;
};

export function hasHeldSessionHistory(file?: SessionIngestionFileState) {
  return Boolean(
    file?.legacyRewrite || file?.legacyEntryHold || file?.legacyUncertainContentIndexes?.length,
  );
}

export function advanceSessionIngestionCheckpoint(
  file: SessionIngestionFileState,
  cursor = file.lastContentLine,
  stagedLines: number[] = [],
): SessionIngestionFileState {
  if (cursor === file.lastContentLine && !stagedLines.length && !file.completedRanges) {
    return file;
  }
  const { completedRanges = [], ...snapshot } = file;
  const ranges: [number, number][] = [];
  if (cursor < file.lineCount) {
    const additions = stagedLines.map((line): [number, number] => [line, line + 1]);
    for (const [start, end] of [...completedRanges, ...additions].toSorted((a, b) => a[0] - b[0])) {
      if (end <= cursor) {
        continue;
      }
      const last = ranges.at(-1);
      if (last && start <= last[1]) {
        last[1] = Math.max(last[1], end);
      } else {
        ranges.push([Math.max(cursor, start), end]);
      }
    }
  }
  return {
    ...snapshot,
    lastContentLine: cursor,
    ...(ranges.length ? { completedRanges: ranges } : {}),
  };
}

export type SessionIngestionState = {
  version: 3;
  files: Record<string, SessionIngestionFileState>;
  seenMessages: Record<string, string[]>;
};

export function normalizeMemoryDay(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const day = value.trim();
  return MEMORY_DAY_RE.test(day) ? day : undefined;
}

function normalizeIngestionFiles<T extends object>(
  entries: Array<{ key: string; value: unknown }>,
  decode: (file: Record<string, unknown>) => T,
): Record<string, { mtimeMs: number; size: number } & T> {
  const files: Record<string, { mtimeMs: number; size: number } & T> = {};
  for (const { key, value } of entries) {
    const file = asNullableRecord(value);
    if (!file || key.trim().length === 0) {
      continue;
    }
    const mtimeMs = Number(file.mtimeMs);
    const size = Number(file.size);
    if (!Number.isFinite(mtimeMs) || mtimeMs < 0 || !Number.isFinite(size) || size < 0) {
      continue;
    }
    files[key] = {
      mtimeMs: Math.floor(mtimeMs),
      size: Math.floor(size),
      ...decode(file),
    };
  }
  return files;
}

export async function readDailyIngestionState(workspaceDir: string): Promise<DailyIngestionState> {
  const entries = await readMemoryCoreWorkspaceEntries<unknown>({
    namespace: DREAMING_DAILY_INGESTION_NAMESPACE,
    workspaceDir,
  });
  const files = normalizeIngestionFiles(entries, (file) => {
    const lastDreamingDayIngested = normalizeMemoryDay(file.lastDreamingDayIngested);
    return lastDreamingDayIngested ? { lastDreamingDayIngested } : {};
  });
  return { version: 1, files };
}

export async function writeDailyIngestionState(
  workspaceDir: string,
  state: DailyIngestionState,
): Promise<void> {
  await writeMemoryCoreWorkspaceEntries({
    namespace: DREAMING_DAILY_INGESTION_NAMESPACE,
    workspaceDir,
    entries: Object.entries(state.files).map(([key, value]) => ({ key, value })),
  });
}

export async function readSessionIngestionState(
  workspaceDir: string,
): Promise<SessionIngestionState> {
  const [files, protectedFiles, seenChunks] = await Promise.all([
    readMemoryCoreWorkspaceEntries<unknown>({
      namespace: DREAMING_SESSION_INGESTION_FILES_NAMESPACE,
      workspaceDir,
    }),
    readMemoryCoreWorkspaceEntries<unknown>({
      namespace: DREAMING_SESSION_INGESTION_HOLDS_NAMESPACE,
      workspaceDir,
    }),
    readMemoryCoreWorkspaceEntries<{ scope: string; index: number; hashes: string[] }>({
      namespace: DREAMING_SESSION_INGESTION_SEEN_NAMESPACE,
      workspaceDir,
    }),
  ]);
  const seenMessages: Record<string, string[]> = {};
  for (const { value } of seenChunks.toSorted((a, b) => a.value.index - b.value.index)) {
    if (!value.scope.trim()) {
      continue;
    }
    seenMessages[value.scope] = [...(seenMessages[value.scope] ?? []), ...value.hashes];
  }
  const chunks = new Map(
    protectedFiles.flatMap(({ key, value }) =>
      typeof value === "string" ? [[key, value] as const] : [],
    ),
  );
  const normalizedFiles = normalizeIngestionFiles([...files, ...protectedFiles], (snapshot) => {
    let file = snapshot;
    if (Array.isArray(snapshot.holdChunks)) {
      const json = snapshot.holdChunks
        .map((key: unknown) => {
          const chunk = typeof key === "string" ? chunks.get(key) : undefined;
          if (chunk === undefined) {
            throw new Error("Missing held session checkpoint chunk");
          }
          return chunk;
        })
        .join("");
      const restored = asNullableRecord(JSON.parse(json));
      if (!restored) {
        throw new Error("Invalid held session checkpoint");
      }
      file = { ...snapshot, ...restored };
    }
    const lineCount = asNonNegativeFiniteNumber(Math.floor(Number(file.lineCount))) ?? 0;
    const lastContentLine =
      asNonNegativeFiniteNumber(Math.floor(Number(file.lastContentLine))) ?? 0;
    const rewrite = asNullableRecord(file.legacyRewrite);
    const hold = asNullableRecord(file.legacyEntryHold);
    return {
      ...(rewrite &&
      typeof rewrite.heldLines === "number" &&
      Number.isSafeInteger(rewrite.heldLines) &&
      rewrite.heldLines >= 0 &&
      rewrite.heldLines <= lineCount &&
      typeof rewrite.witness === "string"
        ? {
            legacyRewrite: {
              heldLines: rewrite.heldLines,
              witness: rewrite.witness,
            },
          }
        : {}),
      ...(hold && typeof hold.scope === "string" && typeof hold.hashes === "string"
        ? { legacyEntryHold: { scope: hold.scope, hashes: hold.hashes } }
        : {}),
      contentHash: typeof file.contentHash === "string" ? file.contentHash.trim() : "",
      ...(typeof file.entryIdsHash === "string" && /^[A-Za-z0-9_-]{43}$/u.test(file.entryIdsHash)
        ? { entryIdsHash: file.entryIdsHash }
        : {}),
      ...(Array.isArray(file.completedRanges) &&
      file.completedRanges.every(
        (range): range is [number, number] =>
          Array.isArray(range) &&
          range.length === 2 &&
          Number.isSafeInteger(range[0]) &&
          Number.isSafeInteger(range[1]) &&
          range[0] >= 0 &&
          range[0] < range[1] &&
          range[1] <= lineCount,
      )
        ? { completedRanges: file.completedRanges }
        : {}),
      ...(Array.isArray(file.legacyUncertainContentIndexes) &&
      file.legacyUncertainContentIndexes.every(
        (index): index is number => Number.isSafeInteger(index) && index >= 0 && index < lineCount,
      )
        ? { legacyUncertainContentIndexes: file.legacyUncertainContentIndexes }
        : {}),
      lineCount,
      lastContentLine: Math.min(lineCount, lastContentLine),
      ...(typeof file.excludedReason === "string" && file.excludedReason.trim()
        ? { excludedReason: file.excludedReason.trim() }
        : {}),
    };
  });
  const normalizedSeenMessages: Record<string, string[]> = {};
  for (const [scope, value] of Object.entries(seenMessages)) {
    const unique = normalizeStringEntries([
      ...new Set(value.filter((entry): entry is string => typeof entry === "string")),
    ]).slice(-SESSION_INGESTION_MAX_TRACKED_MESSAGES_PER_SESSION);
    if (unique.length > 0) {
      normalizedSeenMessages[scope] = unique;
    }
  }
  return { version: 3, files: normalizedFiles, seenMessages: normalizedSeenMessages };
}

export async function writeSessionIngestionState(
  workspaceDir: string,
  state: SessionIngestionState,
): Promise<void> {
  const seenEntries = Object.entries(state.seenMessages).flatMap(([scope, hashes]) =>
    Array.from(
      { length: Math.ceil(hashes.length / SESSION_SEEN_HASHES_PER_CHUNK) },
      (_, index) => ({
        key: `${scope}:${index}`,
        value: {
          scope,
          index,
          hashes: hashes.slice(
            index * SESSION_SEEN_HASHES_PER_CHUNK,
            (index + 1) * SESSION_SEEN_HASHES_PER_CHUNK,
          ),
        },
      }),
    ),
  );
  const chunks = new Map<string, string>();
  const files: { key: string; value: SessionIngestionFileState }[] = [];
  const protectedFiles: { key: string; value: unknown }[] = [];
  for (const [key, file] of Object.entries(state.files)) {
    if (!hasHeldSessionHistory(file)) {
      files.push({ key, value: file });
      continue;
    }
    // Released readers still need their cursor. The protected checkpoint owns the full state.
    const { mtimeMs, size, contentHash, lineCount, lastContentLine } = file;
    files.push({ key, value: { mtimeMs, size, contentHash, lineCount, lastContentLine } });
    const { legacyEntryHold, legacyUncertainContentIndexes, completedRanges, ...snapshot } = file;
    const json = JSON.stringify({
      legacyEntryHold,
      legacyUncertainContentIndexes,
      completedRanges,
    });
    // A plugin-state value is limited to 1 MiB including its JSON envelope. Slice JSON text
    // by UTF-16 units so even non-ASCII chunks fit, and keep small checkpoints inline.
    const chunkSize = 256 * 1024;
    if (json.length <= chunkSize) {
      protectedFiles.push({ key, value: file });
      continue;
    }
    const holdChunks: string[] = [];
    for (let i = 0; i < json.length; i += chunkSize) {
      const value = json.slice(i, i + chunkSize);
      const chunkKey = createHash("sha256").update(value, "utf16le").digest("hex");
      chunks.set(chunkKey, value);
      holdChunks.push(chunkKey);
    }
    protectedFiles.push({ key, value: { ...snapshot, holdChunks } });
  }
  // Save the proof before replacing any released checkpoint. Write immutable chunks first;
  // the workspace store removes orphan rows only after publishing every reference.
  await writeMemoryCoreWorkspaceEntries<unknown>({
    namespace: DREAMING_SESSION_INGESTION_HOLDS_NAMESPACE,
    workspaceDir,
    entries: [...Array.from(chunks, ([key, value]) => ({ key, value })), ...protectedFiles],
  });
  const writes = [
    writeMemoryCoreWorkspaceEntries({
      namespace: DREAMING_SESSION_INGESTION_FILES_NAMESPACE,
      workspaceDir,
      entries: files,
    }),
    writeMemoryCoreWorkspaceEntries({
      namespace: DREAMING_SESSION_INGESTION_SEEN_NAMESPACE,
      workspaceDir,
      entries: seenEntries,
    }),
  ];
  try {
    await Promise.all(writes);
  } finally {
    // Checkpoint writes must settle before a failed sweep releases its workspace lock.
    await Promise.allSettled(writes);
  }
}
