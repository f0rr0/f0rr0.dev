import { isDeepStrictEqual } from "node:util";

import { and, asc, eq, exists, inArray, isNotNull, or, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";

import { getDatabase } from "@/db/client";
import {
  githubActivitySnapshots,
  githubCommitPullRequestAssociations,
  githubCommits,
  githubIssues,
  githubPublicFeedHead,
  githubPullRequestMemberships,
  githubPullRequests,
  githubRefGenerations,
  githubRefMemberships,
  githubRepositories,
  githubRepositoryRefs,
  githubWorkUnitMemberships,
  githubWorkUnitSummaryAttempts,
  githubWorkUnits,
} from "@/db/schema";
import {
  mutableGitHubDay,
  publishGitHubActivitySnapshots,
} from "@/lib/github-activity-snapshots";
import {
  githubIssueActivityDay,
  PUBLIC_GITHUB_ACTIVITY_DAY_PAGE_SIZE,
} from "@/lib/github-activity-store";
import type {
  GitHubFileChangeStat,
  GitHubLanguageFact,
  GitHubWorkUnitFileFact,
} from "@/lib/github-change-evidence";
import { TRACKED_GITHUB_USER_IDS } from "@/lib/github-commits-core";
import { readGitHubFileEvidence } from "@/lib/github-file-evidence-cache";
import type { GitHubFileEvidenceHeader } from "@/lib/github-file-evidence-cache";
import {
  chooseEffectivePullRequest,
  hasPendingGitHubPullRequest,
  githubLogicalChangeKey,
  githubWorkUnitSummaryDiffEvidenceFrom,
  indexGitHubWorkUnitOwnershipEvidence,
  isEligibleGitHubWorkChange,
  projectGitHubWorkUnits,
} from "@/lib/github-work-unit-core";
import type {
  GitHubLogicalChange,
  GitHubProjectedWorkUnit,
  GitHubPullRequestProjectionEvidence,
  GitHubRepositoryProjectionEvidence,
  GitHubWorkUnitOwnershipIndex,
  GitHubWorkUnitProjectionInput,
} from "@/lib/github-work-unit-core";
import {
  acquireGitHubWorkUnitProjectionLock,
  githubRepositoryHeadGenerationComplete,
  repositoryProjectionFields,
  completeGitHubWorkUnitProjectionRequest,
  requestGitHubWorkUnitProjection,
} from "@/lib/github-work-unit-projection-state";
import {
  buildGitHubWorkUnitSummaryInput,
  digestGitHubWorkUnitSummaryEvaluation,
  GITHUB_WORK_UNIT_SUMMARY_RECIPE,
} from "@/lib/github-work-unit-summary";
import type {
  GitHubWorkUnitSummaryBuildResult,
  GitHubWorkUnitSummaryCandidate,
  GitHubWorkUnitSummaryEvaluationEvidence,
  GitHubWorkUnitSummaryOutcomeEvidence,
  GitHubWorkUnitSummaryRepositoryContext,
} from "@/lib/github-work-unit-summary";

const SUMMARY_EVALUATION_LIMIT = 8;
const SUMMARY_DEBOUNCE_MS = 5 * 60 * 1000;
const DIGEST = /^[a-f0-9]{64}$/u;
const SHA = /^[a-f0-9]{40}$/u;
const trackedAuthorUserIds = new Set(Object.values(TRACKED_GITHUB_USER_IDS));

type GitHubWorkUnitDatabase = ReturnType<typeof getDatabase>;
type GitHubWorkUnitTransaction = Parameters<
  Parameters<GitHubWorkUnitDatabase["transaction"]>[0]
>[0];

export type GitHubWorkUnitProjectionExclusionReason =
  | "merged_pr_landing"
  | "canonical_branch_unknown"
  | "head_generation_incomplete"
  | "no_current_owner"
  | "pull_request_coverage_incomplete"
  | "repository_visibility_unknown";

export interface GitHubWorkUnitProjectionExcludedChange {
  logicalKey: string;
  reason: GitHubWorkUnitProjectionExclusionReason;
  repositoryId: string;
  sha: string;
}

export interface GitHubWorkUnitProjectionSnapshot {
  excludedChanges: readonly GitHubWorkUnitProjectionExcludedChange[];
  exclusionReasonCounts: Readonly<
    Record<GitHubWorkUnitProjectionExclusionReason, number>
  >;
  input: GitHubWorkUnitProjectionInput;
  units: readonly GitHubProjectedWorkUnit[];
}

export interface GitHubWorkUnitProjectionRefreshResult {
  changed: boolean;
  deletedUnits: number;
  exclusionReasonCounts: Readonly<
    Record<GitHubWorkUnitProjectionExclusionReason, number>
  >;
  feedRevisionChanged: boolean;
  insertedUnits: number;
  orderingRevisionChanged: boolean;
  summaryAttemptsQueued: number;
  summaryEvaluationsPending: number;
  summaryEvaluationsSettled: number;
  summaryInputsFailed: number;
  summaryInputsSet: number;
  updatedUnits: number;
}

interface CurrentWorkUnitRow {
  activityAnchorAt: Date;
  activityAt: Date;
  activityDay: string;
  additions: number;
  attributionMode: string;
  contentObservedAt: Date;
  deletions: number;
  factsDigest: string;
  fileCount: number;
  firstActivityAt: Date;
  id: string;
  identityKey: string;
  kind: string;
  languages: readonly GitHubLanguageFact[] | null;
  lastActivityAt: Date;
  memberCount: number;
  membershipDigest: string;
  newestCommitSha: string;
  outcomeDigest: string | null;
  pullRequest: GitHubProjectedWorkUnit["pullRequest"];
  pullRequestNodeId: string | null;
  repositoryId: string;
  revision: number;
  summaryEvaluationDigest: string | null;
  summaryEvaluatedDigest: string | null;
  summaryInputDigest: string | null;
  visibility: string;
}

interface LoadedProjectionSnapshot extends GitHubWorkUnitProjectionSnapshot {
  currentUnits: readonly CurrentWorkUnitRow[];
  issueDays: readonly string[];
  repositoryContexts: ReadonlyMap<
    string,
    GitHubWorkUnitSummaryRepositoryContext
  >;
  selectedSummaryEvaluationIdentities: ReadonlySet<string>;
  summaryEvaluationDigests: ReadonlyMap<string, string>;
  // A null snapshot selects the unit's own commit members.
  prunedSummaryTargets: ReadonlyMap<string, string | null>;
  summaryEvaluationEvidence: ReadonlyMap<
    string,
    GitHubWorkUnitSummaryEvaluationEvidence
  >;
  summaryEvaluationsPending: number;
}

interface PersistedProjectionUnit {
  id: string;
  projected: GitHubProjectedWorkUnit;
  revision: number;
  summaryEvaluationDigest: string;
}

interface ProjectionSwapResult {
  deletedUnits: number;
  feedRevisionChanged: boolean;
  insertedUnits: number;
  orderingRevisionChanged: boolean;
  summaryCandidates: readonly PersistedProjectionUnit[];
  updatedUnits: number;
}

interface CommitSummaryEvaluationEvidence {
  additions: number;
  deletions: number;
  fileFactsDigest: string | null;
}

interface PullRequestSummaryEvaluationEvidence {
  fileFactsPrunedAt: Date | null;
  fileFactsPresent: boolean;
  fileFactsComplete: boolean;
  fileFactsDigest: string | null;
  versionId: string;
}

const bytewiseCompare = (left: string, right: string) =>
  Buffer.compare(Buffer.from(left, "utf-8"), Buffer.from(right, "utf-8"));

const checkedNow = (now: Date) => {
  if (Number.isNaN(now.getTime())) {
    throw new TypeError("The GitHub work-unit refresh time is invalid.");
  }
  return now;
};

const logicalKeyFrom = (repositoryId: string, sha: string) =>
  githubLogicalChangeKey(repositoryId, sha);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const checkedFileFacts = (
  value: unknown
): readonly GitHubWorkUnitFileFact[] | null => {
  if (value === null) {
    return null;
  }
  if (!Array.isArray(value)) {
    throw new TypeError("Stored GitHub file evidence must be an array.");
  }
  const facts: GitHubWorkUnitFileFact[] = [];
  for (const item of value) {
    if (
      !isRecord(item) ||
      !Number.isSafeInteger(item.additions) ||
      (item.additions as number) < 0 ||
      typeof item.binary !== "boolean" ||
      !Number.isSafeInteger(item.deletions) ||
      (item.deletions as number) < 0 ||
      typeof item.filename !== "string" ||
      (typeof item.patch !== "string" && item.patch !== null) ||
      typeof item.patchComplete !== "boolean" ||
      (typeof item.previousFilename !== "string" &&
        item.previousFilename !== null) ||
      typeof item.status !== "string"
    ) {
      throw new TypeError("Stored GitHub file evidence is invalid.");
    }
    facts.push({
      additions: item.additions as number,
      binary: item.binary,
      deletions: item.deletions as number,
      filename: item.filename,
      patch: item.patch,
      patchComplete: item.patchComplete,
      previousFilename: item.previousFilename,
      status: item.status,
    });
  }
  return facts;
};

// [filename, additions, deletions], maintained by PostgreSQL alongside full evidence.
const checkedCompactFileFacts = (
  value: unknown
): readonly GitHubFileChangeStat[] | null => {
  if (value === null) {
    return null;
  }
  if (!Array.isArray(value)) {
    throw new TypeError(
      "Stored compact GitHub file evidence must be an array."
    );
  }
  const facts: GitHubFileChangeStat[] = [];
  for (const item of value) {
    if (
      !Array.isArray(item) ||
      item.length !== 3 ||
      typeof item[0] !== "string" ||
      !Number.isSafeInteger(item[1]) ||
      (item[1] as number) < 0 ||
      !Number.isSafeInteger(item[2]) ||
      (item[2] as number) < 0
    ) {
      throw new TypeError("Stored compact GitHub file evidence is invalid.");
    }
    facts.push({
      additions: item[1] as number,
      deletions: item[2] as number,
      filename: item[0],
    });
  }
  return facts;
};

const checkedDigest = (value: string | null) => {
  if (value === null) {
    return null;
  }
  if (!DIGEST.test(value)) {
    throw new Error("A stored GitHub file-evidence digest is invalid.");
  }
  return value;
};

const checkedParentShas = (value: unknown): readonly string[] | null => {
  if (value === null) {
    return null;
  }
  if (
    !Array.isArray(value) ||
    value.some((sha) => typeof sha !== "string" || !SHA.test(sha))
  ) {
    throw new TypeError("Stored GitHub parent evidence is invalid.");
  }
  return value;
};

const visibilityFrom = (
  value: string | null,
  verifiedAt: Date | null
): GitHubRepositoryProjectionEvidence["visibility"] => {
  if (verifiedAt === null) {
    return null;
  }
  if (value === "public") {
    return value;
  }
  if (value === "internal" || value === "private") {
    return value;
  }
  return null;
};

const currentWorkUnitSelection = {
  activityAnchorAt: githubWorkUnits.activityAnchorAt,
  activityAt: githubWorkUnits.activityAt,
  activityDay: githubWorkUnits.activityDay,
  additions: githubWorkUnits.additions,
  attributionMode: githubWorkUnits.attributionMode,
  contentObservedAt: githubWorkUnits.contentObservedAt,
  deletions: githubWorkUnits.deletions,
  factsDigest: githubWorkUnits.factsDigest,
  fileCount: githubWorkUnits.fileCount,
  firstActivityAt: githubWorkUnits.firstActivityAt,
  id: githubWorkUnits.id,
  identityKey: githubWorkUnits.identityKey,
  kind: githubWorkUnits.kind,
  languages: githubWorkUnits.languages,
  lastActivityAt: githubWorkUnits.lastActivityAt,
  memberCount: githubWorkUnits.memberCount,
  membershipDigest: githubWorkUnits.membershipDigest,
  newestCommitSha: githubWorkUnits.newestCommitSha,
  outcomeDigest: githubWorkUnits.outcomeDigest,
  pullRequest: githubWorkUnits.pullRequest,
  pullRequestNodeId: githubWorkUnits.pullRequestNodeId,
  repositoryId: githubWorkUnits.repositoryId,
  revision: githubWorkUnits.revision,
  summaryEvaluationDigest: githubWorkUnits.summaryEvaluationDigest,
  summaryEvaluatedDigest: githubWorkUnits.summaryEvaluatedDigest,
  summaryInputDigest: githubWorkUnits.summaryInputDigest,
  visibility: githubWorkUnits.visibility,
};

const readCurrentUnits = async (
  transaction: GitHubWorkUnitTransaction,
  lock: boolean,
  repositoryIds?: readonly string[]
): Promise<readonly CurrentWorkUnitRow[]> => {
  const query = transaction
    .select(currentWorkUnitSelection)
    .from(githubWorkUnits)
    .where(
      repositoryIds === undefined
        ? undefined
        : inArray(githubWorkUnits.repositoryId, [...repositoryIds])
    )
    .orderBy(asc(githubWorkUnits.identityKey));
  return lock ? await query.for("update") : await query;
};

const sortedUniqueDays = (days: readonly string[]) =>
  [...new Set(days)].toSorted((left, right) => bytewiseCompare(right, left));

const exclusionReasonCountsFrom = (
  changes: readonly GitHubWorkUnitProjectionExcludedChange[]
): Record<GitHubWorkUnitProjectionExclusionReason, number> => {
  const counts: Record<GitHubWorkUnitProjectionExclusionReason, number> = {
    merged_pr_landing: 0,
    canonical_branch_unknown: 0,
    head_generation_incomplete: 0,
    no_current_owner: 0,
    pull_request_coverage_incomplete: 0,
    repository_visibility_unknown: 0,
  };
  for (const change of changes) {
    counts[change.reason] += 1;
  }
  return counts;
};

const excludedChangesFrom = (
  input: GitHubWorkUnitProjectionInput,
  units: readonly GitHubProjectedWorkUnit[],
  ownership: GitHubWorkUnitOwnershipIndex
): readonly GitHubWorkUnitProjectionExcludedChange[] => {
  const published = new Set(
    units.flatMap((unit) => unit.members.map((member) => member.logicalKey))
  );
  const changesByLogicalKey = new Map(
    input.changes.map((change) => [
      logicalKeyFrom(change.logicalRepositoryId, change.logicalSha),
      change,
    ])
  );
  const mergedPullRequestNodeIds = new Set(
    input.pullRequests
      .filter((pullRequest) => pullRequest.state === "merged")
      .map((pullRequest) => pullRequest.nodeId)
  );
  const publishedFileFacts = new Set(
    units.flatMap((unit) =>
      unit.pullRequestNodeId !== null &&
      mergedPullRequestNodeIds.has(unit.pullRequestNodeId)
        ? unit.members.flatMap((member) => {
            const digest = changesByLogicalKey.get(
              member.logicalKey
            )?.fileFactsDigest;
            return digest === null || digest === undefined
              ? []
              : [`${unit.repositoryId}\0${digest}\0${unit.pullRequestNodeId}`];
          })
        : []
    )
  );
  const excludedChanges: GitHubWorkUnitProjectionExcludedChange[] = [];
  for (const change of input.changes) {
    if (!isEligibleGitHubWorkChange(change, input.trackedAuthorUserIds)) {
      continue;
    }
    const logicalKey = logicalKeyFrom(
      change.logicalRepositoryId,
      change.logicalSha
    );
    if (published.has(logicalKey)) {
      continue;
    }
    const effectivePullRequest = chooseEffectivePullRequest(
      ownership.pullRequestsByLogicalKey.get(logicalKey) ?? [],
      input.trackedAuthorUserIds
    );
    const repository = ownership.repositoriesById.get(
      effectivePullRequest?.baseRepositoryId ?? change.repositoryId
    );
    let reason: GitHubWorkUnitProjectionExclusionReason;
    const representedByMergedPullRequest =
      change.fileFactsDigest !== null &&
      change.associatedPullRequestNodeIds.some((nodeId) =>
        publishedFileFacts.has(
          `${repository?.id ?? change.repositoryId}\0${change.fileFactsDigest}\0${nodeId}`
        )
      );
    if (representedByMergedPullRequest) {
      reason = "merged_pr_landing";
    } else if (repository === undefined || repository.visibility === null) {
      reason = "repository_visibility_unknown";
    } else if (hasPendingGitHubPullRequest(change, ownership)) {
      reason = "pull_request_coverage_incomplete";
    } else if (effectivePullRequest !== null) {
      throw new Error(
        `Effective pull-request member was not projected: ${logicalKey}`
      );
    } else if (change.verifiedMergeLanding) {
      reason = "merged_pr_landing";
    } else if (!change.pullRequestCoverageComplete) {
      reason = "pull_request_coverage_incomplete";
    } else if (repository.defaultBranch === null) {
      reason = "canonical_branch_unknown";
    } else if (repository.headGenerationComplete) {
      reason = "no_current_owner";
    } else {
      reason = "head_generation_incomplete";
    }
    excludedChanges.push({
      logicalKey,
      reason,
      repositoryId: change.repositoryId,
      sha: change.sha,
    });
  }
  return excludedChanges.toSorted(
    (left, right) =>
      bytewiseCompare(left.repositoryId, right.repositoryId) ||
      bytewiseCompare(left.sha, right.sha)
  );
};

const summaryUsesPullRequestNetOutcome = (
  unit: GitHubProjectedWorkUnit,
  pullRequestsByNodeId: ReadonlyMap<string, GitHubPullRequestProjectionEvidence>
) =>
  unit.kind === "pull_request" &&
  unit.attributionMode === "tracked_authored_pr" &&
  unit.pullRequestNodeId !== null &&
  pullRequestsByNodeId.get(unit.pullRequestNodeId)
    ?.netOutcomeOwnedCompletely === true;

const summaryEvaluationEvidenceFrom = (
  unit: GitHubProjectedWorkUnit,
  commitsByLogicalKey: ReadonlyMap<string, CommitSummaryEvaluationEvidence>,
  pullRequestsByNodeId: ReadonlyMap<
    string,
    GitHubPullRequestProjectionEvidence
  >,
  pullRequestEvidenceByNodeId: ReadonlyMap<
    string,
    PullRequestSummaryEvaluationEvidence
  >
): GitHubWorkUnitSummaryEvaluationEvidence => {
  if (summaryUsesPullRequestNetOutcome(unit, pullRequestsByNodeId)) {
    const pullRequest =
      unit.pullRequestNodeId === null
        ? undefined
        : pullRequestEvidenceByNodeId.get(unit.pullRequestNodeId);
    if (pullRequest === undefined) {
      throw new Error(
        `A pull-request summary lacks evaluation evidence: ${unit.identityKey}`
      );
    }
    return {
      fileFactsComplete: pullRequest.fileFactsComplete,
      fileFactsDigest: pullRequest.fileFactsDigest,
      mode: "net",
    };
  }
  return {
    changes: unit.members.map((member) => {
      const change = commitsByLogicalKey.get(member.logicalKey);
      if (change === undefined) {
        throw new Error(
          `A work-unit summary lacks commit evidence: ${member.logicalKey}`
        );
      }
      const { additions, deletions, fileFactsDigest } = change;
      if (fileFactsDigest === null) {
        throw new Error(
          `An eligible work-unit member lacks a file digest: ${member.logicalKey}`
        );
      }
      return { additions, deletions, fileFactsDigest };
    }),
    mode: "composite",
  };
};

const summaryEvaluationDigestFrom = (
  unit: GitHubProjectedWorkUnit,
  evidence: GitHubWorkUnitSummaryEvaluationEvidence,
  repository: GitHubWorkUnitSummaryRepositoryContext
) =>
  digestGitHubWorkUnitSummaryEvaluation({
    attributionMode: unit.attributionMode,
    evidence,
    kind: unit.kind,
    membershipDigest: unit.membershipDigest,
    repository,
  });

const requiredHydratedFileFacts = (
  factsByKey: ReadonlyMap<string, readonly GitHubWorkUnitFileFact[] | null>,
  key: string
) => {
  if (!factsByKey.has(key)) {
    throw new Error(
      `GitHub summary evidence disappeared while hydrating: ${key}`
    );
  }
  return factsByKey.get(key) ?? null;
};

// Retention changes the raw cache entry, never the summary evaluation key.
const rawFileDigest = (digest: string | null, prunedAt: Date | null) =>
  digest === null
    ? null
    : JSON.stringify([digest, prunedAt?.toISOString() ?? null]);

const hydrateSelectedSummaryEvidence = async (
  transaction: GitHubWorkUnitTransaction,
  input: GitHubWorkUnitProjectionInput,
  units: readonly GitHubProjectedWorkUnit[],
  commitEvidenceHeaders: ReadonlyMap<string, GitHubFileEvidenceHeader>,
  pullRequestEvidenceByNodeId: ReadonlyMap<
    string,
    PullRequestSummaryEvaluationEvidence
  >
): Promise<GitHubWorkUnitProjectionInput> => {
  if (units.length === 0) {
    return input;
  }
  const pullRequestsByNodeId = new Map(
    input.pullRequests.map((pullRequest) => [pullRequest.nodeId, pullRequest])
  );
  const netPullRequestNodeIds = new Set<string>();
  const compositeMembers = new Map<
    string,
    { repositoryId: string; sha: string }
  >();
  for (const unit of units) {
    if (summaryUsesPullRequestNetOutcome(unit, pullRequestsByNodeId)) {
      if (unit.pullRequestNodeId !== null) {
        netPullRequestNodeIds.add(unit.pullRequestNodeId);
      }
      continue;
    }
    for (const member of unit.members) {
      compositeMembers.set(member.logicalKey, {
        repositoryId: member.logicalRepositoryId,
        sha: member.logicalSha,
      });
    }
  }

  const rawCommitFactsByLogicalKey = await readGitHubFileEvidence(
    "commit",
    [...compositeMembers.keys()].map((id) => {
      const header = commitEvidenceHeaders.get(id);
      if (header === undefined) {
        throw new Error(`A summary lacks commit evidence: ${id}`);
      }
      return header;
    }),
    async (ids) => {
      const rows = await transaction
        .select({
          fileFacts: githubCommits.fileFacts,
          repositoryId: githubCommits.repositoryId,
          sha: githubCommits.sha,
        })
        .from(githubCommits)
        .where(
          or(
            ...ids.map((id) => {
              const member = compositeMembers.get(id);
              if (member === undefined) {
                throw new Error(`A summary lacks commit identity: ${id}`);
              }
              return and(
                eq(githubCommits.repositoryId, member.repositoryId),
                eq(githubCommits.sha, member.sha)
              );
            })
          )
        );
      return new Map(
        rows.map((row) => [
          logicalKeyFrom(row.repositoryId, row.sha),
          row.fileFacts,
        ])
      );
    },
    checkedFileFacts
  );

  const versionHeaders = [...netPullRequestNodeIds].map((nodeId) => {
    const evidence = pullRequestEvidenceByNodeId.get(nodeId);
    if (evidence === undefined) {
      throw new Error(
        `A pull-request summary lacks version evidence: ${nodeId}`
      );
    }
    return {
      digest: rawFileDigest(
        evidence.fileFactsDigest,
        evidence.fileFactsPrunedAt
      ),
      group: evidence.versionId,
      id: evidence.versionId,
      present: evidence.fileFactsPresent,
    };
  });
  const rawPullRequestFactsByVersionId = await readGitHubFileEvidence(
    "pull-request",
    versionHeaders,
    async (ids) => {
      const rows = await transaction
        .select({
          fileFacts: githubPullRequests.fileFacts,
          id: githubPullRequests.snapshotId,
        })
        .from(githubPullRequests)
        .where(inArray(githubPullRequests.snapshotId, [...ids]));
      return new Map(
        rows.flatMap((row) =>
          row.id === null ? [] : [[row.id, row.fileFacts] as const]
        )
      );
    },
    checkedFileFacts
  );

  return {
    ...input,
    changes: input.changes.map((change) => {
      const logicalKey = logicalKeyFrom(
        change.logicalRepositoryId,
        change.logicalSha
      );
      if (!compositeMembers.has(logicalKey)) {
        return change;
      }
      const fileFacts = requiredHydratedFileFacts(
        rawCommitFactsByLogicalKey,
        logicalKey
      );
      return {
        ...change,
        fileFacts: fileFacts ?? [],
        fileFactsComplete: change.fileFactsComplete && fileFacts !== null,
        summaryFileFacts: fileFacts,
      };
    }),
    pullRequests: input.pullRequests.map((pullRequest) => {
      if (!netPullRequestNodeIds.has(pullRequest.nodeId)) {
        return pullRequest;
      }
      const evidence = pullRequestEvidenceByNodeId.get(pullRequest.nodeId);
      if (evidence === undefined) {
        throw new Error(
          `A pull-request summary lacks version evidence: ${pullRequest.nodeId}`
        );
      }
      const fileFacts = requiredHydratedFileFacts(
        rawPullRequestFactsByVersionId,
        evidence.versionId
      );
      return {
        ...pullRequest,
        netOutcome:
          fileFacts === null
            ? null
            : {
                complete: evidence.fileFactsComplete,
                files: fileFacts,
                providerFileCapReached: false,
              },
      };
    }),
  };
};

interface ProjectionSnapshotOptions {
  repositoryIds?: readonly string[];
  lockCurrentUnits: boolean;
  summaryEvaluationLimit: number;
}

// oxlint-disable-next-line eslint/complexity -- This is one linear mapping of a transactionally consistent evidence snapshot; splitting ownership decisions across loaders would duplicate the production contract used by the verifier.
const loadProjectionSnapshot = async (
  transaction: GitHubWorkUnitTransaction,
  {
    lockCurrentUnits,
    summaryEvaluationLimit,
    repositoryIds,
  }: ProjectionSnapshotOptions
): Promise<LoadedProjectionSnapshot> => {
  const currentUnits = await readCurrentUnits(
    transaction,
    lockCurrentUnits,
    repositoryIds
  );
  const scope = (column: AnyPgColumn) =>
    repositoryIds === undefined
      ? undefined
      : inArray(column, [...repositoryIds]);
  const repositoryRows = await transaction
    .select({
      ...repositoryProjectionFields,
      headGenerationComplete: githubRepositoryHeadGenerationComplete,
    })
    .from(githubRepositories)
    .where(scope(githubRepositories.id))
    .orderBy(asc(githubRepositories.id));
  const generationRows = await transaction
    .select({
      branchLineageId: githubRefGenerations.branchLineageId,
      completedAt: githubRefGenerations.completedAt,
      headSha: githubRefGenerations.headSha,
      refName: githubRefGenerations.refName,
      repositoryId: githubRefGenerations.repositoryId,
      members: sql<[string, string][]>`coalesce(jsonb_agg(
        jsonb_build_array(${githubRefMemberships.commitRepositoryId}, ${githubRefMemberships.commitSha})
        order by ${githubRefMemberships.position}
      ) filter (where ${githubRefMemberships.commitSha} is not null), '[]'::jsonb)`,
    })
    .from(githubRefGenerations)
    .innerJoin(
      githubRepositoryRefs,
      and(
        eq(
          githubRepositoryRefs.repositoryId,
          githubRefGenerations.repositoryId
        ),
        eq(githubRepositoryRefs.refName, githubRefGenerations.refName),
        eq(githubRepositoryRefs.headSha, githubRefGenerations.headSha),
        eq(
          githubRepositoryRefs.branchLineageId,
          githubRefGenerations.branchLineageId
        ),
        scope(githubRepositoryRefs.repositoryId),
        eq(githubRepositoryRefs.active, true),
        eq(githubRepositoryRefs.kind, "head"),
        eq(githubRepositoryRefs.projectionRelevant, true)
      )
    )
    .leftJoin(
      githubRefMemberships,
      and(
        eq(
          githubRefMemberships.repositoryId,
          githubRefGenerations.repositoryId
        ),
        eq(githubRefMemberships.refName, githubRefGenerations.refName),
        eq(githubRefMemberships.generation, githubRefGenerations.generation)
      )
    )
    .groupBy(githubRefGenerations.repositoryId, githubRefGenerations.refName)
    .orderBy(
      asc(githubRefGenerations.repositoryId),
      asc(githubRefGenerations.refName)
    );
  const verifiedMergeLanding = transaction
    .select({ one: sql<number>`1` })
    .from(githubPullRequests)
    .where(
      and(
        eq(githubPullRequests.repositoryId, githubCommits.repositoryId),
        eq(githubPullRequests.state, "merged"),
        isNotNull(githubPullRequests.mergeShaVerifiedAt),
        eq(githubPullRequests.mergeSha, githubCommits.sha)
      )
    );
  const commitRows = await transaction
    .select({
      additions: githubCommits.additions,
      authorUserId: githubCommits.authorUserId,
      committedAt: githubCommits.committedAt,
      committerAt: githubCommits.committerAt,
      deletions: githubCommits.deletions,
      enrichmentState: githubCommits.enrichmentState,
      fileFactsPresent: sql<boolean>`${githubCommits.fileStats} is not null`,
      fileFactsPrunedAt: githubCommits.fileFactsPrunedAt,
      fileFactsComplete: githubCommits.fileFactsComplete,
      fileFactsDigest: githubCommits.fileFactsDigest,
      firstObservedAt: githubCommits.firstObservedAt,
      parentShas: githubCommits.parentShas,
      providerFileCapReached: githubCommits.providerFileCapReached,
      pullRequestDiscoveryState: githubCommits.pullRequestDiscoveryState,
      repositoryId: githubCommits.repositoryId,
      sha: githubCommits.sha,
      verifiedMergeLanding: exists(verifiedMergeLanding).mapWith(Boolean),
    })
    .from(githubCommits)
    .where(
      and(
        scope(githubCommits.repositoryId),
        inArray(githubCommits.authorUserId, [...trackedAuthorUserIds])
      )
    )
    .orderBy(asc(githubCommits.repositoryId), asc(githubCommits.sha));
  const commitHeaders = commitRows.map((row) => ({
    digest: checkedDigest(row.fileFactsDigest),
    group: `${row.repositoryId}:${row.sha[0]}`,
    id: logicalKeyFrom(row.repositoryId, row.sha),
    present: row.fileFactsPresent,
  }));
  const compactFactsByLogicalKey = await readGitHubFileEvidence(
    "stats",
    commitHeaders,
    async (ids) => {
      const selectedIds = new Set(ids);
      const selectedByRepository = Map.groupBy(
        commitRows.filter((row) =>
          selectedIds.has(logicalKeyFrom(row.repositoryId, row.sha))
        ),
        (row) => row.repositoryId
      );
      const rows = await transaction
        .select({
          fileFacts: githubCommits.fileStats,
          repositoryId: githubCommits.repositoryId,
          sha: githubCommits.sha,
        })
        .from(githubCommits)
        .where(
          or(
            ...[...selectedByRepository].map(([repositoryId, commits]) =>
              and(
                eq(githubCommits.repositoryId, repositoryId),
                inArray(
                  githubCommits.sha,
                  commits.map((commit) => commit.sha)
                )
              )
            )
          )
        );
      return new Map(
        rows.map((row) => [
          logicalKeyFrom(row.repositoryId, row.sha),
          row.fileFacts,
        ])
      );
    },
    checkedCompactFileFacts
  );
  const commitEvidenceHeaders = new Map(
    commitRows.map((row, index) => {
      const header = commitHeaders[index];
      return [
        header.id,
        {
          ...header,
          digest: rawFileDigest(header.digest, row.fileFactsPrunedAt),
          group: header.id,
        },
      ] as const;
    })
  );
  const associationRows = await transaction
    .select({
      pullRequestNodeId: githubCommitPullRequestAssociations.pullRequestNodeId,
      repositoryId: githubCommitPullRequestAssociations.commitRepositoryId,
      sha: githubCommitPullRequestAssociations.commitSha,
    })
    .from(githubCommitPullRequestAssociations)
    .innerJoin(
      githubCommits,
      and(
        eq(
          githubCommits.repositoryId,
          githubCommitPullRequestAssociations.commitRepositoryId
        ),
        eq(githubCommits.sha, githubCommitPullRequestAssociations.commitSha)
      )
    )
    .where(
      and(
        scope(githubCommits.repositoryId),
        inArray(githubCommits.authorUserId, [...trackedAuthorUserIds])
      )
    )
    .orderBy(
      asc(githubCommitPullRequestAssociations.commitRepositoryId),
      asc(githubCommitPullRequestAssociations.commitSha),
      asc(githubCommitPullRequestAssociations.pullRequestNodeId)
    );
  const associationsByLogicalKey = new Map<string, string[]>();
  for (const association of associationRows) {
    const key = logicalKeyFrom(association.repositoryId, association.sha);
    const nodeIds = associationsByLogicalKey.get(key) ?? [];
    nodeIds.push(association.pullRequestNodeId);
    associationsByLogicalKey.set(key, nodeIds);
  }
  const changes: GitHubLogicalChange[] = commitRows.map((row) => {
    const fileFacts =
      compactFactsByLogicalKey.get(logicalKeyFrom(row.repositoryId, row.sha)) ??
      null;
    const parentShas = checkedParentShas(row.parentShas);
    const pullRequestCoverageComplete =
      row.pullRequestDiscoveryState === "complete";
    return {
      additions: row.additions ?? -1,
      associatedPullRequestNodeIds:
        associationsByLogicalKey.get(
          logicalKeyFrom(row.repositoryId, row.sha)
        ) ?? [],
      authorUserId: row.authorUserId,
      contentObservedAt: row.firstObservedAt.toISOString(),
      deletions: row.deletions ?? -1,
      enrichmentComplete: row.enrichmentState === "complete",
      fileFacts: fileFacts ?? [],
      fileFactsComplete: row.fileFactsComplete && fileFacts !== null,
      fileFactsDigest: checkedDigest(row.fileFactsDigest),
      logicalActivityAt: (row.committerAt ?? row.committedAt).toISOString(),
      logicalRepositoryId: row.repositoryId,
      logicalSha: row.sha,
      parentCount: parentShas?.length ?? -1,
      parentLogicalKeys:
        parentShas?.map((sha) => logicalKeyFrom(row.repositoryId, sha)) ?? [],
      providerFileCapReached: row.providerFileCapReached,
      pullRequestCoverageComplete,
      repositoryId: row.repositoryId,
      sha: row.sha,
      summaryFileFacts: null,
      verifiedMergeLanding: row.verifiedMergeLanding,
    };
  });
  const commitSummaryEvidenceByLogicalKey = new Map(
    commitRows.map((row) => [
      logicalKeyFrom(row.repositoryId, row.sha),
      {
        additions: row.additions ?? -1,
        deletions: row.deletions ?? -1,
        pruned: row.fileFactsPrunedAt !== null,
        fileFactsDigest: checkedDigest(row.fileFactsDigest),
      },
    ])
  );
  const eligibleChanges = new Set(
    changes
      .filter((change) =>
        isEligibleGitHubWorkChange(change, trackedAuthorUserIds)
      )
      .map((change) =>
        logicalKeyFrom(change.logicalRepositoryId, change.logicalSha)
      )
  );
  const pullRequestRows = await transaction
    .select({
      authorUserId: githubPullRequests.authorUserId,
      baseRepositoryId: githubPullRequests.baseRepositoryId,
      baseSha: githubPullRequests.baseSha,
      additions: githubPullRequests.additions,
      deletions: githubPullRequests.deletions,
      changedFiles: githubPullRequests.changedFiles,
      draft: githubPullRequests.draft,
      title: githubPullRequests.title,
      statusChangedAt: githubPullRequests.statusChangedAt,
      terminalAt: githubPullRequests.terminalAt,
      commitCount: githubPullRequests.commitCount,
      createdAt: githubPullRequests.createdAt,
      fileFactsPrunedAt: githubPullRequests.fileFactsPrunedAt,
      fileFactsComplete: githubPullRequests.fileFactsComplete,
      fileFactsPresent: sql<boolean>`${githubPullRequests.fileFacts} is not null`,
      fileFactsDigest: githubPullRequests.fileFactsDigest,
      headSha: githubPullRequests.headSha,
      mergeSnapshot: githubPullRequests.mergeSnapshot,
      membershipComplete: githubPullRequests.membershipComplete,
      nodeId: githubPullRequests.nodeId,
      observedAt: githubPullRequests.snapshotObservedAt,
      repositoryId: githubPullRequests.repositoryId,
      state: githubPullRequests.state,
      versionId: githubPullRequests.snapshotId,
    })
    .from(githubPullRequests)
    .where(scope(githubPullRequests.repositoryId))
    .orderBy(asc(githubPullRequests.nodeId));
  const pullRequestMembershipRows = await transaction
    .select({
      commitRepositoryId: githubPullRequestMemberships.commitRepositoryId,
      commitSha: githubPullRequestMemberships.commitSha,
      position: githubPullRequestMemberships.position,
      versionId: githubPullRequestMemberships.versionId,
    })
    .from(githubPullRequestMemberships)
    .innerJoin(
      githubPullRequests,
      eq(githubPullRequests.snapshotId, githubPullRequestMemberships.versionId)
    )
    .where(scope(githubPullRequests.repositoryId))
    .orderBy(
      asc(githubPullRequestMemberships.versionId),
      asc(githubPullRequestMemberships.position)
    );
  const membershipsByVersion = new Map<
    string,
    typeof pullRequestMembershipRows
  >();
  for (const membership of pullRequestMembershipRows) {
    const rows = membershipsByVersion.get(membership.versionId) ?? [];
    rows.push(membership);
    membershipsByVersion.set(membership.versionId, rows);
  }
  const pullRequests: GitHubPullRequestProjectionEvidence[] = [];
  for (const row of pullRequestRows) {
    if (
      row.versionId === null ||
      row.observedAt === null ||
      row.baseSha === null ||
      row.headSha === null
    ) {
      continue;
    }
    if (
      row.state !== "closed" &&
      row.state !== "merged" &&
      row.state !== "open"
    ) {
      continue;
    }
    if (row.state === "merged" && !row.mergeSnapshot) {
      continue;
    }
    const memberships = membershipsByVersion.get(row.versionId) ?? [];
    const memberLogicalKeys = memberships.map((membership) =>
      logicalKeyFrom(membership.commitRepositoryId, membership.commitSha)
    );
    const membershipComplete =
      row.membershipComplete &&
      row.commitCount !== null &&
      row.commitCount === memberships.length &&
      new Set(memberLogicalKeys).size === memberships.length &&
      (memberships.length === 0 ||
        memberships.at(-1)?.commitSha === row.headSha);
    pullRequests.push({
      authorUserId: row.authorUserId,
      baseRepositoryId: row.baseRepositoryId ?? row.repositoryId,
      contentObservedAt: row.observedAt.toISOString(),
      createdAt: row.createdAt.toISOString(),
      memberLogicalKeys,
      membershipComplete,
      netOutcome: null,
      netOutcomeOwnedCompletely:
        membershipComplete &&
        memberLogicalKeys.length > 0 &&
        memberLogicalKeys.every((key) => eligibleChanges.has(key)),
      nodeId: row.nodeId,
      display: {
        title: row.title,
        status: row.state === "open" && row.draft ? "draft" : row.state,
        statusChangedAt: (
          row.statusChangedAt ??
          row.terminalAt ??
          row.createdAt
        ).toISOString(),
        diff:
          row.fileFactsComplete &&
          row.additions !== null &&
          row.deletions !== null &&
          row.changedFiles !== null
            ? {
                additions: row.additions,
                deletions: row.deletions,
                files: row.changedFiles,
              }
            : null,
      },
      snapshotKind: row.state === "open" ? "current" : "final",
      state: row.state,
    });
  }
  const pullRequestSummaryEvidenceByNodeId = new Map(
    pullRequestRows.flatMap((row) =>
      row.versionId === null
        ? []
        : [
            [
              row.nodeId,
              {
                fileFactsComplete: row.fileFactsComplete,
                fileFactsPrunedAt: row.fileFactsPrunedAt,
                fileFactsPresent: row.fileFactsPresent,
                fileFactsDigest: checkedDigest(row.fileFactsDigest),
                versionId: row.versionId,
              },
            ] as const,
          ]
    )
  );
  const refs = generationRows.map((generation) => ({
    branchLineageId: generation.branchLineageId,
    complete: true,
    contentObservedAt: generation.completedAt.toISOString(),
    memberLogicalKeys: generation.members.map(([repositoryId, sha]) =>
      logicalKeyFrom(repositoryId, sha)
    ),
    refName: generation.refName,
    repositoryId: generation.repositoryId,
  }));
  const repositories: GitHubRepositoryProjectionEvidence[] = repositoryRows.map(
    (repository) => ({
      defaultBranch: repository.defaultBranch,
      headGenerationComplete: repository.headGenerationComplete,
      id: repository.id,
      visibility: visibilityFrom(
        repository.visibility,
        repository.factsVerifiedAt
      ),
    })
  );
  const compactInput: GitHubWorkUnitProjectionInput = {
    changes,
    priorActivityAnchors: currentUnits.flatMap((unit) =>
      unit.outcomeDigest === null
        ? []
        : [
            {
              activityAnchorAt: unit.activityAnchorAt.toISOString(),
              identityKey: unit.identityKey,
              outcomeDigest: unit.outcomeDigest,
            },
          ]
    ),
    pullRequests,
    refs,
    repositories,
    trackedAuthorUserIds,
  };
  const cachedOutcomeDigests = new Map(
    currentUnits.map((unit) => [unit.identityKey, unit.outcomeDigest])
  );
  const compactOwnership = indexGitHubWorkUnitOwnershipEvidence(compactInput);
  const compactUnits = projectGitHubWorkUnits(compactInput, compactOwnership, {
    outcomeDigests: cachedOutcomeDigests,
  });
  const repositoryContexts = new Map(
    repositoryRows.map((repository) => [
      repository.id,
      {
        description: repository.description,
        fullName: repository.fullName,
        homepageUrl: repository.homepageUrl,
        topics: repository.topics ?? [],
      },
    ])
  );
  const pullRequestsByNodeId = new Map(
    pullRequests.map((pullRequest) => [pullRequest.nodeId, pullRequest])
  );
  const summaryEvaluationEvidence = new Map<
    string,
    GitHubWorkUnitSummaryEvaluationEvidence
  >();
  const summaryEvaluationDigests = new Map<string, string>();
  const currentByIdentity = new Map(
    currentUnits.map((unit) => [unit.identityKey, unit])
  );
  for (const unit of compactUnits) {
    const repository = repositoryContexts.get(unit.repositoryId);
    if (repository === undefined) {
      throw new Error(
        `A work unit lacks repository context: ${unit.identityKey}`
      );
    }
    const evidence = summaryEvaluationEvidenceFrom(
      unit,
      commitSummaryEvidenceByLogicalKey,
      pullRequestsByNodeId,
      pullRequestSummaryEvidenceByNodeId
    );
    summaryEvaluationEvidence.set(unit.identityKey, evidence);
    summaryEvaluationDigests.set(
      unit.identityKey,
      summaryEvaluationDigestFrom(unit, evidence, repository)
    );
  }
  const pendingSummaryEvaluations = compactUnits
    .filter((unit) => {
      const digest = summaryEvaluationDigests.get(unit.identityKey);
      return (
        digest !== undefined &&
        currentByIdentity.get(unit.identityKey)?.summaryEvaluatedDigest !==
          digest
      );
    })
    .toSorted(
      (left, right) =>
        Date.parse(right.contentObservedAt) -
          Date.parse(left.contentObservedAt) ||
        Date.parse(right.activityAt) - Date.parse(left.activityAt) ||
        bytewiseCompare(left.identityKey, right.identityKey)
    );
  const selectedSummaryEvaluations = pendingSummaryEvaluations.slice(
    0,
    summaryEvaluationLimit
  );
  const prunedSummaryTargets = new Map<string, string | null>();
  for (const unit of selectedSummaryEvaluations) {
    if (summaryEvaluationEvidence.get(unit.identityKey)?.mode === "net") {
      const pr =
        unit.pullRequestNodeId === null
          ? undefined
          : pullRequestSummaryEvidenceByNodeId.get(unit.pullRequestNodeId);
      if (pr !== undefined && pr.fileFactsPrunedAt !== null) {
        prunedSummaryTargets.set(unit.identityKey, pr.versionId);
      }
    } else if (
      unit.members.some(
        (member) =>
          commitSummaryEvidenceByLogicalKey.get(member.logicalKey)?.pruned ===
          true
      )
    ) {
      prunedSummaryTargets.set(unit.identityKey, null);
    }
  }
  const input = await hydrateSelectedSummaryEvidence(
    transaction,
    compactInput,
    selectedSummaryEvaluations,
    commitEvidenceHeaders,
    pullRequestSummaryEvidenceByNodeId
  );
  const selectedSummaryIdentities = new Set(
    selectedSummaryEvaluations.map((unit) => unit.identityKey)
  );
  const outcomeDigests = new Map(
    [...cachedOutcomeDigests].filter(
      ([identityKey]) => !selectedSummaryIdentities.has(identityKey)
    )
  );
  // Hydration only replaces file evidence for the selected owners. Missing
  // evidence can change eligibility and merged-landing suppression, in which
  // case rebuild every group. Never reuse results across snapshots.
  const unchangedUnits =
    selectedSummaryEvaluations.length > 0 &&
    input.changes.every(
      (change, index) =>
        change === compactInput.changes[index] ||
        isEligibleGitHubWorkChange(change, input.trackedAuthorUserIds)
    )
      ? new Map(
          compactUnits
            .filter((unit) => !selectedSummaryIdentities.has(unit.identityKey))
            .map((unit) => [unit.identityKey, unit])
        )
      : undefined;
  const ownership =
    selectedSummaryEvaluations.length === 0
      ? compactOwnership
      : indexGitHubWorkUnitOwnershipEvidence(input);
  const units =
    selectedSummaryEvaluations.length === 0
      ? compactUnits
      : projectGitHubWorkUnits(input, ownership, {
          outcomeDigests,
          unchangedUnits,
        });
  const excludedChanges = excludedChangesFrom(input, units, ownership);
  const issueRows = await transaction
    .selectDistinct({
      day: githubIssueActivityDay,
    })
    .from(githubIssues)
    .innerJoin(
      githubRepositories,
      eq(githubIssues.repositoryId, githubRepositories.id)
    )
    .where(
      and(
        inArray(githubIssues.authorUserId, [...trackedAuthorUserIds]),
        inArray(githubRepositories.visibility, [
          "public",
          "private",
          "internal",
        ])
      )
    );
  const issueDays = issueRows.map((issue) => issue.day);
  return {
    currentUnits,
    input,
    issueDays,
    repositoryContexts,
    summaryEvaluationDigests,
    prunedSummaryTargets,
    selectedSummaryEvaluationIdentities: selectedSummaryIdentities,
    summaryEvaluationEvidence,
    summaryEvaluationsPending:
      pendingSummaryEvaluations.length - selectedSummaryEvaluations.length,
    excludedChanges,
    exclusionReasonCounts: exclusionReasonCountsFrom(excludedChanges),
    units,
  };
};

// Ownership can cross forks. Publication and its verifier must load the same
// connected repositories or a missing PR can incorrectly turn into branch work.
const readProjectionScopes = async (
  transaction: GitHubWorkUnitTransaction,
  repositoryIds?: readonly string[]
) =>
  (
    await transaction.execute<{ id: string; token: string | null }>(sql`
  with recursive edges(a, b) as (
    select repository_id, commit_repository_id from github_ref_memberships where repository_id <> commit_repository_id
    union select p.repository_id, m.commit_repository_id from github_pull_request_memberships m
      join github_pull_requests p on p.snapshot_id = m.version_id where p.repository_id <> m.commit_repository_id
    union select p.repository_id, a.commit_repository_id from github_commit_pull_request_associations a
      join github_pull_requests p on p.node_id = a.pull_request_node_id where p.repository_id <> a.commit_repository_id
    union select w.repository_id, m.logical_repository_id from github_work_unit_memberships m
      join github_work_units w on w.id = m.work_unit_id where w.repository_id <> m.logical_repository_id
  ), connected(id) as (
    select id from github_repositories where ${repositoryIds === undefined ? sql`projection_request_token is not null` : inArray(githubRepositories.id, [...repositoryIds])}
    union select case when e.a = c.id then e.b else e.a end from connected c join edges e on e.a = c.id or e.b = c.id
  ) select r.id, r.projection_request_token as token from github_repositories r join connected c on c.id = r.id
`)
  ).rows;

/** Uses the same durable-evidence mapping and projector as publication. */
export const readGitHubWorkUnitProjectionEvidence = async (
  repositoryIds?: readonly string[]
): Promise<GitHubWorkUnitProjectionSnapshot> =>
  await getDatabase().transaction(
    async (transaction) => {
      const snapshot = await loadProjectionSnapshot(transaction, {
        repositoryIds:
          repositoryIds === undefined
            ? undefined
            : (await readProjectionScopes(transaction, repositoryIds)).map(
                ({ id }) => id
              ),
        lockCurrentUnits: false,
        summaryEvaluationLimit: 0,
      });
      return {
        excludedChanges: snapshot.excludedChanges,
        exclusionReasonCounts: snapshot.exclusionReasonCounts,
        input: snapshot.input,
        units: snapshot.units,
      };
    },
    { accessMode: "read only", isolationLevel: "repeatable read" }
  );

const materialProjectionChanged = (
  current: CurrentWorkUnitRow,
  projected: GitHubProjectedWorkUnit
) =>
  current.factsDigest !== projected.factsDigest ||
  current.outcomeDigest !== projected.outcomeDigest;

const publicOrderingSignature = (
  units: readonly (CurrentWorkUnitRow | GitHubProjectedWorkUnit)[]
) => {
  const visibleUnits = units
    .map((unit) => ({
      activityAt:
        unit.activityAt instanceof Date
          ? unit.activityAt.toISOString()
          : unit.activityAt,
      activityDay: unit.activityDay,
      identityKey: unit.identityKey,
      membershipDigest: unit.membershipDigest,
      repositoryId: unit.repositoryId,
    }))
    .toSorted(
      (left, right) =>
        bytewiseCompare(right.activityAt, left.activityAt) ||
        bytewiseCompare(left.repositoryId, right.repositoryId) ||
        bytewiseCompare(left.identityKey, right.identityKey)
    );
  return JSON.stringify(visibleUnits);
};

const initialPageDaysFrom = (
  units: readonly (CurrentWorkUnitRow | GitHubProjectedWorkUnit)[],
  issueDays: readonly string[]
) =>
  sortedUniqueDays([
    ...issueDays,
    ...units.map((unit) => unit.activityDay),
  ]).slice(0, PUBLIC_GITHUB_ACTIVITY_DAY_PAGE_SIZE);

const initialPageChanged = (
  current: readonly CurrentWorkUnitRow[],
  projected: readonly GitHubProjectedWorkUnit[],
  changedIdentities: ReadonlySet<string>,
  issueDays: readonly string[]
) => {
  const headDays = new Set([
    ...initialPageDaysFrom(current, issueDays),
    ...initialPageDaysFrom(projected, issueDays),
  ]);
  const currentByIdentity = new Map(
    current.map((unit) => [unit.identityKey, unit])
  );
  const projectedByIdentity = new Map(
    projected.map((unit) => [unit.identityKey, unit])
  );
  for (const identityKey of changedIdentities) {
    const before = currentByIdentity.get(identityKey);
    const after = projectedByIdentity.get(identityKey);
    if (before !== undefined && headDays.has(before.activityDay)) {
      return true;
    }
    if (after !== undefined && headDays.has(after.activityDay)) {
      return true;
    }
  }
  return false;
};

const languageSignature = (languages: readonly GitHubLanguageFact[] | null) =>
  JSON.stringify(
    languages?.map(({ changedLines, id, label }) => ({
      changedLines,
      id,
      label,
    })) ?? null
  );

const publicPayloadChanged = (
  current: CurrentWorkUnitRow,
  projected: GitHubProjectedWorkUnit
) =>
  current.activityAt.toISOString() !== projected.activityAt ||
  current.activityDay !== projected.activityDay ||
  current.additions !== projected.facts.additions ||
  current.deletions !== projected.facts.deletions ||
  current.fileCount !== projected.facts.fileCount ||
  current.firstActivityAt.toISOString() !== projected.firstActivityAt ||
  current.kind !== projected.kind ||
  languageSignature(current.languages) !==
    languageSignature(projected.facts.languages) ||
  current.lastActivityAt.toISOString() !== projected.lastActivityAt ||
  current.memberCount !== projected.facts.memberCount ||
  current.newestCommitSha !== projected.newestCommitSha ||
  current.outcomeDigest !== projected.outcomeDigest ||
  !isDeepStrictEqual(current.pullRequest, projected.pullRequest) ||
  current.pullRequestNodeId !== projected.pullRequestNodeId ||
  current.repositoryId !== projected.repositoryId ||
  current.visibility !== projected.visibility;

const projectedValues = (
  projected: GitHubProjectedWorkUnit,
  revision: number,
  summaryEvaluationDigest: string | null,
  summaryEvaluatedDigest: string | null,
  summaryInputDigest: string | null
) => ({
  activityAnchorAt: new Date(projected.activityAnchorAt),
  activityAt: new Date(projected.activityAt),
  activityDay: projected.activityDay,
  additions: projected.facts.additions,
  attributionMode: projected.attributionMode,
  branchLineageId: projected.branchLineageId,
  contentObservedAt: new Date(projected.contentObservedAt),
  deletions: projected.facts.deletions,
  factsDigest: projected.factsDigest,
  fileCount: projected.facts.fileCount,
  firstActivityAt: new Date(projected.firstActivityAt),
  identityKey: projected.identityKey,
  kind: projected.kind,
  languages: projected.facts.languages,
  lastActivityAt: new Date(projected.lastActivityAt),
  memberCount: projected.facts.memberCount,
  membershipDigest: projected.membershipDigest,
  newestCommitRepositoryId: projected.newestCommitRepositoryId,
  newestCommitSha: projected.newestCommitSha,
  outcomeDigest: projected.outcomeDigest,
  pullRequest: projected.pullRequest,
  pullRequestNodeId: projected.pullRequestNodeId,
  repositoryId: projected.repositoryId,
  revision,
  summaryEvaluationDigest,
  summaryEvaluatedDigest,
  summaryInputDigest,
  visibility: projected.visibility,
});

const membershipValues = (unitId: string, unit: GitHubProjectedWorkUnit) =>
  unit.members.map((member) => ({
    logicalRepositoryId: member.logicalRepositoryId,
    logicalSha: member.logicalSha,
    position: member.position,
    workUnitId: unitId,
  }));

const persistedSummaryCandidate = (
  snapshot: LoadedProjectionSnapshot,
  id: string,
  projected: GitHubProjectedWorkUnit,
  revision: number
): PersistedProjectionUnit | null => {
  if (
    !snapshot.selectedSummaryEvaluationIdentities.has(projected.identityKey)
  ) {
    return null;
  }
  const summaryEvaluationDigest = snapshot.summaryEvaluationDigests.get(
    projected.identityKey
  );
  if (summaryEvaluationDigest === undefined) {
    throw new Error(
      `A selected summary lacks an evaluation digest: ${projected.identityKey}`
    );
  }
  return { id, projected, revision, summaryEvaluationDigest };
};

const projectedSummaryEvaluationDigest = (
  snapshot: LoadedProjectionSnapshot,
  projected: GitHubProjectedWorkUnit
) => {
  const digest = snapshot.summaryEvaluationDigests.get(projected.identityKey);
  if (digest === undefined) {
    throw new Error(
      `A work unit lacks a summary evaluation digest: ${projected.identityKey}`
    );
  }
  return digest;
};

const persistProjectedUnit = async (
  transaction: GitHubWorkUnitTransaction,
  snapshot: LoadedProjectionSnapshot,
  projected: GitHubProjectedWorkUnit,
  current: CurrentWorkUnitRow | undefined
): Promise<PersistedProjectionUnit | null> => {
  const summaryEvaluationDigest = projectedSummaryEvaluationDigest(
    snapshot,
    projected
  );
  if (current === undefined) {
    const [retained] = await transaction
      .select({ workUnitId: githubWorkUnitSummaryAttempts.workUnitId })
      .from(githubWorkUnitSummaryAttempts)
      .where(
        eq(githubWorkUnitSummaryAttempts.identityKey, projected.identityKey)
      )
      .limit(1);
    const [row] = await transaction
      .insert(githubWorkUnits)
      .values({
        ...projectedValues(projected, 1, summaryEvaluationDigest, null, null),
        id: retained?.workUnitId,
      })
      .returning({ id: githubWorkUnits.id });
    if (row === undefined) {
      throw new Error("A GitHub work unit could not be inserted.");
    }
    await transaction
      .insert(githubWorkUnitMemberships)
      .values(membershipValues(row.id, projected));
    return persistedSummaryCandidate(snapshot, row.id, projected, 1);
  }

  const summaryEvaluationChanged =
    summaryEvaluationDigest !== current.summaryEvaluationDigest;
  if (!materialProjectionChanged(current, projected)) {
    const contentObservedAtChanged =
      current.contentObservedAt.toISOString() !== projected.contentObservedAt;
    if (contentObservedAtChanged || summaryEvaluationChanged) {
      await transaction
        .update(githubWorkUnits)
        .set({
          ...(contentObservedAtChanged
            ? { contentObservedAt: new Date(projected.contentObservedAt) }
            : {}),
          ...(summaryEvaluationChanged ? { summaryEvaluationDigest } : {}),
        })
        .where(eq(githubWorkUnits.id, current.id));
    }
    return persistedSummaryCandidate(
      snapshot,
      current.id,
      projected,
      current.revision
    );
  }

  const revision = current.revision + 1;
  await transaction
    .update(githubWorkUnits)
    .set(
      projectedValues(
        projected,
        revision,
        summaryEvaluationDigest,
        current.summaryEvaluatedDigest,
        current.summaryInputDigest
      )
    )
    .where(eq(githubWorkUnits.id, current.id));
  await transaction
    .insert(githubWorkUnitMemberships)
    .values(membershipValues(current.id, projected));
  return persistedSummaryCandidate(snapshot, current.id, projected, revision);
};

const persistSummaryEvaluationTargets = async (
  transaction: GitHubWorkUnitTransaction,
  snapshot: LoadedProjectionSnapshot,
  currentByIdentity: Map<string, CurrentWorkUnitRow>
) => {
  const targets = snapshot.units.flatMap((projected) => {
    const current = currentByIdentity.get(projected.identityKey);
    const digest = snapshot.summaryEvaluationDigests.get(projected.identityKey);
    return current !== undefined &&
      digest !== undefined &&
      !materialProjectionChanged(current, projected) &&
      current.summaryEvaluationDigest !== digest
      ? [{ digest, id: current.id, identityKey: projected.identityKey }]
      : [];
  });
  if (targets.length === 0) {
    return;
  }
  await transaction.execute(sql`
    update ${githubWorkUnits} as work_unit
    set summary_evaluation_digest = target.digest
    from jsonb_to_recordset(${JSON.stringify(targets)}::jsonb)
      as target(id uuid, digest varchar(64))
    where work_unit.id = target.id
  `);
  for (const target of targets) {
    const current = currentByIdentity.get(target.identityKey);
    if (current !== undefined) {
      currentByIdentity.set(target.identityKey, {
        ...current,
        summaryEvaluationDigest: target.digest,
      });
    }
  }
};

const swapProjection = async (
  transaction: GitHubWorkUnitTransaction,
  snapshot: LoadedProjectionSnapshot,
  now: Date
): Promise<ProjectionSwapResult> => {
  const currentByIdentity = new Map(
    snapshot.currentUnits.map((unit) => [unit.identityKey, unit])
  );
  const projectedByIdentity = new Map(
    snapshot.units.map((unit) => [unit.identityKey, unit])
  );
  const deleted = snapshot.currentUnits.filter(
    (unit) => !projectedByIdentity.has(unit.identityKey)
  );
  const inserted = snapshot.units.filter(
    (unit) => !currentByIdentity.has(unit.identityKey)
  );
  const updated = snapshot.units.filter((unit) => {
    const current = currentByIdentity.get(unit.identityKey);
    return current !== undefined && materialProjectionChanged(current, unit);
  });
  const publicPayloadIdentities = new Set([
    ...deleted.map((unit) => unit.identityKey),
    ...inserted.map((unit) => unit.identityKey),
    ...updated.flatMap((unit) => {
      const current = currentByIdentity.get(unit.identityKey);
      return current !== undefined && publicPayloadChanged(current, unit)
        ? [unit.identityKey]
        : [];
    }),
  ]);
  const affectedCurrentIds = [
    ...deleted.map((unit) => unit.id),
    ...updated.flatMap((unit) => {
      const current = currentByIdentity.get(unit.identityKey);
      return current === undefined ? [] : [current.id];
    }),
  ];
  if (affectedCurrentIds.length > 0) {
    await transaction
      .delete(githubWorkUnitMemberships)
      .where(inArray(githubWorkUnitMemberships.workUnitId, affectedCurrentIds));
  }
  if (deleted.length > 0) {
    await transaction.delete(githubWorkUnitSummaryAttempts).where(
      and(
        inArray(
          githubWorkUnitSummaryAttempts.workUnitId,
          deleted.map((unit) => unit.id)
        ),
        eq(githubWorkUnitSummaryAttempts.startedRequests, 0),
        sql`${githubWorkUnitSummaryAttempts.state} <> 'accepted'`,
        sql`not exists (select 1 from ${githubActivitySnapshots} s where s.work_unit_id = ${githubWorkUnitSummaryAttempts.workUnitId}
          and s.summary_input_digest = ${githubWorkUnitSummaryAttempts.summaryInputDigest} and s.payload->>'headline' is null)`
      )
    );
    await transaction.delete(githubWorkUnits).where(
      inArray(
        githubWorkUnits.id,
        deleted.map((unit) => unit.id)
      )
    );
  }
  await persistSummaryEvaluationTargets(
    transaction,
    snapshot,
    currentByIdentity
  );
  const summaryCandidates: PersistedProjectionUnit[] = [];
  for (const projected of snapshot.units) {
    const candidate = await persistProjectedUnit(
      transaction,
      snapshot,
      projected,
      currentByIdentity.get(projected.identityKey)
    );
    if (candidate !== null) {
      summaryCandidates.push(candidate);
    }
  }
  const orderingRevisionChanged =
    publicOrderingSignature(snapshot.currentUnits) !==
    publicOrderingSignature(snapshot.units);
  const feedRevisionChanged = initialPageChanged(
    snapshot.currentUnits,
    snapshot.units,
    publicPayloadIdentities,
    snapshot.issueDays
  );
  if (orderingRevisionChanged || feedRevisionChanged) {
    const [head] = await transaction
      .select({ id: githubPublicFeedHead.id })
      .from(githubPublicFeedHead)
      .where(eq(githubPublicFeedHead.id, true))
      .for("update");
    if (head === undefined) {
      throw new Error("The GitHub public feed head is unavailable.");
    }
    await transaction
      .update(githubPublicFeedHead)
      .set({
        ...(feedRevisionChanged
          ? {
              feedRevision: sql`${githubPublicFeedHead.feedRevision} + 1`,
              headContentRevision: sql`${githubPublicFeedHead.headContentRevision} + 1`,
              lastPublishedAt: now,
            }
          : {}),
        ...(orderingRevisionChanged
          ? {
              orderingRevision: sql`${githubPublicFeedHead.orderingRevision} + 1`,
            }
          : {}),
      })
      .where(eq(githubPublicFeedHead.id, true));
  }
  return {
    deletedUnits: deleted.length,
    feedRevisionChanged,
    insertedUnits: inserted.length,
    orderingRevisionChanged,
    summaryCandidates,
    updatedUnits: updated.length,
  };
};

const summaryOutcomeFrom = (
  unit: GitHubProjectedWorkUnit,
  changesByKey: ReadonlyMap<string, GitHubLogicalChange>,
  pullRequestsByNodeId: ReadonlyMap<string, GitHubPullRequestProjectionEvidence>
): GitHubWorkUnitSummaryOutcomeEvidence | null => {
  if (unit.kind === "pull_request") {
    if (unit.pullRequestNodeId === null) {
      throw new Error("A projected pull-request unit lacks its pull request.");
    }
    const pullRequest = pullRequestsByNodeId.get(unit.pullRequestNodeId);
    if (pullRequest === undefined) {
      throw new Error(
        `A projected unit references an unavailable pull request: ${unit.pullRequestNodeId}`
      );
    }
    if (
      unit.attributionMode === "tracked_authored_pr" &&
      pullRequest.netOutcomeOwnedCompletely
    ) {
      if (pullRequest.netOutcome === null) {
        return null;
      }
      const additions = pullRequest.netOutcome.files.reduce(
        (total, file) => total + file.additions,
        0
      );
      const deletions = pullRequest.netOutcome.files.reduce(
        (total, file) => total + file.deletions,
        0
      );
      const diff = githubWorkUnitSummaryDiffEvidenceFrom(
        pullRequest.netOutcome.files,
        additions,
        deletions,
        pullRequest.netOutcome.complete,
        pullRequest.netOutcome.providerFileCapReached
      );
      return diff === null ? null : { diff, mode: "net" };
    }
  }
  const compositeChanges = unit.members.map((member) => {
    const change = changesByKey.get(member.logicalKey);
    if (change === undefined) {
      throw new Error(
        `A projected unit references an unavailable change: ${member.logicalKey}`
      );
    }
    return change.summaryFileFacts === null
      ? null
      : githubWorkUnitSummaryDiffEvidenceFrom(
          change.summaryFileFacts,
          change.additions,
          change.deletions,
          change.fileFactsComplete,
          change.providerFileCapReached
        );
  });
  if (compositeChanges.some((change) => change === null)) {
    return null;
  }
  return {
    changes: compositeChanges as NonNullable<
      (typeof compositeChanges)[number]
    >[],
    mode: "composite",
  };
};

const summaryCandidateFrom = (
  snapshot: LoadedProjectionSnapshot,
  unit: GitHubProjectedWorkUnit,
  changesByKey: ReadonlyMap<string, GitHubLogicalChange>,
  pullRequestsByNodeId: ReadonlyMap<string, GitHubPullRequestProjectionEvidence>
): GitHubWorkUnitSummaryCandidate | null => {
  const repository = snapshot.repositoryContexts.get(unit.repositoryId);
  const outcome = summaryOutcomeFrom(unit, changesByKey, pullRequestsByNodeId);
  if (repository === undefined) {
    throw new Error(
      `A projected unit references an unavailable repository: ${unit.repositoryId}`
    );
  }
  if (outcome === null) {
    return null;
  }
  return {
    attributionMode: unit.attributionMode,
    kind: unit.kind,
    membership: {
      members: unit.members.map((member) => ({
        logicalChangeKey: member.logicalKey,
        order: member.position,
      })),
      unitKey: unit.identityKey,
    },
    outcome,
    repository,
  };
};

interface SummaryEvaluation {
  build: GitHubWorkUnitSummaryBuildResult | null;
  unit: PersistedProjectionUnit;
}

const setSummaryInputs = async (
  snapshot: LoadedProjectionSnapshot,
  candidates: readonly PersistedProjectionUnit[],
  now: Date
) => {
  if (candidates.length === 0) {
    return {
      failed: 0,
      publicationChanged: false,
      queued: 0,
      set: 0,
      settled: 0,
    };
  }
  const evaluations: SummaryEvaluation[] = [];
  const changesByKey = new Map(
    snapshot.input.changes.map((change) => [
      logicalKeyFrom(change.logicalRepositoryId, change.logicalSha),
      change,
    ])
  );
  const pullRequestsByNodeId = new Map(
    snapshot.input.pullRequests.map((pullRequest) => [
      pullRequest.nodeId,
      pullRequest,
    ])
  );
  for (const unit of candidates) {
    const candidate = summaryCandidateFrom(
      snapshot,
      unit.projected,
      changesByKey,
      pullRequestsByNodeId
    );
    const result =
      candidate === null
        ? null
        : await buildGitHubWorkUnitSummaryInput(candidate);
    if (
      result?.eligible === true &&
      (result.outcomeDigest !== unit.projected.outcomeDigest ||
        result.membershipDigest !== unit.projected.membershipDigest)
    ) {
      throw new Error(
        `Summary input diverged from projection: ${unit.projected.identityKey}`
      );
    }
    evaluations.push({ build: result, unit });
  }
  // oxlint-disable-next-line eslint/complexity -- This locked state transition keeps evaluation validation, attempt reuse, and queueing in one auditable transaction.
  const result = await getDatabase().transaction(async (transaction) => {
    await acquireGitHubWorkUnitProjectionLock(transaction);
    const unitIds = evaluations.map(({ unit }) => unit.id);
    const currentRows = await transaction
      .select({
        attributionMode: githubWorkUnits.attributionMode,
        description: githubRepositories.description,
        factsDigest: githubWorkUnits.factsDigest,
        fullName: githubRepositories.fullName,
        homepageUrl: githubRepositories.homepageUrl,
        id: githubWorkUnits.id,
        membershipDigest: githubWorkUnits.membershipDigest,
        outcomeDigest: githubWorkUnits.outcomeDigest,
        revision: githubWorkUnits.revision,
        summaryEvaluationDigest: githubWorkUnits.summaryEvaluationDigest,
        summaryInputDigest: githubWorkUnits.summaryInputDigest,
        topics: githubRepositories.topics,
      })
      .from(githubWorkUnits)
      .innerJoin(
        githubRepositories,
        eq(githubWorkUnits.repositoryId, githubRepositories.id)
      )
      .where(inArray(githubWorkUnits.id, unitIds))
      .for("update");
    const currentById = new Map(currentRows.map((row) => [row.id, row]));
    const attemptRows = await transaction
      .select({
        attributionMode: githubWorkUnitSummaryAttempts.attributionMode,
        debounceUntil: githubWorkUnitSummaryAttempts.debounceUntil,
        outcome: githubWorkUnitSummaryAttempts.outcome,
        outcomeDigest: githubWorkUnitSummaryAttempts.outcomeDigest,
        recipe: githubWorkUnitSummaryAttempts.recipe,
        hasRequestPayload: isNotNull(
          githubWorkUnitSummaryAttempts.requestPayload
        ).mapWith(Boolean),
        revision: githubWorkUnitSummaryAttempts.revision,
        state: githubWorkUnitSummaryAttempts.state,
        summaryInputDigest: githubWorkUnitSummaryAttempts.summaryInputDigest,
        workUnitId: githubWorkUnitSummaryAttempts.workUnitId,
      })
      .from(githubWorkUnitSummaryAttempts)
      .where(inArray(githubWorkUnitSummaryAttempts.workUnitId, unitIds));
    const attemptsByInput = new Map<string, (typeof attemptRows)[number]>(
      attemptRows.map(
        (attempt) =>
          [
            `${attempt.workUnitId}\0${attempt.summaryInputDigest}\0${attempt.recipe}`,
            attempt,
          ] as const
      )
    );
    const acceptedOutcomes = new Map(
      attemptRows.flatMap((attempt) =>
        attempt.recipe === GITHUB_WORK_UNIT_SUMMARY_RECIPE &&
        attempt.state === "accepted" &&
        attempt.outcome !== null
          ? [
              [
                `${attempt.workUnitId}\0${attempt.summaryInputDigest}\0${attempt.outcomeDigest}\0${attempt.attributionMode}`,
                attempt.outcome,
              ] as const,
            ]
          : []
      )
    );
    const acceptedOutcomeFor = (
      workUnitId: string,
      summaryInputDigest: string | null,
      outcomeDigest: string | null,
      attributionMode: string
    ) =>
      summaryInputDigest === null || outcomeDigest === null
        ? null
        : (acceptedOutcomes.get(
            `${workUnitId}\0${summaryInputDigest}\0${outcomeDigest}\0${attributionMode}`
          ) ?? null);
    const initialPageDays = new Set(
      initialPageDaysFrom(snapshot.units, snapshot.issueDays)
    );
    const maximumRevisionByUnit = new Map<string, number>();
    for (const attempt of attemptRows) {
      maximumRevisionByUnit.set(
        attempt.workUnitId,
        Math.max(
          maximumRevisionByUnit.get(attempt.workUnitId) ?? 0,
          attempt.revision
        )
      );
    }
    let failed = 0;
    let queued = 0;
    let set = 0;
    let settled = 0;
    let publicationChanged = false;
    for (const item of evaluations) {
      const current = currentById.get(item.unit.id);
      const evidence = snapshot.summaryEvaluationEvidence.get(
        item.unit.projected.identityKey
      );
      const currentEvaluationDigest =
        current === undefined || evidence === undefined
          ? null
          : summaryEvaluationDigestFrom(item.unit.projected, evidence, {
              description: current.description,
              fullName: current.fullName,
              homepageUrl: current.homepageUrl,
              topics: current.topics ?? [],
            });
      if (
        current === undefined ||
        currentEvaluationDigest !== item.unit.summaryEvaluationDigest ||
        current.summaryEvaluationDigest !== item.unit.summaryEvaluationDigest ||
        current.revision !== item.unit.revision ||
        current.factsDigest !== item.unit.projected.factsDigest ||
        current.membershipDigest !== item.unit.projected.membershipDigest ||
        current.outcomeDigest !== item.unit.projected.outcomeDigest ||
        current.attributionMode !== item.unit.projected.attributionMode
      ) {
        continue;
      }
      const eligibleBuild = item.build?.eligible === true ? item.build : null;
      const nextSummaryInputDigest = eligibleBuild?.summaryInputDigest ?? null;
      const target = snapshot.prunedSummaryTargets.get(
        item.unit.projected.identityKey
      );
      const needsPatches =
        target !== undefined &&
        item.build?.eligible === false &&
        item.build.reason === "patch_unavailable" &&
        item.unit.projected.activityDay >= mutableGitHubDay(now);
      const [updated] = await transaction
        .update(githubWorkUnits)
        .set({
          patchRetryAt: needsPatches ? now : null,
          patchAttempts: 0,
          patchSnapshotId: needsPatches ? target : null,
          summaryEvaluatedDigest: item.unit.summaryEvaluationDigest,
          summaryInputDigest: nextSummaryInputDigest,
        })
        .where(
          and(
            eq(githubWorkUnits.id, current.id),
            eq(githubWorkUnits.revision, current.revision),
            eq(
              githubWorkUnits.summaryEvaluationDigest,
              item.unit.summaryEvaluationDigest
            ),
            eq(githubWorkUnits.membershipDigest, current.membershipDigest),
            eq(githubWorkUnits.attributionMode, current.attributionMode)
          )
        )
        .returning({ id: githubWorkUnits.id });
      if (updated === undefined) {
        continue;
      }
      const previousOutcome = acceptedOutcomeFor(
        current.id,
        current.summaryInputDigest,
        current.outcomeDigest,
        current.attributionMode
      );
      const nextOutcome = acceptedOutcomeFor(
        current.id,
        nextSummaryInputDigest,
        current.outcomeDigest,
        current.attributionMode
      );
      publicationChanged ||=
        previousOutcome !== nextOutcome &&
        initialPageDays.has(item.unit.projected.activityDay);
      settled += 1;
      if (
        eligibleBuild !== null &&
        current.summaryInputDigest !== eligibleBuild.summaryInputDigest
      ) {
        set += 1;
      }
      if (eligibleBuild === null) {
        failed += 1;
        continue;
      }
      const inputKey = `${current.id}\0${eligibleBuild.summaryInputDigest}\0${GITHUB_WORK_UNIT_SUMMARY_RECIPE}`;
      const existingAttempt = attemptsByInput.get(inputKey);
      if (existingAttempt !== undefined) {
        if (
          (existingAttempt.state === "pending" ||
            existingAttempt.state === "retryable") &&
          (!existingAttempt.hasRequestPayload ||
            current.summaryInputDigest !== eligibleBuild.summaryInputDigest)
        ) {
          const debounceUntil = new Date(now.getTime() + SUMMARY_DEBOUNCE_MS);
          await transaction
            .update(githubWorkUnitSummaryAttempts)
            .set({
              debounceUntil:
                existingAttempt.debounceUntil < debounceUntil
                  ? debounceUntil
                  : existingAttempt.debounceUntil,
              requestPayload: eligibleBuild.serializedInput,
            })
            .where(
              and(
                eq(
                  githubWorkUnitSummaryAttempts.workUnitId,
                  existingAttempt.workUnitId
                ),
                eq(
                  githubWorkUnitSummaryAttempts.revision,
                  existingAttempt.revision
                ),
                inArray(githubWorkUnitSummaryAttempts.state, [
                  "pending",
                  "retryable",
                ])
              )
            );
        }
        continue;
      }
      const [frozen] = await transaction
        .select({ day: githubActivitySnapshots.day })
        .from(githubActivitySnapshots)
        .where(
          and(
            eq(
              githubActivitySnapshots.identityKey,
              item.unit.projected.identityKey
            ),
            eq(
              githubActivitySnapshots.outcomeDigest,
              eligibleBuild.outcomeDigest
            ),
            eq(
              githubActivitySnapshots.attributionMode,
              current.attributionMode
            ),
            sql`${githubActivitySnapshots.day} < (clock_timestamp() at time zone 'Asia/Kolkata')::date`
          )
        )
        .limit(1);
      // A new prompt must not buy another evaluation of already frozen work.
      // Existing pinned attempts above may still finish their original input.
      if (frozen !== undefined) {
        continue;
      }
      const revision = (maximumRevisionByUnit.get(current.id) ?? 0) + 1;
      await transaction.insert(githubWorkUnitSummaryAttempts).values({
        identityKey: item.unit.projected.identityKey,
        repositoryId: item.unit.projected.repositoryId,
        attributionMode: item.unit.projected.attributionMode,
        debounceUntil: new Date(now.getTime() + SUMMARY_DEBOUNCE_MS),
        inputTokens: eligibleBuild.inputTokens,
        outcomeDigest: eligibleBuild.outcomeDigest,
        recipe: GITHUB_WORK_UNIT_SUMMARY_RECIPE,
        requestPayload: eligibleBuild.serializedInput,
        revision,
        summaryInputDigest: eligibleBuild.summaryInputDigest,
        workUnitId: current.id,
      });
      maximumRevisionByUnit.set(current.id, revision);
      queued += 1;
    }
    if (publicationChanged) {
      const [head] = await transaction
        .update(githubPublicFeedHead)
        .set({
          feedRevision: sql`${githubPublicFeedHead.feedRevision} + 1`,
          headContentRevision: sql`${githubPublicFeedHead.headContentRevision} + 1`,
          lastPublishedAt: now,
        })
        .where(eq(githubPublicFeedHead.id, true))
        .returning({ id: githubPublicFeedHead.id });
      if (head === undefined) {
        throw new Error("The GitHub public feed head is unavailable.");
      }
    }
    return { failed, publicationChanged, queued, set, settled };
  });
  return result;
};

/**
 * Recomputes affected repositories after a caller has durably changed
 * evidence. It is deliberately not a polling API.
 */
export const refreshGitHubWorkUnitProjection = async (
  now = new Date()
): Promise<GitHubWorkUnitProjectionRefreshResult> => {
  checkedNow(now);
  const { projectionRequestToken, snapshot, swap, scopes } =
    await getDatabase().transaction(
      async (transaction) => {
        await acquireGitHubWorkUnitProjectionLock(transaction);
        const [head] = await transaction
          .select({
            projectionRequestToken: githubPublicFeedHead.projectionRequestToken,
          })
          .from(githubPublicFeedHead)
          .where(eq(githubPublicFeedHead.id, true));
        if (head === undefined) {
          throw new Error("The GitHub public feed head is unavailable.");
        }
        const scopes = await readProjectionScopes(transaction);
        const snapshot = await loadProjectionSnapshot(transaction, {
          repositoryIds: scopes.map(({ id }) => id),
          lockCurrentUnits: true,
          summaryEvaluationLimit: SUMMARY_EVALUATION_LIMIT,
        });
        return {
          projectionRequestToken: head.projectionRequestToken,
          scopes,
          snapshot,
          swap: await swapProjection(transaction, snapshot, now),
        };
      },
      { isolationLevel: "repeatable read" }
    );
  const summaries = await setSummaryInputs(
    snapshot,
    swap.summaryCandidates,
    now
  );
  const publication = await publishGitHubActivitySnapshots(
    scopes.map(({ id }) => id),
    [
      ...new Set([
        ...snapshot.excludedChanges
          .filter(
            (change) =>
              change.reason !== "merged_pr_landing" &&
              change.reason !== "no_current_owner"
          )
          .map((change) => change.repositoryId),
        ...snapshot.input.changes
          .filter(
            (change) =>
              !change.enrichmentComplete || !change.pullRequestCoverageComplete
          )
          .map((change) => change.repositoryId),
      ]),
    ]
  );
  const summaryEvaluationsPending =
    snapshot.summaryEvaluationsPending +
    swap.summaryCandidates.length -
    summaries.settled;
  if (summaryEvaluationsPending > 0 && projectionRequestToken === null) {
    await getDatabase().transaction(
      async (transaction) =>
        await requestGitHubWorkUnitProjection(
          transaction,
          scopes.map(({ id }) => id)
        )
    );
  } else if (projectionRequestToken !== null) {
    await completeGitHubWorkUnitProjectionRequest(
      projectionRequestToken,
      scopes
    );
  }
  return {
    changed: swap.insertedUnits + swap.updatedUnits + swap.deletedUnits > 0,
    deletedUnits: swap.deletedUnits,
    exclusionReasonCounts: snapshot.exclusionReasonCounts,
    feedRevisionChanged:
      swap.feedRevisionChanged ||
      summaries.publicationChanged ||
      publication.changed,
    insertedUnits: swap.insertedUnits,
    orderingRevisionChanged: swap.orderingRevisionChanged,
    summaryAttemptsQueued: summaries.queued,
    summaryEvaluationsPending,
    summaryEvaluationsSettled: summaries.settled,
    summaryInputsFailed: summaries.failed,
    summaryInputsSet: summaries.set,
    updatedUnits: swap.updatedUnits,
  };
};
