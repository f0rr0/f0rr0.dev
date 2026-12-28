import { and, asc, eq, isNotNull, sql } from "drizzle-orm";

import { getDatabase } from "@/db/client";
import {
  githubCommits as commits,
  githubPullRequests as prs,
  githubRepositories as repositories,
  githubWorkUnitMemberships as members,
  githubWorkUnits as units,
} from "@/db/schema";
import { mutableGitHubDay } from "@/lib/github-activity-snapshots";
import { githubActivityRetryAt } from "@/lib/github-activity-worker-core";
import { githubWorkUnitFileFactsFrom } from "@/lib/github-change-evidence";
import type { GitHubFileChangeEvidence } from "@/lib/github-change-evidence";
import { trackedGitHubAccountFrom } from "@/lib/github-commits-core";
import type { TrackedGitHubAccount } from "@/lib/github-commits-core";
import {
  acquireGitHubWorkUnitProjectionLock,
  requestGitHubWorkUnitProjection,
} from "@/lib/github-work-unit-projection-state";
import { patchDue } from "@/lib/github-worker-eligibility";

type Transaction = Parameters<
  Parameters<ReturnType<typeof getDatabase>["transaction"]>[0]
>[0];

const nextCommit = async (tx: Transaction, id: string) => {
  const [row] = await tx
    .select({
      author: commits.author,
      committedAt: commits.committedAt,
      message: commits.message,
      repository: repositories.fullName,
      repositoryId: commits.repositoryId,
      sha: commits.sha,
    })
    .from(members)
    .innerJoin(
      commits,
      and(
        eq(commits.repositoryId, members.logicalRepositoryId),
        eq(commits.sha, members.logicalSha)
      )
    )
    .innerJoin(repositories, eq(repositories.id, commits.repositoryId))
    .where(
      and(eq(members.workUnitId, id), isNotNull(commits.fileFactsPrunedAt))
    )
    .orderBy(asc(members.position))
    .limit(1);
  if (row === undefined) {
    return null;
  }
  const author = trackedGitHubAccountFrom(row.author);
  return author === null
    ? null
    : {
        kind: "commit" as const,
        ...row,
        author,
        committedAt: row.committedAt.toISOString(),
      };
};

const pullRequest = async (tx: Transaction, snapshotId: string) => {
  const [row] = await tx
    .select({
      account: prs.account,
      number: prs.number,
      baseSha: prs.baseSha,
      headSha: prs.headSha,
      expectedChangedFiles: prs.changedFiles,
      repository: repositories.fullName,
      repositoryId: prs.repositoryId,
    })
    .from(prs)
    .innerJoin(repositories, eq(repositories.id, prs.repositoryId))
    .where(
      and(eq(prs.snapshotId, snapshotId), isNotNull(prs.fileFactsPrunedAt))
    );
  if (row === undefined) {
    return null;
  }
  const account = trackedGitHubAccountFrom(row.account);
  const { baseSha, headSha, expectedChangedFiles } = row;
  return account !== null &&
    baseSha !== null &&
    headSha !== null &&
    expectedChangedFiles !== null
    ? {
        ...row,
        account,
        baseSha,
        headSha,
        expectedChangedFiles,
        snapshotId,
        kind: "pr" as const,
      }
    : null;
};

const clear = { patchRetryAt: null, patchSnapshotId: null, patchAttempts: 0 };

// Keep enrichment and attribution complete while recovering one immutable
// input. The lease and evaluation digest fence late or superseded responses.
export const claimGitHubPatch = async (
  accounts: readonly TrackedGitHubAccount[],
  maxAttempts: number,
  now = new Date()
) =>
  await getDatabase().transaction(async (tx) => {
    const [unit] = await tx
      .select({
        id: units.id,
        repositoryId: units.repositoryId,
        digest: units.summaryEvaluationDigest,
        day: units.activityDay,
        attempts: units.patchAttempts,
        snapshotId: units.patchSnapshotId,
      })
      .from(units)
      .where(patchDue(now))
      .orderBy(asc(units.patchRetryAt))
      .limit(1)
      .for("update", { skipLocked: true });
    if (unit === undefined) {
      return null;
    }
    const target =
      unit.snapshotId === null
        ? await nextCommit(tx, unit.id)
        : await pullRequest(tx, unit.snapshotId);
    if (
      unit.digest === null ||
      unit.day < mutableGitHubDay(now) ||
      unit.attempts >= maxAttempts ||
      target === null
    ) {
      await tx.update(units).set(clear).where(eq(units.id, unit.id));
      return null;
    }
    const enabled = accounts.includes(
      target.kind === "commit" ? target.author : target.account
    );
    const lease = new Date(now.getTime() + 5 * 60_000);
    const attempt = unit.attempts + 1;
    await tx
      .update(units)
      .set(
        enabled
          ? { patchRetryAt: lease, patchAttempts: attempt }
          : { patchRetryAt: githubActivityRetryAt(1, now) }
      )
      .where(eq(units.id, unit.id));
    return enabled
      ? {
          id: unit.id,
          repositoryId: unit.repositoryId,
          digest: unit.digest,
          target,
          lease,
          attempt,
          maxAttempts,
        }
      : null;
  });

type Claim = NonNullable<Awaited<ReturnType<typeof claimGitHubPatch>>>;

const ownsLease = (claim: Claim) =>
  and(
    eq(units.id, claim.id),
    eq(units.patchRetryAt, claim.lease),
    eq(units.patchAttempts, claim.attempt),
    eq(units.summaryEvaluatedDigest, claim.digest),
    eq(units.summaryEvaluationDigest, claim.digest)
  );

export const deferGitHubPatch = async (claim: Claim, retryAt: Date | null) => {
  await getDatabase()
    .update(units)
    .set(
      claim.attempt >= claim.maxAttempts
        ? clear
        : {
            patchRetryAt: githubActivityRetryAt(
              claim.attempt,
              new Date(),
              retryAt
            ),
          }
    )
    .where(ownsLease(claim));
};

export const restoreGitHubPatch = async (
  claim: Claim,
  files: readonly GitHubFileChangeEvidence[]
) => {
  const fileFacts = githubWorkUnitFileFactsFrom(files);
  const digest = sql`encode(sha256(jsonb_send(${JSON.stringify(fileFacts)}::jsonb)), 'hex')`;
  await getDatabase().transaction(async (tx) => {
    await acquireGitHubWorkUnitProjectionLock(tx);
    const [current] = await tx
      .select({ id: units.id })
      .from(units)
      .where(ownsLease(claim))
      .for("update");
    if (current === undefined) {
      return;
    }
    const { target } = claim;
    const values = { fileFacts, fileFactsPrunedAt: null };
    const updated =
      target.kind === "commit"
        ? await tx
            .update(commits)
            .set(values)
            .where(
              and(
                eq(commits.repositoryId, target.repositoryId),
                eq(commits.sha, target.sha),
                isNotNull(commits.fileFactsPrunedAt),
                eq(commits.fileFactsDigest, digest)
              )
            )
            .returning({ id: commits.sha })
        : await tx
            .update(prs)
            .set(values)
            .where(
              and(
                eq(prs.snapshotId, target.snapshotId),
                isNotNull(prs.fileFactsPrunedAt),
                eq(prs.fileFactsDigest, digest)
              )
            )
            .returning({ id: prs.nodeId });
    // A changed provider response must never replace verified evidence.
    if (!updated.length) {
      await tx.update(units).set(clear).where(eq(units.id, claim.id));
      return;
    }
    const more =
      target.kind === "commit" && (await nextCommit(tx, claim.id)) !== null;
    await tx
      .update(units)
      .set(
        more
          ? { patchRetryAt: new Date(), patchAttempts: 0 }
          : { ...clear, summaryEvaluatedDigest: null }
      )
      .where(eq(units.id, claim.id));
    if (!more) {
      await requestGitHubWorkUnitProjection(tx, [claim.repositoryId]);
    }
  });
};
