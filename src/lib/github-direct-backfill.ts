import {
  githubActivityErrorCode,
  fetchGitHubCurrentRefMembership,
  GitHubGraphQlResponseError,
} from "@/lib/github-activity-processor";
import {
  GitHubRequestDeadlineError,
  GitHubResponseError,
} from "@/lib/github-api";
import {
  checkpointGitHubRefRepair,
  claimGitHubRefRepairs,
  completeGitHubRefDeletion,
  completeGitHubRefRepair,
  deferGitHubRefRepair,
  githubCurrentRefMembershipReferenceFrom,
  readGitHubRefRepairBacklog,
  releaseGitHubRefRepair,
} from "@/lib/github-ref-membership-store";
import type { ClaimedGitHubRefRepair } from "@/lib/github-ref-membership-store";

const DEADLINE_MARGIN_MS = 30_000;
const DEFAULT_CLAIM_LIMIT = 8;

export type GitHubCurrentHeadBackfillStopReason =
  | "complete"
  | "deadline"
  | "deferred"
  | "provider_retry";

export interface GitHubCurrentHeadBackfillResult {
  claimedRefs: number;
  complete: boolean;
  completedGenerations: number;
  deferredRefs: number;
  deletedGenerations: number;
  insertedCommits: number;
  memberCommits: number;
  remainingRefs: number;
  retryAt: Date | null;
  staleRefs: number;
  stopReason: GitHubCurrentHeadBackfillStopReason;
}

interface GitHubCurrentHeadBackfillDependencies {
  checkpoint: typeof checkpointGitHubRefRepair;
  claim: typeof claimGitHubRefRepairs;
  completeActive: typeof completeGitHubRefRepair;
  completeDeleted: typeof completeGitHubRefDeletion;
  defer: typeof deferGitHubRefRepair;
  fetch: typeof fetchGitHubCurrentRefMembership;
  readBacklog: typeof readGitHubRefRepairBacklog;
  release: typeof releaseGitHubRefRepair;
}

const productionDependencies: GitHubCurrentHeadBackfillDependencies = {
  checkpoint: checkpointGitHubRefRepair,
  claim: claimGitHubRefRepairs,
  completeActive: completeGitHubRefRepair,
  completeDeleted: completeGitHubRefDeletion,
  defer: deferGitHubRefRepair,
  fetch: fetchGitHubCurrentRefMembership,
  readBacklog: readGitHubRefRepairBacklog,
  release: releaseGitHubRefRepair,
};

const emptyResult = (): GitHubCurrentHeadBackfillResult => ({
  claimedRefs: 0,
  complete: false,
  completedGenerations: 0,
  deferredRefs: 0,
  deletedGenerations: 0,
  insertedCommits: 0,
  memberCommits: 0,
  remainingRefs: 0,
  retryAt: null,
  staleRefs: 0,
  stopReason: "deferred",
});

const deadlineReached = (deadlineAt: number) =>
  Date.now() + DEADLINE_MARGIN_MS >= deadlineAt;

const providerRetryAtFrom = (error: unknown) => {
  if (error instanceof GitHubResponseError && error.retryable) {
    return { retryAt: error.retryAt };
  }
  if (error instanceof GitHubGraphQlResponseError && error.retryable) {
    return { retryAt: error.retryAt };
  }
  return null;
};

const backfillFailureReason = (
  error: unknown,
  providerRetry: ReturnType<typeof providerRetryAtFrom>
) => {
  if (error instanceof GitHubRequestDeadlineError) {
    return "deadline";
  }
  return providerRetry === null ? "deferred" : "provider_retry";
};

const releaseRepairs = async (
  repairs: readonly ClaimedGitHubRefRepair[],
  dependencies: GitHubCurrentHeadBackfillDependencies
) => {
  for (const repair of repairs) {
    await dependencies.release(repair);
  }
};

const stoppedResult = (
  result: GitHubCurrentHeadBackfillResult,
  input: {
    remainingRefs: number;
    retryAt?: Date | null;
    stopReason: Exclude<GitHubCurrentHeadBackfillStopReason, "complete">;
  }
): GitHubCurrentHeadBackfillResult => ({
  ...result,
  complete: false,
  remainingRefs: input.remainingRefs,
  retryAt: input.retryAt ?? null,
  stopReason: input.stopReason,
});

/**
 * Drains only stale projection-relevant desired heads. Each successful ref is
 * atomically checkpointed as a complete generation before another is claimed.
 */
export const backfillGitHubCurrentRefGenerations = async (
  input: {
    claimLimit?: number;
    deadlineAt: number;
    repositoryId: string | null;
  },
  dependencies: GitHubCurrentHeadBackfillDependencies = productionDependencies
): Promise<GitHubCurrentHeadBackfillResult> => {
  const claimLimit = input.claimLimit ?? DEFAULT_CLAIM_LIMIT;
  if (
    !Number.isSafeInteger(claimLimit) ||
    claimLimit < 1 ||
    claimLimit > 100 ||
    !Number.isFinite(input.deadlineAt)
  ) {
    throw new RangeError(
      "The GitHub current-head backfill bounds are invalid."
    );
  }
  const result = emptyResult();
  const stopBatch = async (
    unstarted: readonly ClaimedGitHubRefRepair[],
    stopReason: Exclude<GitHubCurrentHeadBackfillStopReason, "complete">,
    retryAt?: Date
  ) => {
    await releaseRepairs(unstarted, dependencies);
    const backlog = await dependencies.readBacklog({
      repositoryId: input.repositoryId,
    });
    return stoppedResult(result, {
      remainingRefs: backlog.remaining,
      retryAt: retryAt ?? backlog.retryAt,
      stopReason,
    });
  };

  while (!deadlineReached(input.deadlineAt)) {
    const claims = await dependencies.claim({
      limit: claimLimit,
      repositoryId: input.repositoryId,
    });
    result.claimedRefs += claims.length;
    if (claims.length === 0) {
      const backlog = await dependencies.readBacklog({
        repositoryId: input.repositoryId,
      });
      if (backlog.remaining === 0) {
        return {
          ...result,
          complete: true,
          remainingRefs: 0,
          retryAt: null,
          stopReason: "complete",
        };
      }
      return stoppedResult(result, {
        remainingRefs: backlog.remaining,
        retryAt: backlog.retryAt,
        stopReason: "deferred",
      });
    }

    for (const [index, repair] of claims.entries()) {
      if (deadlineReached(input.deadlineAt)) {
        return await stopBatch(claims.slice(index), "deadline");
      }
      try {
        if (!repair.active) {
          const completion = await dependencies.completeDeleted(repair);
          if (completion.stale) {
            result.staleRefs += 1;
            return await stopBatch(claims.slice(index + 1), "deferred");
          }
          result.deletedGenerations += 1;
          continue;
        }

        const source = await dependencies.fetch(
          githubCurrentRefMembershipReferenceFrom(repair),
          { deadlineAt: input.deadlineAt }
        );
        if ("progress" in source) {
          const checkpoint = await dependencies.checkpoint(
            repair,
            source.progress
          );
          if (checkpoint.stale) {
            result.staleRefs += 1;
          }
          return await stopBatch(claims.slice(index + 1), "deadline");
        }
        const completion = await dependencies.completeActive(repair, source);
        if (completion.stale) {
          result.staleRefs += 1;
          return await stopBatch(claims.slice(index + 1), "deferred");
        }
        result.completedGenerations += 1;
        result.insertedCommits += completion.insertedCommits;
        result.memberCommits += completion.memberCount;
      } catch (error) {
        const providerRetry = providerRetryAtFrom(error);
        const retryAt = await dependencies.defer(
          repair,
          githubActivityErrorCode(error),
          providerRetry?.retryAt ?? null
        );
        result.deferredRefs += 1;
        return await stopBatch(
          claims.slice(index + 1),
          backfillFailureReason(error, providerRetry),
          retryAt
        );
      }
    }
  }

  const backlog = await dependencies.readBacklog({
    repositoryId: input.repositoryId,
  });
  return stoppedResult(result, {
    remainingRefs: backlog.remaining,
    stopReason: "deadline",
  });
};
