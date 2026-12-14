import { randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import { getDatabase } from "@/db/client";
import { publicPageRefreshes as pages } from "@/db/schema";
import type { PublicPath } from "@/lib/public-page-versions";

export type Source = "github" | "codex";
export interface PageRefresh {
  path: PublicPath;
  versions: Partial<
    Record<Source | "visibility" | `${Source}Revision`, string>
  >;
  urgent: boolean;
  token: string;
}

export const queuePages = (
  source: Source,
  versions: Partial<Record<PublicPath, string>>,
  revision: string
) => {
  const stamp = `${source}Revision`;
  const values = Object.entries(versions).map(
    ([path, version]) =>
      sql`(${path}, ${JSON.stringify({ [source]: version, [stamp]: revision })}::jsonb)`
  );
  // The homepage has two independent producers. Merge atomically without
  // changing a live lease. Completion compares the entire claimed version.
  return sql`
    insert into ${pages} as p (path, versions)
    values ${sql.join(values, sql`, `)}
    on conflict (path) do update set
      versions = p.versions || excluded.versions,
      pending = p.pending or p.versions->>${source}::text is distinct from excluded.versions->>${source}::text
    where not p.versions @> excluded.versions
      and coalesce((p.versions->>${stamp}::text)::bigint,0) <= ${revision}::bigint
      ${source === "github" ? sql`and coalesce((p.versions->>'visibility')::bigint,0) <= ${revision}::bigint` : sql``}`;
};

// Use UTC slots just after intake. The Tokens detail page has its own slower
// cadence. A visibility change is actionable on every minute tick.
export const refreshDue = (now: SQL = sql`now()`) => sql`
  pending and (lease_until is null or lease_until <= ${now})
  and (urgent or
    (extract(minute from ${now} at time zone 'UTC')::int + 1)
      % (case when path = '/tokens' then 30 else 10 end) = 0)`;

export const claimPages = (now: SQL = sql`now()`) => sql`
  update ${pages} set lease_token = ${randomUUID()}::uuid, lease_until = ${now} + interval '1 minute'
  where ${refreshDue(now)}
  returning path, versions, urgent, lease_token as token`;

export const finishPage = (claim: PageRefresh, success: boolean) => sql`
  update ${pages} set
    pending = not (${success} and versions = ${JSON.stringify(claim.versions)}::jsonb),
    urgent = urgent and not ${success},
    lease_token = null, lease_until = null
  where path = ${claim.path} and lease_token = ${claim.token}::uuid`;

export const requestPageRefresh = async (
  source: Source,
  versions: Partial<Record<PublicPath, string>>,
  revision: string
) => {
  await getDatabase().execute(queuePages(source, versions, revision));
};
