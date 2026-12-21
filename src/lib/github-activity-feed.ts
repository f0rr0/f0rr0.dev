import "server-only";
import type { GitHubActivityCursor } from "@/lib/github-activity-cursor";
import {
  PUBLIC_GITHUB_ACTIVITY_DAY_PAGE_SIZE,
  readPublicGitHubActivityHead,
  readPublicGitHubActivityPage,
} from "@/lib/github-activity-store";
import type { PublicGitHubActivityPage } from "@/lib/github-activity-types";
import { reportOperationalError } from "@/lib/operational-error";
import {
  activityVersion,
  VISIBILITY_REVISION_KEY,
} from "@/lib/public-page-versions";
import { readPublicSnapshot } from "@/lib/public-snapshot";
import { readRuntimeCache, writeRuntimeCache } from "@/lib/runtime-cache";
import { getRequestDay } from "@/lib/server-time";
import { preparePageRefresh } from "@/lib/warm-public-pages";

const FALLBACK_KEY = "public-github-activity-fallback-v3";
const contentKey = (
  page: Pick<PublicGitHubActivityPage, "head" | "orderingRevision">
) =>
  JSON.stringify([
    "public-github-activity-v3",
    page.head.feedRevision,
    page.orderingRevision,
  ]);

export const getInitialGitHubActivity = async () => {
  let ready: PublicGitHubActivityPage | null = null;
  const fallbackRead = (async () => {
    ready = await readRuntimeCache<PublicGitHubActivityPage>(FALLBACK_KEY);
    return ready;
  })();
  let cacheWrites: Promise<unknown> | undefined;
  let bodyRead: Promise<PublicGitHubActivityPage> | undefined;
  const readBody = async () =>
    await (bodyRead ??= readPublicGitHubActivityPage(
      null,
      PUBLIC_GITHUB_ACTIVITY_DAY_PAGE_SIZE
    ));
  let observedFeed: string | undefined;
  const healthyRead = (async () => {
    const live = await readPublicGitHubActivityHead();
    observedFeed = live.head.feedRevision;
    // A fast fallback hit avoids unpacking the same page twice. A slow
    // fallback must never serialize two cache timeouts on navigation.
    const current = (value: PublicGitHubActivityPage | null) =>
      value?.head.feedRevision === live.head.feedRevision &&
      value.orderingRevision === live.orderingRevision;
    const [versioned, fallback] = await Promise.all([
      current(ready)
        ? null
        : readRuntimeCache<PublicGitHubActivityPage>(contentKey(live)),
      fallbackRead,
    ]);
    const cached = current(fallback) ? fallback : versioned;
    const snapshot = cached ?? (await readBody());
    const page =
      snapshot.head.feedRevision === live.head.feedRevision &&
      snapshot.orderingRevision === live.orderingRevision &&
      BigInt(live.head.revision) >= BigInt(snapshot.head.revision)
        ? { ...snapshot, head: live.head }
        : snapshot;
    cacheWrites = Promise.all([
      cached === null
        ? writeRuntimeCache(contentKey(snapshot), snapshot, 3600)
        : undefined,
      fallback?.head.feedRevision === page.head.feedRevision &&
      fallback.head.revision === page.head.revision &&
      fallback.orderingRevision === page.orderingRevision
        ? undefined
        : writeRuntimeCache(FALLBACK_KEY, page),
    ]);
    return page;
  })();
  try {
    const page = await readPublicSnapshot(async () => await healthyRead);
    // Optional persistence must not turn a fresh, masked page into an old fallback.
    await cacheWrites;
    return page;
  } catch (error) {
    reportOperationalError("github_activity_initial", error);
    const [fallback, visibility] = await Promise.all([
      fallbackRead,
      readRuntimeCache<string>(VISIBILITY_REVISION_KEY),
    ]);
    const currentEnough = (page: PublicGitHubActivityPage) =>
      BigInt(page.head.feedRevision) >= BigInt(observedFeed ?? "0") &&
      BigInt(page.head.feedRevision) >= BigInt(visibility ?? "0");
    if (fallback !== null && currentEnough(fallback)) {
      return fallback;
    }
    // A timeout leaves the original read running. Reuse it instead of downloading
    // the page again. If metadata failed, one direct page read can still succeed.
    try {
      const page = await healthyRead;
      await cacheWrites;
      return currentEnough(page) ? page : null;
    } catch {
      try {
        const page = await readBody();
        if (!currentEnough(page)) {
          return null;
        }
        await writeRuntimeCache(FALLBACK_KEY, page);
        return page;
      } catch {
        return null;
      }
    }
  }
};

export const getGitHubActivityPage = async (cursor: GitHubActivityCursor) =>
  await readPublicGitHubActivityPage(
    cursor,
    PUBLIC_GITHUB_ACTIVITY_DAY_PAGE_SIZE
  );

export const getGitHubActivityHead = async () =>
  await readPublicGitHubActivityHead();

export const publishGitHubActivity = async (deadlineAt: number) => {
  await preparePageRefresh(
    "github",
    async () => {
      const page = await getInitialGitHubActivity();
      if (page === null) {
        return null;
      }
      const today = getRequestDay();
      return {
        revision: page.head.feedRevision,
        stamps: {
          githubDay: today,
          githubOrder: page.orderingRevision,
          githubHead: page.head.revision,
        },
        versions: {
          "/": activityVersion(page, today, true),
          "/work": activityVersion(page, today, false),
        },
      };
    },
    deadlineAt
  );
};
