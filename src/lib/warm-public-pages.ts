import { revalidatePath } from "next/cache";
import { after } from "next/server";

import { getDatabase } from "@/db/client";
import { env } from "@/env";
import { reportOperationalError } from "@/lib/operational-error";
import {
  claimPages,
  finishPage,
  requestPageRefresh,
} from "@/lib/public-page-store";
import type { PageRefresh, Source, PageStamps } from "@/lib/public-page-store";
import {
  PUBLIC_PATHS,
  VISIBILITY_REVISION_KEY,
} from "@/lib/public-page-versions";
import type { PublicPath } from "@/lib/public-page-versions";
import { readPublicSnapshot } from "@/lib/public-snapshot";
import { writeRuntimeCache } from "@/lib/runtime-cache";
import { CANONICAL_SITE_URL } from "@/lib/site-url";

type Versions = Partial<Record<PublicPath, string>>;

export const preparePageRefresh = async (
  source: Source,
  readVersions: () => Promise<{
    versions: Versions;
    revision: string;
    stamps?: PageStamps;
  } | null>,
  deadlineAt: number
) => {
  const timeoutMs = deadlineAt - Date.now() - 1000;
  if (timeoutMs <= 0 || env.VERCEL_ENV !== "production") {
    return;
  }
  try {
    const snapshot = await readPublicSnapshot(readVersions, timeoutMs);
    if (snapshot !== null) {
      await requestPageRefresh(
        source,
        snapshot.versions,
        snapshot.revision,
        snapshot.stamps
      );
    }
  } catch (error) {
    // Successful ingestion must survive a failed warm. The next sync or
    // next publication slot retries, and timed ISR remains available.
    reportOperationalError("public_page_prepare", error);
  }
};

const matches = (html: string, { versions }: PageRefresh) => {
  const revision = /data-feed-revision="(\d+)"/u.exec(html)?.[1];
  if (
    versions.visibility !== undefined &&
    (revision === undefined || BigInt(revision) < BigInt(versions.visibility))
  ) {
    return false;
  }
  return (["github", "codex"] as const).every((source) => {
    const expected = versions[source];
    return (
      expected === undefined ||
      html.includes(`data-${source}-version="${expected}"`)
    );
  });
};

export const warmPublicPage = async (
  claim: PageRefresh,
  deadlineAt: number,
  verifyOnly = false
) => {
  const timeoutMs = Math.min(10_000, deadlineAt - Date.now());
  if (env.VERCEL_ENV !== "production" || timeoutMs <= 0) {
    return false;
  }
  try {
    if (!PUBLIC_PATHS.includes(claim.path)) {
      throw new Error("Unexpected refresh path");
    }
    const response = await fetch(new URL(claim.path, CANONICAL_SITE_URL), {
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok || !matches(await response.text(), claim)) {
      if (verifyOnly) {
        return false;
      }
      throw new Error("Page did not return the requested version");
    }
    return true;
  } catch (error) {
    reportOperationalError("public_page_warm", error);
    return false;
  }
};

export const flushPublicPages = async (deadlineAt: number) => {
  if (env.VERCEL_ENV !== "production") {
    return 0;
  }
  const { rows } = await getDatabase().execute<
    PageRefresh & Record<string, unknown>
  >(claimPages());
  if (rows.length === 0) {
    return 0;
  }
  const visibility = rows.find((row) => row.urgent)?.versions.visibility;
  if (visibility !== undefined) {
    await writeRuntimeCache(VISIBILITY_REVISION_KEY, visibility);
  }
  // A new build may already contain the queued data. Check its canonical
  // HTML once before invalidating. Visibility revocations always go first.
  const unverified = await Promise.all(
    rows.map(async (row) => {
      if (
        visibility === undefined &&
        !row.urgent &&
        row.versions.verifyAfter !== undefined &&
        Date.parse(row.versions.verifyAfter) <= Date.now() &&
        (await warmPublicPage(row, deadlineAt, true))
      ) {
        await getDatabase().execute(finishPage(row, true));
        return null;
      }
      return row;
    })
  );
  const changed = unverified.filter((row) => row !== null);
  for (const row of changed) {
    revalidatePath(row.path);
  }
  // Next applies route-handler invalidations after the response. A failed
  // request or an abandoned lease leaves the latest version pending.
  after(async () => {
    await Promise.all(
      changed.map(async (row) => {
        const success = await warmPublicPage(row, deadlineAt);
        await getDatabase().execute(finishPage(row, success));
      })
    );
  });
  return rows.length;
};
