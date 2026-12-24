import { isSnapshotDisplayEligible, normalizeMetersReport } from "./generated/core";

/* A device already has meter rows. It needs the same validation as a paste
   without loading every connector that can parse a pasted document. */
export function normalizeReadings(rows: readonly unknown[]) {
  const { snapshots, rejected } = normalizeMetersReport(rows);
  return { snapshots: snapshots.filter(isSnapshotDisplayEligible), rejected };
}
