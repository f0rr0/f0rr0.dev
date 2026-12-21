import { env } from "@/env";
import { publishCodexStats } from "@/lib/codex/public-stats";
import { publishGitHubActivity } from "@/lib/github-activity-feed";
import { PUBLIC_PAGES_HTTP_TIMEOUT_MS } from "@/lib/github-cron-config";
import type { GITHUB_WORKER_MAX_DURATION_SECONDS } from "@/lib/github-cron-config";
import { reportOperationalError } from "@/lib/operational-error";
import { missingPageSources } from "@/lib/public-page-store";
import { hasBearerSecret } from "@/lib/request-auth";
import { flushPublicPages } from "@/lib/warm-public-pages";

export const maxDuration =
  60 satisfies typeof GITHUB_WORKER_MAX_DURATION_SECONDS;

export async function POST(request: Request) {
  if (!hasBearerSecret(request.headers.get("authorization"), env.CRON_SECRET)) {
    return Response.json({ ok: false }, { status: 401 });
  }
  try {
    const deadline = Date.now() + PUBLIC_PAGES_HTTP_TIMEOUT_MS - 1000;
    if (env.VERCEL_ENV === "production") {
      const due = await missingPageSources();
      if (!due.urgent) {
        const prepareBy = deadline - 15_000;
        await Promise.all([
          due.github ? publishGitHubActivity(prepareBy) : undefined,
          due.codex ? publishCodexStats(prepareBy) : undefined,
        ]);
      }
    }
    const claimed = await flushPublicPages(deadline);
    return Response.json({ ok: true, claimed });
  } catch (error) {
    const errorName = reportOperationalError("public_pages", error);
    return Response.json({ error: errorName, ok: false }, { status: 503 });
  }
}
