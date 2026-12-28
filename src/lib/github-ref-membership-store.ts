import { randomUUID } from "node:crypto";

import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";

import { getDatabase } from "@/db/client";
import {
  githubAccountCheckpoints,
  githubCommits,
  githubPushObservations,
  githubRefGenerations,
  githubRefMemberships,
  githubRepositories,
  githubRepositoryRefs,
} from "@/db/schema";
import type {
  GitHubRefMembershipSource,
  GitHubCurrentRefMembershipReference,
  GitHubRefRepairProgress,
} from "@/lib/github-activity-processor";
import { githubActivityRetryAt } from "@/lib/github-activity-worker-core";
import {
  TRACKED_GITHUB_USER_IDS,
  trackedGitHubAccountFrom,
} from "@/lib/github-commits-core";
import type { TrackedGitHubAccount } from "@/lib/github-commits-core";
import { completedPushHistory } from "@/lib/github-push-history";
import { resetRefRepair } from "@/lib/github-ref-repair-state";
import { requestGitHubProjectionAfterRefRepair } from "@/lib/github-work-unit-projection-state";
import {
  availableLease,
  eligibleRefRepair,
  unexpandedRefPush,
} from "@/lib/github-worker-eligibility";

const DEFAULT_LEASE_MS = 5 * 60 * 1000;
const SHA = /^[a-f0-9]{40}$/u;

interface GitHubRefRepairIdentity {
  attemptCount: number;
  branchLineageId: string;
  desiredHeadSha: string;
  leaseToken: string;
  observedAt: Date;
  refName: string;
  repository: string;
  repositoryId: string;
}

export interface ClaimedActiveGitHubRefRepair extends GitHubRefRepairIdentity {
  account: TrackedGitHubAccount;
  active: true;
  coverageSinceAt: Date;
  previousHeadSha?: string;
  progress: GitHubRefRepairProgress | null;
}

export interface ClaimedDeletedGitHubRefRepair extends GitHubRefRepairIdentity {
  account: null;
  active: false;
  coverageSinceAt: null;
}

export type ClaimedGitHubRefRepair =
  | ClaimedActiveGitHubRefRepair
  | ClaimedDeletedGitHubRefRepair;

export interface GitHubRefRepairCompletion {
  generation: number | null;
  insertedCommits: number;
  memberCount: number;
  stale: boolean;
}

export const githubCurrentRefMembershipReferenceFrom = (
  repair: ClaimedActiveGitHubRefRepair
): GitHubCurrentRefMembershipReference => ({
  account: repair.account,
  coverageSinceAt: repair.coverageSinceAt,
  headSha: repair.desiredHeadSha,
  previousHeadSha: repair.previousHeadSha,
  progress: repair.progress,
  observedAt: repair.observedAt,
  refName: repair.refName,
  repository: repair.repository,
  repositoryId: repair.repositoryId,
});

const repairIdentity = (repair: GitHubRefRepairIdentity) =>
  and(
    eq(githubRepositoryRefs.repositoryId, repair.repositoryId),
    eq(githubRepositoryRefs.refName, repair.refName),
    eq(githubRepositoryRefs.kind, "head"),
    eq(githubRepositoryRefs.repairLeaseToken, repair.leaseToken)
  );

const validLimit = (limit: number) => {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
    throw new RangeError(
      "GitHub ref repair claim limit must be between 1 and 100."
    );
  }
  return limit;
};

/**
 * Expands durable current-ref coverage without changing an account's pause
 * state. Repeating the same or a newer request is a no-op.
 */
export const lowerGitHubRefBackfillSinceAt = async (
  accounts: readonly TrackedGitHubAccount[],
  sinceAt: Date
) => {
  const uniqueAccounts = [...new Set(accounts)];
  if (
    uniqueAccounts.length === 0 ||
    uniqueAccounts.some((account) => trackedGitHubAccountFrom(account) === null)
  ) {
    throw new TypeError("GitHub ref coverage accounts are invalid.");
  }
  if (Number.isNaN(sinceAt.getTime())) {
    throw new RangeError("The GitHub ref coverage start is invalid.");
  }

  await getDatabase()
    .insert(githubAccountCheckpoints)
    .values(
      uniqueAccounts.map((account) => ({
        account,
        refBackfillSinceAt: sinceAt,
      }))
    )
    .onConflictDoUpdate({
      set: {
        refBackfillSinceAt: sql`least(${githubAccountCheckpoints.refBackfillSinceAt}, excluded.ref_backfill_since_at)`,
      },
      target: githubAccountCheckpoints.account,
    });
};

/**
 * Claims only desired heads whose last complete reachability generation is
 * stale, plus deleted heads whose complete generation still exists.
 */
export const claimGitHubRefRepairs = async (input: {
  limit: number;
  now?: Date;
  repositoryId?: string | null;
}): Promise<readonly ClaimedGitHubRefRepair[]> => {
  const now = input.now ?? new Date();
  const limit = validLimit(input.limit);

  return await getDatabase().transaction(async (transaction) => {
    const checkpoints = await transaction
      .select({
        account: githubAccountCheckpoints.account,
        coverageSinceAt: githubAccountCheckpoints.refBackfillSinceAt,
      })
      .from(githubAccountCheckpoints)
      .where(eq(githubAccountCheckpoints.paused, false))
      .orderBy(asc(githubAccountCheckpoints.refBackfillSinceAt));
    const checkpoint = checkpoints
      .map((row) => ({
        account: trackedGitHubAccountFrom(row.account),
        coverageSinceAt: row.coverageSinceAt,
      }))
      .find(
        (
          row
        ): row is {
          account: TrackedGitHubAccount;
          coverageSinceAt: Date;
        } => row.account !== null
      );

    const candidates = await transaction
      .select({
        active: githubRepositoryRefs.active,
        attemptCount: githubRepositoryRefs.repairAttempts,
        branchLineageId: githubRepositoryRefs.branchLineageId,
        desiredHeadSha: githubRepositoryRefs.headSha,
        previousHeadSha: sql<string | null>`case
          when ${githubRefGenerations.branchLineageId} = ${githubRepositoryRefs.branchLineageId}
            and ${githubRefGenerations.coverageSinceAt} = ${checkpoint?.coverageSinceAt.toISOString() ?? null}::timestamptz
          then ${githubRefGenerations.headSha} end`,
        observedAt: githubRepositoryRefs.lastObservedAt,
        refName: githubRepositoryRefs.refName,
        repository: githubRepositories.fullName,
        repositoryId: githubRepositoryRefs.repositoryId,
      })
      .from(githubRepositoryRefs)
      .innerJoin(
        githubRepositories,
        eq(githubRepositories.id, githubRepositoryRefs.repositoryId)
      )
      .leftJoin(
        githubRefGenerations,
        and(
          eq(
            githubRefGenerations.repositoryId,
            githubRepositoryRefs.repositoryId
          ),
          eq(githubRefGenerations.refName, githubRepositoryRefs.refName)
        )
      )
      .where(
        and(
          availableLease(now),
          eligibleRefRepair({
            activeRepairsEnabled: checkpoint !== undefined,
            coverageSinceAt: checkpoint?.coverageSinceAt ?? null,
            repositoryId: input.repositoryId,
          })
        )
      )
      .orderBy(
        // New work gets the next slot before a long-running history scan.
        asc(sql`${githubRepositoryRefs.repairProgress} is not null`),
        asc(githubRepositoryRefs.repairAttempts),
        desc(
          sql<number>`CASE
            WHEN ${githubRepositories.defaultBranch} IS NOT NULL
              AND ${githubRepositoryRefs.refName} = 'refs/heads/' || ${githubRepositories.defaultBranch}
            THEN 1
            ELSE 0
          END`
        ),
        desc(githubRepositoryRefs.lastObservedAt),
        asc(githubRepositoryRefs.repositoryId),
        asc(githubRepositoryRefs.refName)
      )
      .limit(limit);

    const claimed: ClaimedGitHubRefRepair[] = [];
    for (const candidate of candidates) {
      if (claimed.length >= limit) {
        break;
      }
      if (candidate.active && checkpoint === undefined) {
        continue;
      }
      if (candidate.branchLineageId === null) {
        throw new Error("A GitHub head has no branch lineage.");
      }
      const leaseToken = randomUUID();
      const [updated] = await transaction
        .update(githubRepositoryRefs)
        .set({
          repairAttempts: candidate.attemptCount + 1,
          repairLeaseToken: leaseToken,
          repairLeaseUntil: new Date(now.getTime() + DEFAULT_LEASE_MS),
        })
        .where(
          and(
            eq(githubRepositoryRefs.repositoryId, candidate.repositoryId),
            eq(githubRepositoryRefs.refName, candidate.refName),
            eq(githubRepositoryRefs.kind, "head"),
            eq(githubRepositoryRefs.active, candidate.active),
            eq(githubRepositoryRefs.headSha, candidate.desiredHeadSha),
            eq(githubRepositoryRefs.branchLineageId, candidate.branchLineageId),
            availableLease(now)
          )
        )
        .returning({ progress: githubRepositoryRefs.repairProgress });
      if (updated === undefined) {
        continue;
      }
      const common = {
        attemptCount: candidate.attemptCount + 1,
        branchLineageId: candidate.branchLineageId,
        desiredHeadSha: candidate.desiredHeadSha,
        leaseToken,
        observedAt: candidate.observedAt,
        refName: candidate.refName,
        repository: candidate.repository,
        repositoryId: candidate.repositoryId,
      };
      if (!candidate.active) {
        claimed.push({
          ...common,
          account: null,
          active: false,
          coverageSinceAt: null,
        });
      } else if (checkpoint !== undefined) {
        claimed.push({
          ...common,
          account: checkpoint.account,
          active: true,
          coverageSinceAt: checkpoint.coverageSinceAt,
          previousHeadSha: candidate.previousHeadSha ?? undefined,
          progress: updated.progress,
        });
      }
    }
    return claimed;
  });
};

export interface GitHubRefRepairBacklog {
  remaining: number;
  retryAt: Date | null;
}

/** Reads durable desired generations that have not reached a complete match. */
export const readGitHubRefRepairBacklog = async (input: {
  now?: Date;
  repositoryId?: string | null;
}): Promise<GitHubRefRepairBacklog> => {
  const now = input.now ?? new Date();
  return await getDatabase().transaction(
    async (transaction) => {
      const checkpointRows = await transaction
        .select({
          account: githubAccountCheckpoints.account,
          coverageSinceAt: githubAccountCheckpoints.refBackfillSinceAt,
        })
        .from(githubAccountCheckpoints)
        .where(eq(githubAccountCheckpoints.paused, false))
        .orderBy(asc(githubAccountCheckpoints.refBackfillSinceAt));
      const checkpoint = checkpointRows
        .map((row) => ({
          account: trackedGitHubAccountFrom(row.account),
          coverageSinceAt: row.coverageSinceAt,
        }))
        .find((row) => row.account !== null);
      const rows = await transaction
        .select({ retryAt: githubRepositoryRefs.repairLeaseUntil })
        .from(githubRepositoryRefs)
        .leftJoin(
          githubRefGenerations,
          and(
            eq(
              githubRefGenerations.repositoryId,
              githubRepositoryRefs.repositoryId
            ),
            eq(githubRefGenerations.refName, githubRepositoryRefs.refName)
          )
        )
        .where(
          eligibleRefRepair({
            activeRepairsEnabled: checkpoint !== undefined,
            coverageSinceAt: checkpoint?.coverageSinceAt ?? null,
            repositoryId: input.repositoryId,
          })
        );
      const retryTimes = rows.flatMap(({ retryAt }) =>
        retryAt !== null && retryAt > now ? [retryAt.getTime()] : []
      );
      return {
        remaining: rows.length,
        retryAt:
          rows.length > 0 && retryTimes.length === rows.length
            ? new Date(Math.min(...retryTimes))
            : null,
      };
    },
    { accessMode: "read only", isolationLevel: "repeatable read" }
  );
};

export const validateGitHubRefRepairSource = (
  repair: ClaimedActiveGitHubRefRepair,
  source: GitHubRefMembershipSource
) => {
  if (
    source.extendsHeadSha !== undefined &&
    (source.extendsHeadSha !== repair.previousHeadSha ||
      source.commitShas.length === 0 ||
      source.commitShas.includes(source.extendsHeadSha))
  ) {
    throw new TypeError("GitHub returned an invalid ref extension.");
  }
  const reachableShas = new Set(source.commitShas);
  if (
    reachableShas.size !== source.commitShas.length ||
    source.commitShas.some((sha) => !SHA.test(sha)) ||
    (source.commitShas.length > 0 &&
      source.commitShas.at(-1) !== repair.desiredHeadSha)
  ) {
    throw new TypeError("GitHub returned invalid current ref reachability.");
  }

  const trackedShas = new Set<string>();
  for (const commit of source.commits) {
    if (
      !Object.hasOwn(TRACKED_GITHUB_USER_IDS, commit.author) ||
      commit.repositoryId !== repair.repositoryId ||
      commit.repository !== repair.repository ||
      !reachableShas.has(commit.sha) ||
      trackedShas.has(commit.sha) ||
      !SHA.test(commit.sha) ||
      Number.isNaN(new Date(commit.committedAt).getTime())
    ) {
      throw new TypeError("GitHub returned invalid tracked ref membership.");
    }
    trackedShas.add(commit.sha);
  }
};

type Transaction = Parameters<
  Parameters<ReturnType<typeof getDatabase>["transaction"]>[0]
>[0];

// The generation FK advances the verified prefix atomically. A non-linear
// or incomplete history must always replace membership from scratch.
const prepareMemberships = async (
  transaction: Transaction,
  repair: ClaimedActiveGitHubRefRepair,
  source: GitHubRefMembershipSource,
  previous:
    | Pick<
        typeof githubRefGenerations.$inferSelect,
        "headSha" | "branchLineageId" | "coverageSinceAt"
      >
    | undefined
) => {
  const members = and(
    eq(githubRefMemberships.repositoryId, repair.repositoryId),
    eq(githubRefMemberships.refName, repair.refName)
  );
  if (source.extendsHeadSha === undefined) {
    if (previous !== undefined) {
      await transaction.delete(githubRefMemberships).where(members);
    }
    return { count: 0, offset: 0 };
  }
  if (
    previous?.headSha !== source.extendsHeadSha ||
    previous.branchLineageId !== repair.branchLineageId ||
    previous.coverageSinceAt.getTime() !== repair.coverageSinceAt.getTime()
  ) {
    throw new Error("The verified GitHub ref base changed during repair.");
  }
  const [retained] = await transaction
    .select({
      count: sql<number>`count(*)::int`,
      offset: sql<number>`coalesce(max(${githubRefMemberships.position}) + 1, 0)`,
    })
    .from(githubRefMemberships)
    .where(members);
  return retained;
};

/**
 * Atomically replaces the last complete generation after persisting any newly
 * discovered tracked commit references. A changed desired tip makes the result
 * stale and leaves the previous generation visible.
 */
export const completeGitHubRefRepair = async (
  repair: ClaimedActiveGitHubRefRepair,
  source: GitHubRefMembershipSource,
  now = new Date()
): Promise<GitHubRefRepairCompletion> => {
  validateGitHubRefRepairSource(repair, source);
  return await getDatabase().transaction(async (transaction) => {
    // Serialize repairs within a repository so concurrent final repairs cannot
    // both observe another unfinished head and omit the publication request.
    await transaction
      .select({ id: githubRepositories.id })
      .from(githubRepositories)
      .where(eq(githubRepositories.id, repair.repositoryId))
      .for("update");
    const [desired] = await transaction
      .select({
        active: githubRepositoryRefs.active,
        branchLineageId: githubRepositoryRefs.branchLineageId,
        headSha: githubRepositoryRefs.headSha,
      })
      .from(githubRepositoryRefs)
      .where(repairIdentity(repair))
      .for("update");
    if (
      desired === undefined ||
      !desired.active ||
      desired.branchLineageId !== repair.branchLineageId ||
      desired.headSha !== repair.desiredHeadSha
    ) {
      await transaction
        .update(githubRepositoryRefs)
        .set({ repairLeaseToken: null, repairLeaseUntil: null })
        .where(repairIdentity(repair));
      return {
        generation: null,
        insertedCommits: 0,
        memberCount: 0,
        stale: true,
      };
    }

    const inserted =
      source.commits.length === 0
        ? []
        : await transaction
            .insert(githubCommits)
            .values(
              source.commits.map((commit) => ({
                author: commit.author,
                authorUserId: TRACKED_GITHUB_USER_IDS[commit.author],
                committedAt: new Date(commit.committedAt),
                firstObservedAt: repair.observedAt,
                message: commit.message,
                repositoryId: commit.repositoryId,
                sha: commit.sha,
              }))
            )
            .onConflictDoNothing({
              target: [githubCommits.repositoryId, githubCommits.sha],
            })
            .returning({ sha: githubCommits.sha });

    const [previous] = await transaction
      .select({
        generation: githubRefGenerations.generation,
        headSha: githubRefGenerations.headSha,
        branchLineageId: githubRefGenerations.branchLineageId,
        coverageSinceAt: githubRefGenerations.coverageSinceAt,
      })
      .from(githubRefGenerations)
      .where(
        and(
          eq(githubRefGenerations.repositoryId, repair.repositoryId),
          eq(githubRefGenerations.refName, repair.refName)
        )
      )
      .for("update");
    const retained = await prepareMemberships(
      transaction,
      repair,
      source,
      previous
    );
    const generation = (previous?.generation ?? 0) + 1;
    const values = {
      branchLineageId: repair.branchLineageId,
      completedAt: now,
      coverageSinceAt: repair.coverageSinceAt,
      generation,
      headSha: repair.desiredHeadSha,
    };
    await transaction
      .insert(githubRefGenerations)
      .values({
        ...values,
        refName: repair.refName,
        repositoryId: repair.repositoryId,
      })
      .onConflictDoUpdate({
        target: [
          githubRefGenerations.repositoryId,
          githubRefGenerations.refName,
        ],
        set: values,
      });

    if (source.commits.length > 0) {
      const commitsBySha = new Map(
        source.commits.map((commit) => [commit.sha, commit])
      );
      const memberships = source.commitShas.flatMap((sha, position) => {
        const commit = commitsBySha.get(sha);
        return commit === undefined
          ? []
          : [
              {
                commitRepositoryId: commit.repositoryId,
                commitSha: sha,
                generation,
                position: retained.offset + position,
                refName: repair.refName,
                repositoryId: repair.repositoryId,
              },
            ];
      });
      await transaction.insert(githubRefMemberships).values(memberships);
    }
    await transaction
      .update(githubRepositoryRefs)
      .set(resetRefRepair)
      .where(repairIdentity(repair));
    if (source.extendsHeadSha === undefined) {
      // The completed source contains all reachable IDs, including untracked
      // authors. Membership rows alone are only a subset and cannot stand in.
      await transaction
        .update(githubPushObservations)
        .set({
          state: "complete",
          ...completedPushHistory(source.commitShas),
          completedAt: now,
          errorCode: null,
          leaseUntil: null,
        })
        .where(
          and(
            unexpandedRefPush,
            eq(githubPushObservations.repositoryId, repair.repositoryId),
            eq(
              githubPushObservations.repositoryNameSnapshot,
              repair.repository
            ),
            eq(githubPushObservations.refName, repair.refName),
            eq(githubPushObservations.afterSha, repair.desiredHeadSha),
            eq(githubPushObservations.account, repair.account),
            inArray(githubPushObservations.state, ["pending", "deferred"]),
            sql`exists (
          select 1 from ${githubAccountCheckpoints}
          where ${githubAccountCheckpoints.account} = ${repair.account}
            and ${githubAccountCheckpoints.refBackfillSinceAt} = ${repair.coverageSinceAt.toISOString()}::timestamptz
        )`
          )
        );
    }
    await requestGitHubProjectionAfterRefRepair(
      transaction,
      repair.repositoryId
    );
    return {
      generation,
      insertedCommits: inserted.length,
      memberCount: retained.count + source.commits.length,
      stale: false,
    };
  });
};

/** Removes a deleted head's complete generation and its cascading members. */
export const completeGitHubRefDeletion = async (
  repair: ClaimedDeletedGitHubRefRepair
): Promise<{ stale: boolean }> =>
  await getDatabase().transaction(async (transaction) => {
    await transaction
      .select({ id: githubRepositories.id })
      .from(githubRepositories)
      .where(eq(githubRepositories.id, repair.repositoryId))
      .for("update");
    const [desired] = await transaction
      .select({ active: githubRepositoryRefs.active })
      .from(githubRepositoryRefs)
      .where(repairIdentity(repair))
      .for("update");
    if (desired === undefined || desired.active) {
      await transaction
        .update(githubRepositoryRefs)
        .set({ repairLeaseToken: null, repairLeaseUntil: null })
        .where(repairIdentity(repair));
      return { stale: true };
    }
    await transaction
      .delete(githubRefGenerations)
      .where(
        and(
          eq(githubRefGenerations.repositoryId, repair.repositoryId),
          eq(githubRefGenerations.refName, repair.refName)
        )
      );
    await transaction
      .update(githubRepositoryRefs)
      .set(resetRefRepair)
      .where(repairIdentity(repair));
    await requestGitHubProjectionAfterRefRepair(
      transaction,
      repair.repositoryId
    );
    return { stale: false };
  });

// Only the current lease may advance a cursor. Changing the desired head or
// branch lineage revokes that lease in the same write as the new observation.
export const checkpointGitHubRefRepair = async (
  repair: ClaimedActiveGitHubRefRepair,
  progress: GitHubRefRepairProgress
) => {
  const [updated] = await getDatabase()
    .update(githubRepositoryRefs)
    .set({ ...resetRefRepair, repairProgress: progress })
    .where(repairIdentity(repair))
    .returning({ repositoryId: githubRepositoryRefs.repositoryId });
  return { stale: updated === undefined };
};

/** Defers a retry while preserving the lease token as the not-before guard. */
export const deferGitHubRefRepair = async (
  repair: ClaimedGitHubRefRepair,
  errorCode: string,
  requestedRetryAt: Date | null,
  now = new Date()
) => {
  const normalizedError = errorCode.trim().slice(0, 80);
  if (
    normalizedError.length === 0 ||
    (requestedRetryAt !== null && Number.isNaN(requestedRetryAt.getTime()))
  ) {
    throw new TypeError("GitHub ref repair retry state is invalid.");
  }
  const retryAt = githubActivityRetryAt(
    repair.attemptCount,
    now,
    requestedRetryAt
  );
  await getDatabase()
    .update(githubRepositoryRefs)
    .set({
      repairError: normalizedError,
      repairLeaseUntil: retryAt,
    })
    .where(repairIdentity(repair));
  return retryAt;
};

/** Releases an unstarted claim without recording a failure. */
export const releaseGitHubRefRepair = async (
  repair: ClaimedGitHubRefRepair
) => {
  await getDatabase()
    .update(githubRepositoryRefs)
    .set({
      repairAttempts: Math.max(0, repair.attemptCount - 1),
      repairLeaseToken: null,
      repairLeaseUntil: null,
    })
    .where(repairIdentity(repair));
};
