import { createHash } from "node:crypto";
import {
  hasHeldSessionHistory,
  readSessionIngestionState,
  writeSessionIngestionState,
} from "./dreaming-ingestion-state.js";
import {
  deleteMemoryCoreWorkspaceEntry,
  readMemoryCoreWorkspaceEntries,
  SESSION_BACKFILL_REWIND_NAMESPACE,
  writeMemoryCoreWorkspaceEntry,
} from "./dreaming-state.js";

// Batch keys are SHA-256 hex digests, so this colon-delimited marker cannot collide.
const SESSION_BACKFILL_BASELINE_KEY_PREFIX = "complete-baseline:";

type SessionBackfillRewindCandidate = {
  contentIndex: number;
  hash: string;
  scope: string;
  stateKey: string;
  rewriteWitness?: string;
};

type SessionBackfillRewindBatch = {
  version: 1;
  candidates: SessionBackfillRewindCandidate[];
};

type SessionBackfillBaseline = {
  version: 1;
  complete: true;
  agentId: string;
};

export async function recordSessionBackfillRewindBatch(params: {
  workspaceDir: string;
  candidates: SessionBackfillRewindCandidate[];
}): Promise<void> {
  // A restored archive can supply more physical positions than one apply sweep. Every
  // reservation must fit in plugin state and settle before publishing the shared corpus line.
  const batchSize = 240;
  for (let offset = 0; offset < params.candidates.length; offset += batchSize) {
    const candidates = params.candidates.slice(offset, offset + batchSize);
    const key = createHash("sha256").update(JSON.stringify(candidates)).digest("hex");
    await writeMemoryCoreWorkspaceEntry<SessionBackfillRewindBatch>({
      namespace: SESSION_BACKFILL_REWIND_NAMESPACE,
      workspaceDir: params.workspaceDir,
      key,
      value: { version: 1, candidates },
    });
  }
}

export async function markSessionBackfillRewindBaseline(params: {
  workspaceDir: string;
  agentId: string;
}): Promise<void> {
  await writeMemoryCoreWorkspaceEntry<SessionBackfillBaseline>({
    namespace: SESSION_BACKFILL_REWIND_NAMESPACE,
    workspaceDir: params.workspaceDir,
    key: `${SESSION_BACKFILL_BASELINE_KEY_PREFIX}${params.agentId}`,
    value: { version: 1, complete: true, agentId: params.agentId },
  });
}

function isSessionBackfillRewindCandidate(value: unknown): value is SessionBackfillRewindCandidate {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return (
    Number.isInteger(candidate.contentIndex) &&
    (candidate.contentIndex as number) >= 0 &&
    typeof candidate.hash === "string" &&
    candidate.hash.length > 0 &&
    typeof candidate.scope === "string" &&
    candidate.scope.length > 0 &&
    typeof candidate.stateKey === "string" &&
    candidate.stateKey.length > 0
  );
}

function isSessionBackfillRewindBatch(
  value: SessionBackfillRewindBatch | SessionBackfillBaseline,
): value is SessionBackfillRewindBatch {
  return value.version === 1 && "candidates" in value && Array.isArray(value.candidates);
}

/** A release reservation identifies a position to check, never a successful append. */
export async function readSessionBackfillReservations(workspaceDir: string) {
  const entries = await readMemoryCoreWorkspaceEntries<
    SessionBackfillRewindBatch | SessionBackfillBaseline
  >({
    workspaceDir,
    namespace: SESSION_BACKFILL_REWIND_NAMESPACE,
  });
  const reservations = new Set<string>();
  const baselines = new Set<string>();
  for (const { key, value } of entries) {
    if (isSessionBackfillRewindBatch(value)) {
      for (const candidate of value.candidates.filter(isSessionBackfillRewindCandidate)) {
        reservations.add(reservationKey(candidate));
      }
    } else if (key === SESSION_BACKFILL_BASELINE_KEY_PREFIX + value.agentId && value.complete) {
      baselines.add(value.agentId);
    }
  }
  return {
    reserved: (candidate: SessionBackfillRewindCandidate) =>
      reservations.has(reservationKey(candidate)),
    hasBaseline: (agentId: string) => baselines.has(agentId),
  };
}

function reservationKey({ stateKey, scope, contentIndex, hash }: SessionBackfillRewindCandidate) {
  return JSON.stringify([stateKey, scope, contentIndex, hash]);
}

export async function rewindSessionBackfillIngestionState(params: {
  workspaceDir: string;
  agentId: string;
}): Promise<{
  completeCoverage: boolean;
  rewoundCandidates: number;
}> {
  const entries = await readMemoryCoreWorkspaceEntries<
    SessionBackfillRewindBatch | SessionBackfillBaseline
  >({
    namespace: SESSION_BACKFILL_REWIND_NAMESPACE,
    workspaceDir: params.workspaceDir,
  });
  const completeCoverage = entries.some(
    (entry) =>
      entry.key === `${SESSION_BACKFILL_BASELINE_KEY_PREFIX}${params.agentId}` &&
      "complete" in entry.value &&
      entry.value.agentId === params.agentId,
  );
  const batchEntries = entries.filter((entry) => isSessionBackfillRewindBatch(entry.value));
  const candidates = batchEntries.flatMap((entry) =>
    isSessionBackfillRewindBatch(entry.value)
      ? entry.value.candidates.filter(isSessionBackfillRewindCandidate)
      : [],
  );
  if (candidates.length === 0) {
    await deleteSessionBackfillRewindBatches(params.workspaceDir, batchEntries);
    return { completeCoverage, rewoundCandidates: 0 };
  }

  const state = await readSessionIngestionState(params.workspaceDir);
  const removedHashesByScope = new Map<string, Set<string>>();
  const positionsByStateKey = new Map<string, Set<number>>();
  for (const candidate of candidates) {
    const hashes = removedHashesByScope.get(candidate.scope) ?? new Set<string>();
    hashes.add(candidate.hash);
    removedHashesByScope.set(candidate.scope, hashes);
    // A pre-rewrite offset cannot reopen a different turn in the observed replacement.
    if (candidate.rewriteWitness !== state.files[candidate.stateKey]?.legacyRewrite?.witness) {
      continue;
    }
    const positions = positionsByStateKey.get(candidate.stateKey) ?? new Set<number>();
    positions.add(candidate.contentIndex);
    positionsByStateKey.set(candidate.stateKey, positions);
  }

  const seenMessages = { ...state.seenMessages };
  for (const [scope, removedHashes] of removedHashesByScope) {
    const remaining = (seenMessages[scope] ?? []).filter((hash) => !removedHashes.has(hash));
    if (remaining.length > 0) {
      seenMessages[scope] = remaining;
    } else {
      delete seenMessages[scope];
    }
  }
  const files = { ...state.files };
  // Rollback intentionally reopens only the journaled backfill range. Every
  // non-backfill hash stays tracked, so later live-ingestion work remains skipped.
  for (const [stateKey, positions] of positionsByStateKey) {
    const current = files[stateKey];
    if (!current) {
      continue;
    }
    const owned = [...positions].toSorted((a, b) => a - b);
    const { completedRanges = [], ...snapshot } = current;
    const cursor = Math.min(owned[0]!, current.lastContentLine);
    const keep: [number, number][] = [];
    if (current.legacyUncertainContentIndexes || current.legacyRewrite) {
      // Imported live positions have no modern seen hash. Subtract only what rollback owns.
      let i = 0;
      for (const [start, end] of [[cursor, current.lastContentLine] as const, ...completedRanges]) {
        let next = start;
        while (i < owned.length && owned[i]! < end) {
          const line = owned[i++]!;
          if (line < next) {
            continue;
          }
          if (next < line) {
            keep.push([next, line]);
          }
          next = line + 1;
        }
        if (next < end) {
          keep.push([next, end]);
        }
      }
    }
    files[stateKey] = {
      ...snapshot,
      lastContentLine: cursor,
      ...(keep.length ? { completedRanges: keep } : {}),
    };
  }
  await writeSessionIngestionState(params.workspaceDir, { ...state, files, seenMessages });
  await deleteSessionBackfillRewindBatches(params.workspaceDir, batchEntries);
  return { completeCoverage, rewoundCandidates: candidates.length };
}

async function deleteSessionBackfillRewindBatches(
  workspaceDir: string,
  entries: Array<{ key: string }>,
): Promise<void> {
  const deletions = entries.map((entry) =>
    deleteMemoryCoreWorkspaceEntry({
      namespace: SESSION_BACKFILL_REWIND_NAMESPACE,
      workspaceDir,
      key: entry.key,
    }),
  );
  try {
    await Promise.all(deletions);
  } finally {
    // A failed deletion cannot leave journal mutations running after rollback returns.
    await Promise.allSettled(deletions);
  }
}

function belongsToAgentSeenState(key: string, agentId: string): boolean {
  const archivePrefix = "archive:";
  if (!key.startsWith(archivePrefix)) {
    return key.startsWith(`${agentId}:`);
  }
  const archiveAgentEnd = key.indexOf(":", archivePrefix.length);
  if (archiveAgentEnd === -1) {
    return agentId === "archive";
  }
  return key.slice(archivePrefix.length, archiveAgentEnd) === agentId;
}

export async function resetSessionBackfillIngestionState(params: {
  workspaceDir: string;
  agentId: string;
}): Promise<void> {
  const state = await readSessionIngestionState(params.workspaceDir);
  await writeSessionIngestionState(params.workspaceDir, {
    ...state,
    files: Object.fromEntries(
      Object.entries(state.files).filter(
        ([key, file]) => !key.startsWith(`${params.agentId}:`) || hasHeldSessionHistory(file),
      ),
    ),
    seenMessages: Object.fromEntries(
      Object.entries(state.seenMessages).filter(
        ([key]) => !belongsToAgentSeenState(key, params.agentId),
      ),
    ),
  });
}
