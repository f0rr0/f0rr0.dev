import {
  and,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lte,
  ne,
  or,
  sql,
} from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";

import {
  githubAccountCheckpoints,
  githubAccountRepositoryCatalogs,
  githubCommits,
  githubPullRequests,
  githubPullRequestSignals,
  githubPushObservations,
  githubRefGenerations,
  githubRepositories,
  githubRepositoryRefs,
} from "@/db/schema";
import { ZERO_SHA } from "@/lib/github-commits-core";

// pg_cron uses the database clock. Workers repeat these checks with their
// transaction's claim time before acquiring a lease.
type Clock = Date | SQL;

export const eventsDue = (now: Clock) => {
  const checkpoint = githubAccountCheckpoints;
  const previous =
    now instanceof Date
      ? new Date(now.getTime() - 60_000)
      : sql`${now} - interval '1 minute'`;
  return and(
    eq(checkpoint.paused, false),
    or(
      isNull(checkpoint.eventsNextPollAt),
      lte(checkpoint.eventsNextPollAt, now)
    ),
    or(
      isNull(checkpoint.eventsLastAttemptedAt),
      lte(checkpoint.eventsLastAttemptedAt, previous)
    )
  );
};

const queueDue = (
  state: AnyPgColumn,
  leaseUntil: AnyPgColumn,
  now: Clock,
  pending = ["pending"]
) =>
  or(
    and(inArray(state, pending), or(isNull(leaseUntil), lte(leaseUntil, now))),
    and(eq(state, "processing"), lte(leaseUntil, now))
  );

export const pushDue = (now: Clock) =>
  queueDue(
    githubPushObservations.state,
    githubPushObservations.leaseUntil,
    now,
    ["pending", "deferred"]
  );
export const signalDue = (now: Clock) =>
  queueDue(
    githubPullRequestSignals.state,
    githubPullRequestSignals.leaseUntil,
    now
  );

export const enrichmentDue = (now: Clock) =>
  or(
    queueDue(
      githubCommits.enrichmentState,
      githubCommits.enrichmentLeaseUntil,
      now
    ),
    and(
      eq(githubCommits.enrichmentState, "complete"),
      isNotNull(githubCommits.fileFactsPrunedAt),
      // Keep the equality predicates inside EXISTS so PostgreSQL can probe
      // each membership index instead of materializing all ref memberships.
      sql`exists (
        select 1 from public.github_referenced_commits r
        where r.repository_id = ${githubCommits.repositoryId}
          and r.sha = ${githubCommits.sha}
      )`
    )
  );

export const discoveryDue = (now: Clock) =>
  and(
    eq(githubCommits.enrichmentState, "complete"),
    queueDue(
      githubCommits.pullRequestDiscoveryState,
      githubCommits.pullRequestDiscoveryLeaseUntil,
      now
    )
  );

export const pullRequestDue = (now: Clock, ageCondition?: SQL) =>
  and(
    isNotNull(githubPullRequests.nextReconcileAt),
    lte(githubPullRequests.nextReconcileAt, now),
    or(
      and(eq(githubPullRequests.state, "open"), ageCondition),
      inArray(githubPullRequests.state, ["closed", "merged"])
    )
  );

export const availableLease = (now: Clock) =>
  or(
    isNull(githubRepositoryRefs.repairLeaseToken),
    lte(githubRepositoryRefs.repairLeaseUntil, now)
  );

const refChanged = (coverageSinceAt: Clock | null) =>
  or(
    isNull(githubRefGenerations.headSha),
    ne(githubRefGenerations.headSha, githubRepositoryRefs.headSha),
    ne(
      githubRefGenerations.branchLineageId,
      githubRepositoryRefs.branchLineageId
    ),
    coverageSinceAt === null
      ? undefined
      : gt(githubRefGenerations.coverageSinceAt, coverageSinceAt)
  );

const desiredRefNeedsRepair = (coverageSinceAt: Clock | null) =>
  or(
    and(
      eq(githubRepositoryRefs.active, true),
      eq(githubRepositoryRefs.projectionRelevant, true),
      // Check the catalog only for mismatched heads. Otherwise the planner
      // can run a correlated inventory scan for every healthy ref.
      sql`case when ${refChanged(coverageSinceAt)} then coalesce((
        select bool_or(c.active_access or c.observed_at < ${githubRepositoryRefs.lastObservedAt})
        from public.${githubAccountRepositoryCatalogs} c
        where c.repository_id = ${githubRepositoryRefs.repositoryId}
      ), true) else false end`
    ),
    and(
      eq(githubRepositoryRefs.active, false),
      isNotNull(githubRefGenerations.headSha)
    )
  );

export const eligibleRefRepair = (input: {
  activeRepairsEnabled: boolean;
  coverageSinceAt: Clock | null;
  repositoryId?: string | null;
}) =>
  and(
    eq(githubRepositoryRefs.kind, "head"),
    desiredRefNeedsRepair(input.coverageSinceAt),
    input.activeRepairsEnabled
      ? undefined
      : eq(githubRepositoryRefs.active, false),
    input.repositoryId === undefined || input.repositoryId === null
      ? undefined
      : eq(githubRepositoryRefs.repositoryId, input.repositoryId)
  );

// Only synthetic new-branch pushes ask for the same unbounded history as a
// full ref scan. Never substitute a ref for a comparison or provider evidence.
export const unexpandedRefPush = and(
  eq(githubPushObservations.source, "refs"),
  eq(githubPushObservations.beforeSha, ZERO_SHA),
  isNull(githubPushObservations.expectedCommitCount),
  isNull(githubPushObservations.historyUntilAt),
  isNull(githubPushObservations.historySinceAt),
  isNull(githubPushObservations.historyProgress),
  isNull(githubPushObservations.historyBlocks),
  sql`cardinality(${githubPushObservations.knownShas}) = 0`
);

// When a ref moves, loses access or fails, the independent observation
// immediately becomes claimable again using its original immutable tip.
export const waitingForRefHistory = and(
  unexpandedRefPush,
  sql`exists (
    select 1 from ${githubRepositoryRefs}
    join ${githubRepositories} on ${githubRepositories.id} = ${githubRepositoryRefs.repositoryId}
    left join ${githubRefGenerations} using (repository_id,ref_name)
    where ${githubRepositoryRefs.repositoryId} = ${githubPushObservations.repositoryId}
      and ${githubRepositoryRefs.refName} = ${githubPushObservations.refName}
      and ${githubRepositoryRefs.headSha} = ${githubPushObservations.afterSha}
      and ${githubRepositories.fullName} = ${githubPushObservations.repositoryNameSnapshot}
      and ${githubRepositoryRefs.repairError} is null
      and ${githubRefGenerations.repositoryId} is null
      and ${eligibleRefRepair({ activeRepairsEnabled: true, coverageSinceAt: null })}
  )`
);
