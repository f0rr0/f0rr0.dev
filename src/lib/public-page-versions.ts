import { createHash } from "node:crypto";

import type { TokenDetails } from "@/lib/codex/analytics";
import type { PublicCodexStats } from "@/lib/codex/stats";
import { getVisibleGitHubActivityDays } from "@/lib/github-activity-feed-core";
import type { PublicGitHubActivityPage } from "@/lib/github-activity-types";

export const PUBLIC_PATHS = ["/", "/work", "/tokens"] as const;
export type PublicPath = (typeof PUBLIC_PATHS)[number];
export const VISIBILITY_REVISION_KEY = "github-visibility-revision-v1";

// Source fetch times order merges but are never displayed.
const digest = (content: unknown) =>
  createHash("sha256")
    .update(
      JSON.stringify(content, (name, value: unknown) =>
        name === "fetchedAt" ? undefined : value
      )
    )
    .digest("hex");

export const activityVersion = (
  page: PublicGitHubActivityPage,
  today: string,
  preview: boolean
) =>
  digest([
    today,
    getVisibleGitHubActivityDays(page.days, today, preview),
    preview ? null : [page.orderingRevision, page.nextCursor],
  ]);

export const tokenPreviewVersion = ({ totals, activity }: PublicCodexStats) =>
  digest([
    totals.lifetimeTokens,
    totals.todayTokens,
    totals.last7Days,
    totals.last30Days,
    activity,
  ]);

export const tokenDetailsVersion = (page: {
  stats: PublicCodexStats | null;
  weekDetails: TokenDetails | null;
  details: TokenDetails | null;
  historyDetails: TokenDetails | null;
}) => digest(page);
