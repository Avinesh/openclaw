import { t } from "../../lib/reactive/i18n.ts";
import type { SessionBackfillGatewayResult, SessionBackfillProgress } from "./view-types.ts";

export function hasHeldBackfillHistory(result: SessionBackfillGatewayResult): boolean {
  return (
    result.legacyProgress?.some(
      (entry) =>
        entry.status === "snapshot-changed" || (entry.uncertainContentIndexes?.length ?? 0) > 0,
    ) ?? false
  );
}

export function backfillPreviewNote(result: SessionBackfillGatewayResult): string | null {
  if (hasHeldBackfillHistory(result)) {
    return t("memoryImport.backfill.heldHistory");
  }
  return result.perDay.length ? null : t("memoryImport.backfill.noCandidates");
}

export function backfillProgressHeading(progress: SessionBackfillProgress): string {
  if (progress.status === "running") {
    return t("memoryImport.backfill.progress", {
      days: String(progress.days),
      staged: String(progress.staged),
    });
  }
  return t(
    progress.status === "complete-with-holds"
      ? "memoryImport.backfill.eligibleComplete"
      : "memoryImport.backfill.complete",
    { count: String(progress.staged) },
  );
}
