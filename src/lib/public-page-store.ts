import { randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import { sitePreferences } from "@/content/site";
import { tokenPreferences } from "@/content/tokens";
import { getDatabase } from "@/db/client";
import { publicPageRefreshes as pages } from "@/db/schema";
import type { PublicPath } from "@/lib/public-page-versions";

// A digest change must refresh the stored target even on an idle deployment.
const TOKEN_DETAILS_FORMAT = "2";

export type Source = "github" | "codex";
export type PageStamps = Partial<
  Record<"githubDay" | "githubOrder" | "githubHead" | "codexDay", string>
>;
export interface PageRefresh {
  path: PublicPath;
  versions: PageStamps &
    Partial<
      Record<
        | Source
        | "codexFormat"
        | "visibility"
        | "verifyAfter"
        | `${Source}Revision`,
        string
      >
    >;
  urgent: boolean;
  token: string;
}

export const queuePages = (
  source: Source,
  versions: Partial<Record<PublicPath, string>>,
  revision: string,
  stamps: PageStamps = {}
) => {
  const stamp = `${source}Revision`;
  const day = `${source}Day`;
  const values = Object.entries(versions).map(([path, version]) => {
    const format =
      path === "/tokens" && source === "codex"
        ? { codexFormat: TOKEN_DETAILS_FORMAT }
        : {};
    return sql`(${path}, ${JSON.stringify({ ...stamps, ...format, [source]: version, [stamp]: revision })}::jsonb)`;
  });
  // The homepage has two independent producers. Merge atomically without
  // changing a live lease. Only rendered changes invalidate a successful warm.
  return sql`
    insert into ${pages} as p (path, versions)
    values ${sql.join(values, sql`, `)}
    on conflict (path) do update set
      versions = p.versions || excluded.versions,
      pending = p.pending or p.versions->>${source}::text is distinct from excluded.versions->>${source}::text
    where not p.versions @> excluded.versions
      and coalesce((p.versions->>${stamp}::text)::bigint,0) <= ${revision}::bigint
      and coalesce(p.versions->>${day}::text,'') <= coalesce(excluded.versions->>${day}::text,'')
      ${
        source === "github"
          ? sql`and coalesce((p.versions->>'githubOrder')::bigint,0) <= coalesce((excluded.versions->>'githubOrder')::bigint,0)
        and coalesce((p.versions->>'githubHead')::bigint,0) <= coalesce((excluded.versions->>'githubHead')::bigint,0)
        and coalesce((p.versions->>'visibility')::bigint,0) <= ${revision}::bigint`
          : sql``
      }`;
};

// The database sees revisions even if a publisher times out. These checks
// also catch calendar rollovers without an edit, sync or visitor.
const pageSlot = (now: SQL) =>
  sql`(extract(minute from ${now} at time zone 'UTC')::int + 1) % 5 = 0`;

const githubBehind = (now: SQL) => sql`exists (
  select 1 from public.github_public_feed_head h
  cross join (values ('/'),('/work')) as expected(path)
  left join public.public_page_refreshes p on p.path = expected.path
  where h.id and (
    p.versions->>'githubRevision' is distinct from h.feed_revision::text
    or p.versions->>'githubHead' is distinct from h.head_content_revision::text
    or p.versions->>'githubOrder' is distinct from h.ordering_revision::text
    or p.versions->>'githubDay' is distinct from to_char(${now} at time zone ${sitePreferences.timeZone},'YYYY-MM-DD')
  )
)`;

const codexBehind = (now: SQL) =>
  tokenPreferences.enabled
    ? sql`exists (
  select 1 from public.codex_public_revisions r
  left join public.public_page_refreshes p on p.path='/tokens'
  where r.scope='views' and (
    p.versions->>'codexRevision' is distinct from r.revision::text
    or p.versions->>'codexFormat' is distinct from ${TOKEN_DETAILS_FORMAT}::text
    or p.versions->>'codexDay' is distinct from to_char(${now} at time zone 'UTC','YYYY-MM-DD')
  )
)`
    : sql`false`;

export const codexPublicationDue = async () => {
  const {
    rows: [row],
  } = await getDatabase().execute<{ due: boolean }>(
    sql`select ${codexBehind(sql`now()`)} as due`
  );
  return row.due;
};

export const refreshDue = (now: SQL = sql`now()`) => sql`
  (lease_until is null or lease_until <= ${now})
  and (urgent or (pending and ${pageSlot(now)})
    or (versions->>'verifyAfter')::timestamptz <= ${now})`;

export const pageDispatchCondition = (now: SQL = sql`now()`) => sql`
  exists(select 1 from public.public_page_refreshes where ${refreshDue(now)})
  or (${pageSlot(now)} and (${githubBehind(now)} or ${codexBehind(now)}))`;

export const missingPageSources = async () => {
  const now = sql`now()`;
  const {
    rows: [sources],
  } = await getDatabase().execute<{
    github: boolean;
    codex: boolean;
    urgent: boolean;
  }>(sql`
    select ${githubBehind(now)} as github, ${codexBehind(now)} as codex,
      exists(select 1 from public.public_page_refreshes where urgent) as urgent`);
  return sources;
};

export const claimPages = (now: SQL = sql`now()`) => sql`
  update ${pages} set lease_token = ${randomUUID()}::uuid, lease_until = ${now} + interval '1 minute'
  where ${refreshDue(now)}
  returning path, versions, urgent, lease_token as token`;

export const finishPage = (claim: PageRefresh, success: boolean) => sql`
  update ${pages} set
    pending = not (${success}
      and versions->>'github' is not distinct from ${claim.versions.github ?? null}::text
      and versions->>'codex' is not distinct from ${claim.versions.codex ?? null}::text
      and versions->>'visibility' is not distinct from ${claim.versions.visibility ?? null}::text),
    versions = case when versions->>'verifyAfter' = ${claim.versions.verifyAfter ?? null}::text
        and (versions->>'verifyAfter')::timestamptz <= now() then versions - 'verifyAfter' else versions end,
    urgent = urgent and not ${success},
    lease_token = null, lease_until = null
  where path = ${claim.path} and lease_token = ${claim.token}::uuid`;

export const requestPageRefresh = async (
  source: Source,
  versions: Partial<Record<PublicPath, string>>,
  revision: string,
  stamps: PageStamps = {}
) => {
  await getDatabase().execute(queuePages(source, versions, revision, stamps));
};
