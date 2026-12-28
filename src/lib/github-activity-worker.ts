import { getDatabase } from "@/db/client";
import { tokensForGitHubAccount } from "@/lib/github-accounts";
import {
  ActivityProcessingError,
  githubActivityErrorCode,
  fetchGitHubActivityCommitSource,
  fetchGitHubAssociatedPullRequests,
  fetchGitHubCurrentRefMembership,
  fetchGitHubPullRequestMembership,
  fetchGitHubPullRequestDiff,
  fetchGitHubPullRequestSnapshot,
  fetchGitHubPushHistorySlice,
  isResumablePush,
  GitHubGraphQlResponseError,
} from "@/lib/github-activity-processor";
import {
  boundedWorkerLimit,
  GITHUB_PR_RECONCILIATION_MAX_AGE_DAYS,
  workerDeadlineReached,
} from "@/lib/github-activity-worker-core";
import {
  claimDueGitHubPullRequests,
  claimGitHubCommitsForEnrichment,
  claimGitHubCommitsForPullRequestDiscovery,
  claimGitHubPullRequestSignals,
  claimGitHubPushObservations,
  checkpointGitHubPushHistory,
  completeGitHubCommitEnrichment,
  completeGitHubPullRequestDiscovery,
  completeGitHubPullRequestReconciliation,
  completeGitHubPullRequestSignal,
  completeGitHubPushObservation,
  deferGitHubCommitEnrichment,
  deferGitHubPullRequestDiscovery,
  deferGitHubPullRequestReconciliation,
  deferGitHubPullRequestSignal,
  deferGitHubPushObservation,
  markGitHubCommitUnavailable,
  markGitHubPullRequestDiscoveryUnavailable,
  markGitHubPullRequestSignalUnavailable,
  markGitHubPushObservationUnavailable,
  persistGitHubPullRequestMembership,
  persistGitHubPullRequestDiff,
  persistGitHubPullRequestSnapshot,
  releaseGitHubCommitEnrichment,
  releaseGitHubPullRequestDiscovery,
  releaseGitHubPullRequestReconciliation,
  releaseGitHubPullRequestSignal,
  releaseGitHubPushObservation,
  stopGitHubPullRequestReconciliation,
} from "@/lib/github-activity-worker-store";
import type {
  DueGitHubPullRequest,
  GitHubActivityWorkerScope,
} from "@/lib/github-activity-worker-store";
import { GitHubResponseError } from "@/lib/github-api";
import {
  repositoryIdFrom,
  TRACKED_GITHUB_ACCOUNTS,
} from "@/lib/github-commits-core";
import type { TrackedGitHubAccount } from "@/lib/github-commits-core";
import { persistGitHubCommitReferences } from "@/lib/github-commits-store";
import {
  claimGitHubPatch,
  deferGitHubPatch,
  restoreGitHubPatch,
} from "@/lib/github-patch-recovery";
import {
  checkpointGitHubRefRepair,
  claimGitHubRefRepairs,
  completeGitHubRefDeletion,
  completeGitHubRefRepair,
  deferGitHubRefRepair,
  githubCurrentRefMembershipReferenceFrom,
  releaseGitHubRefRepair,
} from "@/lib/github-ref-membership-store";
import { ensureGitHubWorkUnitProjectionRequest } from "@/lib/github-work-unit-projection-state";
import { refreshGitHubWorkUnitProjection } from "@/lib/github-work-unit-store";
import type { GitHubWorkUnitProjectionRefreshResult } from "@/lib/github-work-unit-store";
import { reconcileGitHubWorkUnitSummaryStatus } from "@/lib/github-work-unit-summary-store";
import { workerQueues } from "@/lib/github-worker-dispatch";
import type { WorkerQueues } from "@/lib/github-worker-dispatch";

// Bound large histories so enrichment and PR work still get processing time.
const REF_HISTORY_RESERVE_MS = 5000;
const DEFAULT_WORKER_MAXIMUM_DURATION_MS = 90_000;
const MAXIMUM_PUBLICATION_RESERVE_MS = 30_000;
const MINIMUM_FACTUAL_PROCESSING_MS = 8000;
const TERMINAL_GITHUB_STATUSES = new Set([410, 422]);
const TERMINAL_ACTIVITY_PROCESSING_CODES = new Set([
  "membership_incomplete",
  "source_incomplete",
  "source_invalid",
  "source_unavailable",
]);
// Three independent worker claims tolerate short propagation/permission races
// without letting deterministic provider failures restart a backfill forever.
export const GITHUB_ACTIVITY_TERMINAL_ATTEMPTS = 3;

interface StageResult {
  claimed: number;
  completed: number;
  deferred: number;
  failed: number;
  unavailable: number;
}

const emptyStageResult = (): StageResult => ({
  claimed: 0,
  completed: 0,
  deferred: 0,
  failed: 0,
  unavailable: 0,
});

export interface GitHubActivityWorkerResult {
  commits: StageResult;
  deadlineReached: boolean;
  observations: HistoryStageResult;
  projection: GitHubWorkUnitProjectionRefreshResult | null;
  pullRequests: StageResult;
  pullRequestDiscovery: StageResult;
  pullRequestSignals: StageResult;
  refs: HistoryStageResult;
}

export interface GitHubActivityWorkerOptions {
  accounts?: readonly TrackedGitHubAccount[];
  commitLimit?: number;
  includeProjection?: boolean;
  includeRefs?: boolean;
  maximumDurationMs?: number;
  observationLimit?: number;
  pullRequestDiscoveryLimit?: number;
  pullRequestLimit?: number;
  pullRequestSignalLimit?: number;
  refLimit?: number;
  scope?: GitHubActivityWorkerScope;
}

const retryAtFrom = (error: unknown) =>
  error instanceof GitHubResponseError ||
  error instanceof GitHubGraphQlResponseError
    ? error.retryAt
    : null;

interface HistoryStageResult extends StageResult {
  checkpointed: number;
}

const processRefRepairs = async (
  context: WorkerContext,
  limit: number,
  result: HistoryStageResult
) => {
  if (context.deadlineReached()) {
    return;
  }
  const claimed = await claimGitHubRefRepairs({ limit, now: new Date() });
  result.claimed = claimed.length;
  for (const repair of claimed) {
    if (
      context.deadlineReached() ||
      (repair.active && !context.hasCredentials)
    ) {
      await releaseGitHubRefRepair(repair);
      result.deferred += 1;
      continue;
    }
    try {
      if (!repair.active) {
        const completion = await completeGitHubRefDeletion(repair);
        if (completion.stale) {
          result.deferred += 1;
        } else {
          result.completed += 1;
        }
        continue;
      }
      const source = await fetchGitHubCurrentRefMembership(
        githubCurrentRefMembershipReferenceFrom(repair),
        {
          deadlineAt: context.deadlineAt,
          yieldAt: context.historyYieldAt,
        }
      );
      if ("progress" in source) {
        const checkpoint = await checkpointGitHubRefRepair(
          repair,
          source.progress
        );
        if (checkpoint.stale) {
          result.deferred += 1;
        } else {
          result.checkpointed += 1;
        }
        continue;
      }
      const completion = await completeGitHubRefRepair(repair, source);
      if (completion.stale) {
        result.deferred += 1;
      } else {
        result.completed += 1;
      }
    } catch (error) {
      await deferGitHubRefRepair(
        repair,
        githubActivityErrorCode(error),
        retryAtFrom(error)
      );
      result.deferred += 1;
      result.failed += 1;
    }
  }
};

export const githubActivityFailureIsTerminal = (
  error: unknown,
  attemptCount: number
) => {
  if (
    error instanceof ActivityProcessingError &&
    error.code === "provenance_changed"
  ) {
    return true;
  }
  if (attemptCount < GITHUB_ACTIVITY_TERMINAL_ATTEMPTS) {
    return false;
  }
  if (error instanceof GitHubGraphQlResponseError) {
    return !error.retryable;
  }
  if (error instanceof GitHubResponseError) {
    return !error.retryable && TERMINAL_GITHUB_STATUSES.has(error.status);
  }
  return (
    error instanceof ActivityProcessingError &&
    TERMINAL_ACTIVITY_PROCESSING_CODES.has(error.code)
  );
};

const observedSinceLastReconciliation = (due: DueGitHubPullRequest) =>
  due.lastReconciledAt === null ||
  (due.versionObservedAt !== null &&
    due.versionObservedAt > due.lastReconciledAt);

interface WorkerContext {
  hasCredentials: boolean;
  activeAccounts: readonly TrackedGitHubAccount[];
  deadlineAt: number;
  historyYieldAt: number;
  deadlineReached: () => boolean;
  scope?: GitHubActivityWorkerScope;
}

const processObservations = async (
  context: WorkerContext,
  limit: number,
  result: HistoryStageResult,
  includeRefs: boolean
) => {
  if (context.deadlineReached()) {
    return;
  }
  const claimed = await claimGitHubPushObservations(
    limit,
    context.activeAccounts,
    new Date(),
    context.scope,
    includeRefs
  );
  result.claimed = claimed.length;
  for (const observation of claimed) {
    if (
      context.deadlineReached() ||
      (isResumablePush(observation) && Date.now() >= context.historyYieldAt)
    ) {
      await releaseGitHubPushObservation(observation);
      result.deferred += 1;
      continue;
    }
    try {
      const source = await fetchGitHubPushHistorySlice(observation, {
        deadlineAt: context.deadlineAt,
        yieldAt: context.historyYieldAt,
      });
      if ("progress" in source) {
        if (await checkpointGitHubPushHistory(observation, source.progress)) {
          result.checkpointed += 1;
        } else {
          result.deferred += 1;
        }
      } else {
        const completion = await completeGitHubPushObservation(
          observation,
          source
        );
        if (completion.stale) {
          result.deferred += 1;
        } else {
          result.completed += 1;
        }
      }
    } catch (error) {
      result.failed += 1;
      const code = githubActivityErrorCode(error);
      if (githubActivityFailureIsTerminal(error, observation.attemptCount)) {
        await markGitHubPushObservationUnavailable(observation, code);
        result.unavailable += 1;
      } else {
        await deferGitHubPushObservation(observation, code, retryAtFrom(error));
        result.deferred += 1;
      }
    }
  }
};

const processCommits = async (
  context: WorkerContext,
  limit: number,
  result: StageResult
) => {
  if (context.deadlineReached()) {
    return;
  }
  const claimed = await claimGitHubCommitsForEnrichment(
    limit,
    context.activeAccounts,
    new Date(),
    context.scope
  );
  result.claimed = claimed.length;
  for (const commit of claimed) {
    if (context.deadlineReached()) {
      await releaseGitHubCommitEnrichment(commit);
      result.deferred += 1;
      continue;
    }
    try {
      const source = await fetchGitHubActivityCommitSource(commit, {
        deadlineAt: context.deadlineAt,
      });
      const hydrated = await completeGitHubCommitEnrichment(commit, source);
      if (hydrated) {
        result.completed += 1;
      } else {
        result.failed += 1;
      }
    } catch (error) {
      const code = githubActivityErrorCode(error);
      if (githubActivityFailureIsTerminal(error, commit.attemptCount)) {
        await markGitHubCommitUnavailable(commit, code);
        result.unavailable += 1;
      } else {
        await deferGitHubCommitEnrichment(commit, code, retryAtFrom(error));
        result.deferred += 1;
      }
    }
  }
  result.failed += result.deferred + result.unavailable;
};

const processPullRequestDiscovery = async (
  context: WorkerContext,
  limit: number,
  result: StageResult
) => {
  if (context.deadlineReached()) {
    return;
  }
  const claimed = await claimGitHubCommitsForPullRequestDiscovery(
    limit,
    context.activeAccounts,
    new Date(),
    context.scope
  );
  result.claimed = claimed.length;
  for (const commit of claimed) {
    if (context.deadlineReached()) {
      await releaseGitHubPullRequestDiscovery(commit);
      result.deferred += 1;
      continue;
    }
    try {
      const pullRequests = await fetchGitHubAssociatedPullRequests(commit, {
        deadlineAt: context.deadlineAt,
      });
      if (await completeGitHubPullRequestDiscovery(commit, pullRequests)) {
        result.completed += 1;
      } else {
        result.failed += 1;
      }
    } catch (error) {
      const code = githubActivityErrorCode(error);
      if (githubActivityFailureIsTerminal(error, commit.attemptCount)) {
        await markGitHubPullRequestDiscoveryUnavailable(commit, code);
        result.unavailable += 1;
      } else {
        await deferGitHubPullRequestDiscovery(commit, code, retryAtFrom(error));
        result.deferred += 1;
      }
    }
  }
  result.failed += result.deferred + result.unavailable;
};

const processPullRequestSignals = async (
  context: WorkerContext,
  limit: number,
  result: StageResult
) => {
  if (context.deadlineReached()) {
    return;
  }
  const claimed = await claimGitHubPullRequestSignals(
    limit,
    context.activeAccounts,
    new Date(),
    context.scope
  );
  result.claimed = claimed.length;
  for (const signal of claimed) {
    if (context.deadlineReached()) {
      await releaseGitHubPullRequestSignal(signal);
      result.deferred += 1;
      continue;
    }
    try {
      const snapshot = await fetchGitHubPullRequestSnapshot(signal, {
        deadlineAt: context.deadlineAt,
      });
      await persistGitHubPullRequestSnapshot(
        signal.account,
        snapshot.pullRequest,
        { refreshMembership: true }
      );
      await completeGitHubPullRequestSignal(signal);
      result.completed += 1;
    } catch (error) {
      const code = githubActivityErrorCode(error);
      if (githubActivityFailureIsTerminal(error, signal.attemptCount)) {
        await markGitHubPullRequestSignalUnavailable(signal, code);
        result.unavailable += 1;
      } else {
        await deferGitHubPullRequestSignal(signal, code, retryAtFrom(error));
        result.deferred += 1;
      }
    }
  }
  result.failed = result.deferred + result.unavailable;
};

const reconcilePullRequest = async (
  context: WorkerContext,
  due: DueGitHubPullRequest
) => {
  const reference = {
    account: due.account,
    number: due.number,
    repository: due.repository,
    repositoryId: due.repositoryId,
  };
  const snapshot = await fetchGitHubPullRequestSnapshot(reference, {
    deadlineAt: context.deadlineAt,
  });
  const stored = await persistGitHubPullRequestSnapshot(
    due.account,
    snapshot.pullRequest,
    {
      reconciliationLeaseUntil: due.leaseUntil,
      refreshMembership: observedSinceLastReconciliation(due),
    }
  );
  if (stored === null) {
    throw new ActivityProcessingError(
      "snapshot_stale",
      "A newer GitHub pull request observation is already stored."
    );
  }
  if (stored.retryLifecycleReset) {
    due.attemptCount = 1;
    due.priorAttemptCount = 0;
    due.priorErrorCode = null;
  }
  if (stored.membershipRefreshRequired) {
    const membership = await fetchGitHubPullRequestMembership(
      reference,
      snapshot.expectedCommitCount,
      {
        commitRepository:
          snapshot.pullRequest.headRepository ??
          snapshot.pullRequest.baseRepository,
        deadlineAt: context.deadlineAt,
        expectedBaseSha: snapshot.pullRequest.baseSha,
        expectedHeadSha: snapshot.pullRequest.headSha,
      }
    );
    await persistGitHubCommitReferences({ commits: membership.commits });
    const complete = await persistGitHubPullRequestMembership(
      stored,
      snapshot.pullRequest.headSha,
      membership.commitShas,
      membership.membershipComplete
    );
    if (!complete) {
      throw new ActivityProcessingError(
        "membership_incomplete",
        "GitHub did not return complete pull request membership."
      );
    }
  }
  if (stored.diffRefreshRequired && stored.expectedChangedFiles !== null) {
    const diff = await fetchGitHubPullRequestDiff(
      {
        ...reference,
        baseSha: snapshot.pullRequest.baseSha,
        headSha: snapshot.pullRequest.headSha,
        expectedChangedFiles: stored.expectedChangedFiles,
      },
      { deadlineAt: context.deadlineAt }
    );
    if (
      !(await persistGitHubPullRequestDiff(
        stored,
        snapshot.pullRequest.baseSha,
        snapshot.pullRequest.headSha,
        diff.files
      ))
    ) {
      throw new ActivityProcessingError(
        "claim_stale",
        "The GitHub pull request changed while its diff was fetched."
      );
    }
  }
  if (
    !(await completeGitHubPullRequestReconciliation(due, snapshot.pullRequest))
  ) {
    throw new ActivityProcessingError(
      "claim_stale",
      "The GitHub pull request reconciliation claim is no longer current."
    );
  }
};

const processPullRequests = async (
  context: WorkerContext,
  limit: number,
  result: StageResult
) => {
  const duePullRequests: DueGitHubPullRequest[] = [];
  let claimedInRound = true;
  while (
    duePullRequests.length < limit &&
    claimedInRound &&
    !context.deadlineReached()
  ) {
    claimedInRound = false;
    for (const account of context.activeAccounts) {
      if (duePullRequests.length >= limit || context.deadlineReached()) {
        break;
      }
      const [due] = await claimDueGitHubPullRequests(
        account,
        GITHUB_PR_RECONCILIATION_MAX_AGE_DAYS,
        1,
        new Date(),
        context.scope
      );
      if (due !== undefined) {
        duePullRequests.push(due);
        claimedInRound = true;
      }
    }
  }
  result.claimed = duePullRequests.length;
  for (const due of duePullRequests) {
    if (context.deadlineReached()) {
      await releaseGitHubPullRequestReconciliation(due);
      result.deferred += 1;
      continue;
    }
    try {
      await reconcilePullRequest(context, due);
      result.completed += 1;
    } catch (error) {
      const code = githubActivityErrorCode(error);
      if (githubActivityFailureIsTerminal(error, due.attemptCount)) {
        await stopGitHubPullRequestReconciliation(due, code);
        result.unavailable += 1;
      } else {
        await deferGitHubPullRequestReconciliation(
          due,
          code,
          retryAtFrom(error)
        );
        result.deferred += 1;
      }
    }
  }
  result.failed = result.deferred + result.unavailable;
};

const checkedWorkerAccounts = (
  accounts: readonly TrackedGitHubAccount[] | undefined
) => {
  const requested = accounts ?? TRACKED_GITHUB_ACCOUNTS;
  if (
    requested.length === 0 ||
    new Set(requested).size !== requested.length ||
    requested.some((account) => !TRACKED_GITHUB_ACCOUNTS.includes(account))
  ) {
    throw new RangeError(
      "The GitHub activity worker account scope is invalid."
    );
  }
  return requested;
};

const checkedWorkerScope = (
  scope: GitHubActivityWorkerScope | undefined
): GitHubActivityWorkerScope | undefined => {
  if (scope === undefined) {
    return undefined;
  }
  if (
    Number.isNaN(scope.sinceAt.getTime()) ||
    Number.isNaN(scope.untilAt.getTime()) ||
    scope.sinceAt > scope.untilAt ||
    (scope.repositoryId !== null &&
      repositoryIdFrom(scope.repositoryId) === null)
  ) {
    throw new RangeError("The GitHub activity worker scope is invalid.");
  }
  return {
    repositoryId: scope.repositoryId,
    sinceAt: new Date(scope.sinceAt),
    untilAt: new Date(scope.untilAt),
  };
};

const recoverPatch = async (context: WorkerContext) => {
  const claim = await claimGitHubPatch(
    context.activeAccounts,
    GITHUB_ACTIVITY_TERMINAL_ATTEMPTS
  );
  if (claim === null) {
    return;
  }
  const { target } = claim;
  const options = { deadlineAt: context.deadlineAt };
  let files;
  try {
    files =
      target.kind === "commit"
        ? (await fetchGitHubActivityCommitSource(target, options)).commit.files
        : (await fetchGitHubPullRequestDiff(target, options)).files;
  } catch (error) {
    await deferGitHubPatch(claim, retryAtFrom(error));
    return;
  }
  await restoreGitHubPatch(claim, files);
};

const processDueQueues = async (
  options: GitHubActivityWorkerOptions,
  context: WorkerContext,
  due: WorkerQueues
) => {
  const commitLimit = boundedWorkerLimit(options.commitLimit);
  const observationLimit = boundedWorkerLimit(options.observationLimit);
  const pullRequestDiscoveryLimit = boundedWorkerLimit(
    options.pullRequestDiscoveryLimit
  );
  const pullRequestLimit = boundedWorkerLimit(options.pullRequestLimit);
  const pullRequestSignalLimit = boundedWorkerLimit(
    options.pullRequestSignalLimit
  );
  const refLimit = boundedWorkerLimit(options.refLimit, 1);
  const observations = { ...emptyStageResult(), checkpointed: 0 };
  const commits = emptyStageResult();
  const pullRequests = emptyStageResult();
  const pullRequestDiscovery = emptyStageResult();
  const pullRequestSignals = emptyStageResult();
  const refs = { ...emptyStageResult(), checkpointed: 0 };
  if (context.hasCredentials && due.observations) {
    await processObservations(
      context,
      observationLimit,
      observations,
      options.includeRefs !== false && due.refs
    );
  }
  if (context.hasCredentials && due.signals) {
    await processPullRequestSignals(
      context,
      pullRequestSignalLimit,
      pullRequestSignals
    );
  }
  if (options.includeRefs !== false && due.refs) {
    await processRefRepairs(context, refLimit, refs);
  }
  // Earlier stages can create work after the initial read. Follow those
  // dependencies immediately so a fresh push still publishes in one run.
  if (context.hasCredentials) {
    if (due.commits || observations.completed > 0 || refs.completed > 0) {
      await processCommits(context, commitLimit, commits);
    }
    if (due.discovery || commits.completed > 0) {
      await processPullRequestDiscovery(
        context,
        pullRequestDiscoveryLimit,
        pullRequestDiscovery
      );
    }
    if (
      due.prs ||
      pullRequestSignals.completed > 0 ||
      pullRequestDiscovery.completed > 0
    ) {
      await processPullRequests(context, pullRequestLimit, pullRequests);
    }
  }
  return {
    commits,
    observations,
    pullRequests,
    pullRequestDiscovery,
    pullRequestSignals,
    refs,
  };
};

export const runGitHubActivityWorker = async (
  options: GitHubActivityWorkerOptions = {}
): Promise<GitHubActivityWorkerResult> => {
  const maximumDurationMs =
    options.maximumDurationMs ?? DEFAULT_WORKER_MAXIMUM_DURATION_MS;
  const requestedAccounts = checkedWorkerAccounts(options.accounts);
  const scope = checkedWorkerScope(options.scope);
  if (
    !Number.isSafeInteger(maximumDurationMs) ||
    maximumDurationMs < 1 ||
    maximumDurationMs > 240_000
  ) {
    throw new RangeError("The GitHub activity worker duration is invalid.");
  }

  const startedAt = Date.now();
  const publicationReserveMs =
    options.includeProjection === false
      ? 0
      : Math.min(
          MAXIMUM_PUBLICATION_RESERVE_MS,
          Math.max(0, maximumDurationMs - MINIMUM_FACTUAL_PROCESSING_MS)
        );
  const processingDurationMs = maximumDurationMs - publicationReserveMs;
  const deadlineReached = () =>
    workerDeadlineReached(startedAt, processingDurationMs);
  const {
    rows: [due],
  } = await getDatabase().execute<WorkerQueues & Record<string, unknown>>(
    workerQueues()
  );
  const activeAccounts = requestedAccounts.filter((account) =>
    due.accounts.includes(account)
  );
  const context: WorkerContext = {
    hasCredentials: tokensForGitHubAccount().length > 0,
    activeAccounts,
    deadlineAt: startedAt + processingDurationMs,
    historyYieldAt:
      startedAt +
      processingDurationMs -
      Math.min(REF_HISTORY_RESERVE_MS, Math.floor(processingDurationMs / 4)),
    deadlineReached,
    scope,
  };
  const overallDeadlineReached = () =>
    workerDeadlineReached(startedAt, maximumDurationMs);
  const stages = await processDueQueues(options, context, due);
  if (
    due.patches &&
    context.hasCredentials &&
    !scope &&
    options.includeProjection !== false &&
    !deadlineReached()
  ) {
    await recoverPatch(context);
  }
  const projection =
    options.includeProjection !== false &&
    (await ensureGitHubWorkUnitProjectionRequest()) !== null
      ? await refreshGitHubWorkUnitProjection(new Date())
      : null;
  if (
    projection !== null ||
    due.recovery ||
    options.includeProjection === false
  ) {
    await reconcileGitHubWorkUnitSummaryStatus(new Date());
  }

  return { ...stages, deadlineReached: overallDeadlineReached(), projection };
};
