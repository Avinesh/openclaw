import path from "node:path";
import { extractErrorCode } from "openclaw/plugin-sdk/error-runtime";
import {
  advanceSessionIngestionCheckpoint,
  type SessionIngestionFileState,
} from "./dreaming-ingestion-state.js";
import { readWorkspaceText } from "./memory-workspace-files.js";
import { readSessionBackfillReservations } from "./session-backfill-lifecycle.js";
import { SESSION_CORPUS_RELATIVE_DIR } from "./session-ingestion.js";

export type LegacySessionLine = {
  contentIndex: number;
  hash: string;
  observedAt: number;
  rendered?: string;
  priorScopeSeen: boolean;
};

/** Consult release side effects only while converting an ID-less, verified source prefix. */
export function createLegacyProgressReader(workspaceDir: string) {
  let journal: ReturnType<typeof readSessionBackfillReservations> | undefined;
  return async (params: {
    file: SessionIngestionFileState;
    agentId: string;
    stateKey: string;
    scope: string;
    lines: LegacySessionLine[];
    seen: ReadonlySet<string>;
  }): Promise<SessionIngestionFileState> => {
    const { file, lines, agentId, stateKey, scope, seen } = params;
    const counts = new Map<string, number>();
    const citations = new Map<string, number>();
    const disputed = new Set<string>();
    const byDay = new Map<number, LegacySessionLine[]>();
    const staged: number[] = [];
    for (const line of lines) {
      const { contentIndex, hash, rendered } = line;
      counts.set(hash, (counts.get(hash) ?? 0) + 1);
      if (rendered) {
        citations.set(rendered, (citations.get(rendered) ?? 0) + 1);
      }
      if (contentIndex < file.lastContentLine || line.priorScopeSeen) {
        // A release cursor describes positions, not which of two colliding IDs was staged.
        disputed.add(hash);
        continue;
      }
      if (!seen.has(hash)) {
        journal ??= readSessionBackfillReservations(workspaceDir);
        if (!(await journal).reserved({ stateKey, scope, contentIndex, hash })) {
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
      for (const { contentIndex, hash, rendered } of positions) {
        // A reservation without an append must remain eligible for retry.
        if (rendered && !appended.has(rendered) && !seen.has(hash)) {
          continue;
        }
        if (counts.get(hash)! > 1) {
          disputed.add(hash);
        } else if (
          rendered &&
          appended.has(rendered) &&
          citations.get(rendered) === 1 &&
          (seen.has(hash) || !(await journal)?.hasBaseline(agentId))
        ) {
          staged.push(contentIndex);
        } else {
          // A truncated citation or one left by an earlier rollback is not proof.
          uncertain.add(contentIndex);
        }
      }
    }
    for (const { hash, contentIndex, priorScopeSeen } of lines) {
      if (priorScopeSeen || (disputed.has(hash) && counts.get(hash)! > 1)) {
        uncertain.add(contentIndex);
      }
    }
    if (!file.lastContentLine && !staged.length && !uncertain.size) {
      return file;
    }
    return advanceSessionIngestionCheckpoint(
      { ...file, legacyUncertainContentIndexes: [...uncertain].toSorted((a, b) => a - b) },
      file.lastContentLine,
      staged,
    );
  };
}
