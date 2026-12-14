import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";

import {
  githubCommits,
  githubPublicFeedHead,
  githubPullRequestSignals,
  githubPullRequests,
  githubPushObservations,
  githubRefGenerations,
  githubRepositoryRefs,
} from "../src/db/schema";
import { TRACKED_GITHUB_ACCOUNTS } from "../src/lib/github-commits-core";
import { PIPELINE_POLICY_DIGEST } from "../src/lib/github-work-unit-projection-state";
import {
  eventsDue,
  availableLease,
  discoveryDue,
  eligibleRefRepair,
  enrichmentDue,
  pullRequestDue,
  pushDue,
  signalDue,
} from "../src/lib/github-worker-eligibility";

const accounts = sql.join(
  TRACKED_GITHUB_ACCOUNTS.map((login) => sql`(${login})`),
  sql`, `
);

export const eventsDispatchCondition = (now: SQL = sql`now()`) => sql`exists (
 select 1 from (values ${accounts}) as tracked(login)
 left join public.github_account_checkpoints on account=login
 where account is null or ${eventsDue(now)}
)`;

// The first slot each hour also repairs missing signals, stale publication
// state and interrupted processing. All other slots require actionable work.
export const workerDispatchCondition = (now: SQL = sql`now()`) => {
  const coverage = sql`(select min(ref_backfill_since_at) from active_accounts)`;
  return sql`
    extract(minute from ${now} at time zone 'UTC') = 2 or exists (
      with tracked(login) as (values ${accounts}),
      active_accounts as (
        select login, c.ref_backfill_since_at from tracked
        left join public.github_account_checkpoints c on c.account = login
        where c.paused is not true
      )
      select 1 where
        exists (select 1 from public.${githubPublicFeedHead}
          where projection_request_token is not null or summarizing
             or not exists (select 1 from public.public_page_refreshes
                  where path='/work' and versions->>'githubRevision'=feed_revision::text)
             or summary_policy_digest is distinct from ${PIPELINE_POLICY_DIGEST})
        or exists (select 1 from public.${githubPushObservations}
          where account in (select login from active_accounts) and ${pushDue(now)})
        or exists (select 1 from public.${githubPullRequestSignals}
          where account in (select login from active_accounts) and ${signalDue(now)})
        or exists (select 1 from public.${githubPullRequests}
          where account in (select login from active_accounts) and ${pullRequestDue(now)})
        or exists (select 1 from public.${githubRepositoryRefs}
          left join public.${githubRefGenerations} using (repository_id,ref_name)
          where ${availableLease(now)}
            and (not active or ${coverage} is not null)
            and ${eligibleRefRepair({ activeRepairsEnabled: true, coverageSinceAt: coverage })})
        or exists (select 1 from public.${githubCommits}
          where author_login in (select login from active_accounts)
          and (${discoveryDue(now)} or ${enrichmentDue(now)}))
    )`;
};
