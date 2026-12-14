import {
  and,
  eq,
  gte,
  inArray,
  isNotNull,
  lt,
  lte,
  or,
  sql,
} from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import {
  githubActivitySnapshots,
  githubWorkUnitSummaryAttempts,
  githubWorkUnitSummaryDailyUsage,
  githubWorkUnits,
} from "@/db/schema";
import { GITHUB_SUMMARY_REQUEST_BUDGET } from "@/lib/github-cron-config";
import { GITHUB_WORK_UNIT_SUMMARY_RECIPE } from "@/lib/github-work-unit-summary";

export const MAXIMUM_STARTED_REQUESTS = 2;

// The scheduler checks before dispatch. The worker repeats the check under
// its claim lock because another invocation may have used the last slot.
export const summaryCapacityAt = (now: SQL) => {
  const { daily, monthly } = GITHUB_SUMMARY_REQUEST_BUDGET;
  return sql`
    with clock as (select ${now} at time zone 'UTC' as utc_now),
    usage as (
      select coalesce(sum(started_requests) filter (where day = utc_now::date), 0)::int as daily,
             coalesce(sum(started_requests), 0)::int as monthly
      from public.${githubWorkUnitSummaryDailyUsage} cross join clock
      where day >= date_trunc('month', utc_now)::date
        and day < (date_trunc('month', utc_now) + interval '1 month')::date
    )
    select daily, monthly,
           daily < ${daily} and monthly < ${monthly} as available,
           daily < floor(${daily} * extract(epoch from utc_now::time) / 86400) as historical
    from usage cross join clock
  `;
};

const savedAttemptExists = sql<boolean>`exists (
  select 1 from public.${githubActivitySnapshots} s
  where s.work_unit_id = ${githubWorkUnitSummaryAttempts.workUnitId}
    and s.outcome_digest = ${githubWorkUnitSummaryAttempts.outcomeDigest}
    and s.summary_input_digest = ${githubWorkUnitSummaryAttempts.summaryInputDigest}
    and s.attribution_mode = ${githubWorkUnitSummaryAttempts.attributionMode}
    and s.payload->>'headline' is null
)`;

// A saved snapshot without a live work unit needs a historical slot.
export const claimableSummaryAt = (now: SQL, historicalCapacity: SQL) =>
  and(
    or(
      gte(githubWorkUnits.activityAt, sql`${now} - interval '24 hours'`),
      historicalCapacity
    ),
    inArray(githubWorkUnitSummaryAttempts.state, ["pending", "retryable"]),
    lte(githubWorkUnitSummaryAttempts.debounceUntil, now),
    lt(githubWorkUnitSummaryAttempts.startedRequests, MAXIMUM_STARTED_REQUESTS),
    isNotNull(githubWorkUnitSummaryAttempts.requestPayload),
    eq(githubWorkUnitSummaryAttempts.recipe, GITHUB_WORK_UNIT_SUMMARY_RECIPE),
    or(
      savedAttemptExists,
      and(
        eq(
          githubWorkUnits.summaryEvaluationDigest,
          githubWorkUnits.summaryEvaluatedDigest
        ),
        eq(
          githubWorkUnits.outcomeDigest,
          githubWorkUnitSummaryAttempts.outcomeDigest
        ),
        eq(
          githubWorkUnits.summaryInputDigest,
          githubWorkUnitSummaryAttempts.summaryInputDigest
        ),
        eq(
          githubWorkUnits.attributionMode,
          githubWorkUnitSummaryAttempts.attributionMode
        )
      )
    )
  );
