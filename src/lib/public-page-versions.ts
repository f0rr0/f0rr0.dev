import { createHash } from "node:crypto";

import { tokenPreferences } from "@/content/tokens";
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

// Keep the full provider data for future queries, but only invalidate for
// values used by the chart, highlights, limits and displayed breakdowns.
const visibleTools = (tools: TokenDetails["plugins"]) =>
  tools && [
    tools.total,
    tools.distinct,
    tools.rows.slice(0, tokenPreferences.rankingLimit),
  ];

const visibleBreakdowns = (details: TokenDetails | null) =>
  details && [
    details.accountCount,
    details.delegation?.accounts,
    details.activity?.composition,
    details.activity?.cacheHit,
    details.models?.rows,
    visibleTools(details.plugins),
    visibleTools(details.skills),
  ];

export const tokenDetailsVersion = ({
  stats,
  weekDetails,
  details,
  historyDetails,
}: {
  stats: PublicCodexStats | null;
  weekDetails: TokenDetails | null;
  details: TokenDetails | null;
  historyDetails: TokenDetails | null;
}) =>
  digest([
    stats && [
      stats.reportingDay,
      stats.history,
      stats.activity,
      stats.limits,
      stats.totals.longestRunningTurnSec,
      stats.totals.totalSkillsUsed,
      stats.totals.totalThreads,
      stats.highlights.currentStreakDays,
      stats.highlights.longestStreakDays,
      {
        ...stats.insights,
        topTools: stats.insights.topTools.map(
          ({ kind, name, logoUrl, logoUrlDark }) => [
            kind,
            name,
            logoUrl,
            logoUrlDark,
          ]
        ),
      },
    ],
    ...[weekDetails, details, historyDetails].map(visibleBreakdowns),
  ]);
