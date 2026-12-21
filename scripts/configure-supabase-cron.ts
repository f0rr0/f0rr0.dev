import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { Client } from "pg";

import {
  administrationDatabaseUrl,
  postgresConnectionOptions,
} from "../src/db/connection";
import {
  githubWorkUnitSummaryAttempts,
  githubWorkUnits,
} from "../src/db/schema";
import { env } from "../src/env";
import { githubTokensFrom } from "../src/lib/github-accounts";
import {
  GITHUB_CRON_EXECUTION_DURATION_MS,
  GITHUB_EVENTS_CRON_JOB,
  GITHUB_HEAD_REFS_CRON_JOB,
  GITHUB_REF_REPOSITORY_BATCH_SIZE,
  GITHUB_REFS_HTTP_TIMEOUT_MS,
  PUBLIC_PAGES_HTTP_TIMEOUT_MS,
  GITHUB_SUMMARY_CRON_JOB,
  GITHUB_WORKER_HTTP_TIMEOUT_MS,
  GITHUB_WORKER_CRON_JOB,
} from "../src/lib/github-cron-config";
import {
  claimableSummaryAt,
  summaryCapacityAt,
} from "../src/lib/github-summary-eligibility";
import {
  eventsDispatchCondition,
  workerDispatchCondition,
} from "../src/lib/github-worker-dispatch";
import { pageDispatchCondition } from "../src/lib/public-page-store";
import { productionSiteOrigin } from "../src/lib/site-url";
import { shouldApplyProductionMigrations } from "./migrate-production-database";

const SECRET_DESCRIPTION = "Vercel cron configuration";
const SECRET_NAME = "github_sync_bearer_secret";
const URL_NAME = "github_sync_url";
const HEAD_REFS_URL_NAME = "github_head_refs_url";
const SUMMARY_URL_NAME = "github_summary_url";
const PAGES_URL_NAME = "public_pages_url";
const WORKER_URL_NAME = "github_worker_url";
const CODEX_STATS_URL_NAME = "codex_stats_url";
const CODEX_STATS_JOB_NAME = "codex-stats-every-fifteen-minutes";
const LEGACY_SUMMARY_JOB_NAME = "github-summary-worker-every-five-minutes";
const LEGACY_JOB_NAME = "github-sync-every-three-hours";
const LEGACY_REFS_JOB_NAME = "github-refs-every-fifteen-minutes";
const LEGACY_TAG_REFS_JOB_NAME = "github-tag-refs-every-fifteen-minutes";
// Keep the historical lock key so overlapping old/new deployments still coordinate.
const CRON_CONFIGURATION_LOCK_NAME = "f0rr0.dev:supabase-cron";

type SupabaseCronEnvironment = Pick<
  typeof env,
  | "CRON_SECRET"
  | "GITHUB_TOKENS"
  | "OPENAI_API_KEY"
  | "DATABASE_URL_UNPOOLED"
  | "VERCEL"
  | "VERCEL_ENV"
  | "VERCEL_PROJECT_PRODUCTION_URL"
>;

const requiredEnvironmentValue = (
  name: string,
  configured: string | undefined
) => {
  const value = configured?.trim();
  if (value === undefined || value.length === 0) {
    throw new Error(`${name} is not configured.`);
  }
  return value;
};

export const supabaseCronUrlsFrom = (configuredSiteUrl: string) => {
  const siteUrl = new URL(configuredSiteUrl);
  if (siteUrl.protocol !== "https:") {
    throw new Error(
      "The Supabase cron target must use HTTPS so it can reach Vercel."
    );
  }
  const events = new URL("/api/cron/github-sync", siteUrl).toString();
  const headRefs = new URL("/api/cron/github-refs", siteUrl);
  headRefs.searchParams.set(
    "repositories",
    String(GITHUB_REF_REPOSITORY_BATCH_SIZE)
  );
  return {
    codexStats: new URL("/api/cron/codex-stats", siteUrl).toString(),
    pages: new URL("/api/cron/public-pages", siteUrl).toString(),
    events,
    headRefs: headRefs.toString(),
    summary: new URL("/api/cron/github-summary", siteUrl).toString(),
    worker: new URL("/api/cron/github-worker", siteUrl).toString(),
  };
};

export const supabaseCronSiteUrlFrom = (environment: SupabaseCronEnvironment) =>
  productionSiteOrigin(environment.VERCEL_PROJECT_PRODUCTION_URL);

const upsertVaultSecret = async (
  client: Client,
  input: { name: string; value: string }
) => {
  const {
    rows: [existing],
  } = await client.query<{ id: string }>(
    "select id::text from vault.secrets where name = $1 limit 1",
    [input.name]
  );
  await (existing === undefined
    ? client.query("select vault.create_secret($1, $2, $3)", [
        input.value,
        input.name,
        SECRET_DESCRIPTION,
      ])
    : client.query("select vault.update_secret($1::uuid, $2, $3, $4)", [
        existing.id,
        input.value,
        input.name,
        SECRET_DESCRIPTION,
      ]));
};

// pg_cron stores a standalone command. Only inline application constants,
// leaving the clock and usage counters to be read at each scheduled run.
export const summaryDispatchCondition = (now: SQL = sql`now()`) => {
  const condition = sql`
    exists (
      select 1 from public.${githubWorkUnitSummaryAttempts}
      where state = 'processing' and lease_until <= ${now}
    ) or exists (
      select 1 from (${summaryCapacityAt(now)}) capacity
      cross join public.${githubWorkUnitSummaryAttempts}
      left join public.${githubWorkUnits}
        on ${githubWorkUnitSummaryAttempts.workUnitId} = ${githubWorkUnits.id}
      where capacity.available and ${claimableSummaryAt(now, sql`capacity.historical`)}
    )`;
  return condition;
};

const dispatchCondition = (urlSecretName: string) => {
  switch (urlSecretName) {
    case URL_NAME: {
      return eventsDispatchCondition();
    }
    case WORKER_URL_NAME: {
      return workerDispatchCondition();
    }
    case SUMMARY_URL_NAME: {
      return summaryDispatchCondition();
    }
    case PAGES_URL_NAME: {
      return pageDispatchCondition();
    }
    default: {
      return sql`true`;
    }
  }
};

const cronHttpPostCommand = (
  urlSecretName: string,
  timeoutMilliseconds = GITHUB_CRON_EXECUTION_DURATION_MS
) => `
  select net.http_post(
    url := (
      select decrypted_secret
      from vault.decrypted_secrets
      where name = '${urlSecretName}'
    ),
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'Authorization', 'Bearer ' || (
        select decrypted_secret
        from vault.decrypted_secrets
        where name = '${SECRET_NAME}'
      )
    ),
    body := jsonb_build_object('source', 'supabase-cron'),
    timeout_milliseconds := ${String(timeoutMilliseconds)}
  ) as request_id
  where ${new PgDialect().sqlToQuery(dispatchCondition(urlSecretName).inlineParams()).sql}
`;

export const supabaseCronJobsFrom = (
  environment: SupabaseCronEnvironment,
  codexEnabled: boolean
) => {
  const githubEnabled =
    Object.keys(githubTokensFrom(environment.GITHUB_TOKENS)).length > 0;
  const urls = supabaseCronUrlsFrom(supabaseCronSiteUrlFrom(environment));
  return [
    {
      ...GITHUB_EVENTS_CRON_JOB,
      urlName: URL_NAME,
      url: urls.events,
      timeout: GITHUB_CRON_EXECUTION_DURATION_MS,
      enabled: githubEnabled,
    },
    {
      ...GITHUB_HEAD_REFS_CRON_JOB,
      urlName: HEAD_REFS_URL_NAME,
      url: urls.headRefs,
      timeout: GITHUB_REFS_HTTP_TIMEOUT_MS,
      enabled: githubEnabled,
    },
    {
      ...GITHUB_WORKER_CRON_JOB,
      urlName: WORKER_URL_NAME,
      url: urls.worker,
      timeout: GITHUB_WORKER_HTTP_TIMEOUT_MS,
      enabled: true,
    },
    {
      ...GITHUB_SUMMARY_CRON_JOB,
      urlName: SUMMARY_URL_NAME,
      url: urls.summary,
      timeout: GITHUB_WORKER_HTTP_TIMEOUT_MS,
      enabled: Boolean(environment.OPENAI_API_KEY?.trim()),
    },
    {
      name: "public-page-refresh",
      schedule: "* * * * *",
      urlName: PAGES_URL_NAME,
      url: urls.pages,
      timeout: PUBLIC_PAGES_HTTP_TIMEOUT_MS,
      enabled: true,
    },
    {
      name: CODEX_STATS_JOB_NAME,
      schedule: "7,22,37,52 * * * *",
      urlName: CODEX_STATS_URL_NAME,
      url: urls.codexStats,
      timeout: GITHUB_WORKER_HTTP_TIMEOUT_MS,
      enabled: codexEnabled,
    },
  ];
};

export const shouldConfigureSupabaseCronForProduction = (
  environment: SupabaseCronEnvironment
) => shouldApplyProductionMigrations(environment);

export const configureSupabaseCron = async (
  environment: SupabaseCronEnvironment = env
) => {
  const databaseUrl = administrationDatabaseUrl(environment);
  const cronSecret = requiredEnvironmentValue(
    "CRON_SECRET",
    environment.CRON_SECRET
  );
  if (cronSecret.length < 32) {
    throw new Error("CRON_SECRET must contain at least 32 characters.");
  }
  // Validate configuration before opening a connection.
  supabaseCronJobsFrom(environment, false);
  const client = new Client({
    ...postgresConnectionOptions(databaseUrl),
    connectionTimeoutMillis: 10_000,
  });
  try {
    await client.connect();
    await client.query("begin");
    await client.query(
      "select pg_advisory_xact_lock(hashtextextended($1, 0))",
      [CRON_CONFIGURATION_LOCK_NAME]
    );
    await client.query("create schema if not exists extensions");
    await client.query("create schema if not exists vault");
    await client.query("create extension if not exists pg_cron");
    await client.query(
      "create extension if not exists pg_net with schema extensions"
    );
    await client.query(
      "create extension if not exists supabase_vault with schema vault"
    );
    const {
      rows: [codex],
    } = await client.query<{ enabled: boolean }>(
      "select exists(select 1 from codex_accounts where enabled) as enabled"
    );
    const configuredJobs = supabaseCronJobsFrom(
      environment,
      codex?.enabled ?? false
    );
    await upsertVaultSecret(client, { name: SECRET_NAME, value: cronSecret });
    await client.query(
      "select cron.unschedule(jobid) from cron.job where jobname = any($1::text[])",
      [
        [
          "github-activity-publication-hourly",
          LEGACY_JOB_NAME,
          LEGACY_REFS_JOB_NAME,
          LEGACY_TAG_REFS_JOB_NAME,
          LEGACY_SUMMARY_JOB_NAME,
          ...configuredJobs.map(({ name }) => name),
        ],
      ]
    );
    const enabledJobs = configuredJobs.filter((job) => job.enabled);
    for (const job of enabledJobs) {
      await upsertVaultSecret(client, { name: job.urlName, value: job.url });
      await client.query("select cron.schedule($1, $2, $3)", [
        job.name,
        job.schedule,
        cronHttpPostCommand(job.urlName, job.timeout),
      ]);
    }
    await client.query("select cron.schedule($1, $2, $3)", [
      "activity-history-retention",
      "23 3 * * *",
      "select public.cleanup_activity_history()",
    ]);
    // Build-time data can predate production promotion. Verify after alias
    // assignment, including deployments with no new source revision.
    if (shouldConfigureSupabaseCronForProduction(environment)) {
      await client.query(`update public.public_page_refreshes set versions =
        versions || jsonb_build_object('verifyAfter',now() + interval '2 minutes')`);
    }
    await client.query("commit");
    process.stdout.write(
      `Configured ${String(enabledJobs.length + 1)} Supabase cron jobs.\n`
    );
  } catch (error) {
    await client.query("rollback").catch(() => {
      // Preserve the original failure if the connection cannot roll back.
    });
    throw error;
  } finally {
    await client.end();
  }
};

export const configureProductionSupabaseCron = async (
  environment: SupabaseCronEnvironment = env
) => {
  if (!shouldConfigureSupabaseCronForProduction(environment)) {
    process.stdout.write("Skipping production Supabase cron configuration.\n");
    return false;
  }
  await configureSupabaseCron(environment);
  return true;
};

if (import.meta.main) {
  try {
    const arguments_ = process.argv.slice(2);
    if (
      arguments_.length > 1 ||
      (arguments_.length === 1 && arguments_[0] !== "--production-build")
    ) {
      throw new TypeError("The Supabase cron arguments are invalid.");
    }
    await (arguments_[0] === "--production-build"
      ? configureProductionSupabaseCron()
      : configureSupabaseCron());
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    process.stderr.write(`Supabase cron configuration failed: ${message}\n`);
    process.exitCode = 1;
  }
}
