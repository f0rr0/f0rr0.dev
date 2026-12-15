import { sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";

import { githubRepositoryRefs as refs } from "@/db/schema";

export const resetRefRepair = {
  repairAttempts: 0,
  repairError: null,
  repairLeaseToken: null,
  repairLeaseUntil: null,
  repairProgress: null,
};

// Both inventory scans and webhooks can observe a head repeatedly. Only a
// different desired generation invalidates its lease, backoff and cursor.
const changed = sql`NOT ${refs.active}
  OR ${refs.headSha} <> excluded.head_sha
  OR ${refs.branchLineageId} IS DISTINCT FROM excluded.branch_lineage_id
  OR ${refs.kind} <> excluded.kind`;

const retainIfUnchanged = (column: AnyPgColumn) =>
  sql`CASE WHEN ${changed} THEN NULL ELSE ${column} END`;

export const refRepairOnConflict = {
  repairAttempts: sql`CASE WHEN ${changed} THEN 0 ELSE ${refs.repairAttempts} END`,
  repairError: retainIfUnchanged(refs.repairError),
  repairLeaseToken: retainIfUnchanged(refs.repairLeaseToken),
  repairLeaseUntil: retainIfUnchanged(refs.repairLeaseUntil),
  repairProgress: retainIfUnchanged(refs.repairProgress),
};
