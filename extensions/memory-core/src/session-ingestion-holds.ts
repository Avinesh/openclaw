import { createHash } from "node:crypto";
import type { LegacyEntryHold, SessionIngestionFileState } from "./dreaming-ingestion-state.js";
import type { SessionIngestionCandidate } from "./session-ingestion-lines.js";

// Sorted full SHA-256 digests: fixed-width keys, with no transcript text in the checkpoint.
const DIGEST_WIDTH = 43;

function entryIdDigest(id: string) {
  return createHash("sha256").update(id, "utf16le").digest("base64url");
}

export function mergeHeldEntryIds(
  previous: LegacyEntryHold | undefined,
  scope: string,
  ids: ReadonlySet<string>,
): LegacyEntryHold {
  if (!ids.size) {
    return previous ?? { scope, hashes: "" };
  }
  const hashes = new Set<string>();
  if (previous) {
    for (let i = 0; i < previous.hashes.length; i += DIGEST_WIDTH) {
      hashes.add(previous.hashes.slice(i, i + DIGEST_WIDTH));
    }
  }
  for (const id of ids) {
    hashes.add(entryIdDigest(id));
  }
  return previous && hashes.size === previous.hashes.length / DIGEST_WIDTH
    ? previous
    : { scope, hashes: [...hashes].toSorted().join("") };
}

function hasHeldDigest({ hashes }: LegacyEntryHold, digest: string) {
  let low = 0;
  let high = hashes.length / DIGEST_WIDTH;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    const key = hashes.slice(mid * DIGEST_WIDTH, (mid + 1) * DIGEST_WIDTH);
    if (key === digest) {
      return true;
    }
    if (key < digest) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }
  return false;
}

export function holdMatchingSessionCopies(
  file: SessionIngestionFileState,
  scope: string,
  holds: readonly LegacyEntryHold[] | undefined,
  candidates: Iterable<SessionIngestionCandidate>,
  onHold: (candidate: SessionIngestionCandidate) => void,
): SessionIngestionFileState {
  if (!file.legacyEntryHold && !holds?.length) {
    return file;
  }
  const ids = new Set<string>();
  const positions: number[] = [];
  for (const candidate of candidates) {
    const digest = candidate.entryId && entryIdDigest(candidate.entryId);
    if (digest && file.legacyEntryHold && hasHeldDigest(file.legacyEntryHold, digest)) {
      // This checkpoint already identifies the turn; no additional position or ID is needed.
      onHold(candidate);
      continue;
    }
    if (!digest || holds?.some((hold) => hasHeldDigest(hold, digest))) {
      positions.push(candidate.contentIndex);
      if (candidate.entryId) {
        ids.add(candidate.entryId);
      }
      onHold(candidate);
    }
  }
  if (!positions.length) {
    return file;
  }
  return {
    ...file,
    legacyEntryHold: mergeHeldEntryIds(file.legacyEntryHold, scope, ids),
    legacyUncertainContentIndexes: [
      ...(file.legacyUncertainContentIndexes ?? []),
      ...positions,
    ].toSorted((a, b) => a - b),
  };
}

export function indexHeldEntryIds(files: Record<string, { legacyEntryHold?: LegacyEntryHold }>) {
  const holds = new Map<string, LegacyEntryHold[]>();
  for (const { legacyEntryHold: hold } of Object.values(files)) {
    if (hold) {
      const bucket = holds.get(hold.scope) ?? [];
      bucket.push(hold);
      holds.set(hold.scope, bucket);
    }
  }
  return holds;
}
