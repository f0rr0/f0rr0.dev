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
  githubWorkUnits,
} from "@/db/schema";
import { TRACKED_GITHUB_ACCOUNTS } from "@/lib/github-commits-core";
import { PIPELINE_POLICY_DIGEST } from "@/lib/github-work-unit-projection-state";
import {
  eventsDue,
  availableLease,
  discoveryDue,
  eligibleRefRepair,
  enrichmentDue,
  patchDue,
  pullRequestDue,
  pushDue,
  signalDue,
} from "@/lib/github-worker-eligibility";

const accounts = sql.join(
  TRACKED_GITHUB_ACCOUNTS.map((login) => sql`(${login})`),
  sql`, `
);

export const eventsDispatchCondition = (now: SQL = sql`now()`) => sql`exists (
 select 1 from (values ${accounts}) as tracked(login)
 left join public.github_account_checkpoints on account=login
 where account is null or ${eventsDue(now)}
)`;

// A single read plans all queue probes. The scheduler and worker use the
// same predicates, and each actual claim still rechecks its lease.
export interface WorkerQueues {
  accounts: string[];
  observations: boolean;
  signals: boolean;
  prs: boolean;
  refs: boolean;
  patches: boolean;
  commits: boolean;
  discovery: boolean;
  projection: boolean;
  recovery: boolean;
}

export const workerQueues = (now: SQL = sql`now()`) => {
  const coverage = sql`(select min(ref_backfill_since_at) from active_accounts)`;
  return sql`
      with tracked(login) as (values ${accounts}),
      active_accounts as (
        select login, c.ref_backfill_since_at from tracked
        left join public.github_account_checkpoints c on c.account = login
        where c.paused is not true
      )
      select array(select login from active_accounts) as accounts,
        exists(select 1 from public.${githubWorkUnits} where ${patchDue(now)}) as patches,
        extract(minute from ${now} at time zone 'UTC') = 2 as recovery,
        exists (select 1 from public.${githubPublicFeedHead}
          where projection_request_token is not null
             or summary_policy_digest is distinct from ${PIPELINE_POLICY_DIGEST}) as projection,
        exists (select 1 from public.${githubPushObservations}
          where account in (select login from active_accounts) and ${pushDue(now)}) as observations,
        exists (select 1 from public.${githubPullRequestSignals}
          where account in (select login from active_accounts) and ${signalDue(now)}) as signals,
        exists (select 1 from public.${githubPullRequests}
          where account in (select login from active_accounts) and ${pullRequestDue(now)}) as prs,
        exists (select 1 from public.${githubRepositoryRefs}
          left join public.${githubRefGenerations} using (repository_id,ref_name)
          where ${availableLease(now)}
            and (not active or ${coverage} is not null)
            and ${eligibleRefRepair({ activeRepairsEnabled: true, coverageSinceAt: coverage })}) as refs,
        exists (select 1 from public.${githubCommits}
          where author_login in (select login from active_accounts) and ${discoveryDue(now)}) as discovery,
        exists (select 1 from public.${githubCommits}
          where author_login in (select login from active_accounts) and ${enrichmentDue(now)}) as commits`;
};

export const workerDispatchCondition = (now: SQL = sql`now()`) => sql`exists (
  select 1 from (${workerQueues(now)}) queues
  where recovery or patches or projection or observations or signals or prs or refs or discovery or commits
)`;
