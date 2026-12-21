export const GITHUB_EVENTS_CRON_JOB = {
  name: "github-events-every-five-minutes",
  schedule: "*/5 * * * *",
} as const;

export const GITHUB_WORKER_CRON_JOB = {
  name: "github-activity-worker-every-five-minutes",
  // All workers publish dirty repositories after ingestion.
  schedule: "2-57/5 * * * *",
} as const;

export const GITHUB_SUMMARY_CRON_JOB = {
  name: "github-summary-worker-every-three-minutes",
  schedule: "*/3 * * * *",
} as const;

export const GITHUB_SUMMARY_REQUEST_BUDGET = {
  daily: 100,
  monthly: 3000,
} as const;

export const GITHUB_HEAD_REFS_CRON_JOB = {
  name: "github-head-refs-every-fifteen-minutes",
  schedule: "4,19,34,49 * * * *",
} as const;

export const GITHUB_REF_REPOSITORY_BATCH_SIZE = 8;
export const GITHUB_ROUTINE_MAX_DURATION_SECONDS = 15 as const;
export const GITHUB_CRON_EXECUTION_DURATION_MS =
  GITHUB_ROUTINE_MAX_DURATION_SECONDS * 1000;
// The daily inventory and the ref scan each get at most one routine budget.
// Leave the final two seconds for finishing the lease and returning to pg_net.
const GITHUB_REFS_MAX_DURATION_SECONDS = 30;
export const GITHUB_REFS_HTTP_TIMEOUT_MS =
  GITHUB_REFS_MAX_DURATION_SECONDS * 1000;
export const GITHUB_REFS_EXECUTION_DURATION_MS =
  GITHUB_REFS_HTTP_TIMEOUT_MS - 2000;
// Next groups compatible routes into the same Vercel function. Share the
// platform ceiling across scheduled work while keeping each request's own
// execution deadline and pg_net timeout independent.
export const GITHUB_WORKER_MAX_DURATION_SECONDS = 60 as const;
export const PUBLIC_PAGES_HTTP_TIMEOUT_MS = 30_000;
// Leave time for snapshot publication and bounded page warming.
export const GITHUB_WORKER_EXECUTION_DURATION_MS = 50 * 1000;
export const GITHUB_WORKER_HTTP_TIMEOUT_MS =
  GITHUB_WORKER_MAX_DURATION_SECONDS * 1000;

export const githubRefRepositoryLimitFrom = (value: string | null) => {
  if (value === null) {
    return GITHUB_REF_REPOSITORY_BATCH_SIZE;
  }
  return /^[1-8]$/.test(value) ? Number(value) : null;
};

export const githubCronStatusFromFailedAccounts = (
  failedAccounts: readonly unknown[]
): 200 | 503 => (failedAccounts.length === 0 ? 200 : 503);
