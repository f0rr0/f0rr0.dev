import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import assert from "node:assert/strict";

import { PGlite } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pglite";

import * as database from "../src/db/client";
import { githubPushObservations, githubRepositoryRefs } from "../src/db/schema";
import {
  claimGitHubPushObservations,
  checkpointGitHubPushHistory,
  completeGitHubPushObservation,
} from "../src/lib/github-activity-worker-store";
import { githubWorkUnitFileFactsFrom } from "../src/lib/github-change-evidence";
import { TRACKED_GITHUB_ACCOUNTS } from "../src/lib/github-commits-core";
import {
  advanceUnchangedGitHubHeads,
  beginGitHubEventPoll,
  persistAccountIntake,
  CheckpointConflictError,
  persistGitHubRepositoryRefPage,
} from "../src/lib/github-commits-store";
import { GITHUB_REFS_EXECUTION_DURATION_MS } from "../src/lib/github-cron-config";
import {
  claimGitHubPatch,
  restoreGitHubPatch,
  deferGitHubPatch,
} from "../src/lib/github-patch-recovery";
import {
  compactPushHistoryBatch,
  pushHistoryShas,
} from "../src/lib/github-push-history";
import * as github from "../src/lib/github-reconciliation";
import {
  checkpointGitHubRefRepair,
  claimGitHubRefRepairs,
  completeGitHubRefRepair,
  deferGitHubRefRepair,
} from "../src/lib/github-ref-membership-store";
import { reconcileGitHubRepositoryRefBatch } from "../src/lib/github-ref-reconciliation-batch";
import { refRepairOnConflict } from "../src/lib/github-ref-repair-state";
import { loadGitHubRepositoryInventory } from "../src/lib/github-repository-inventory";
import { PIPELINE_POLICY_DIGEST } from "../src/lib/github-work-unit-projection-state";
import {
  eventsDispatchCondition,
  workerDispatchCondition,
  workerQueues,
} from "../src/lib/github-worker-dispatch";
import { enrichmentDue } from "../src/lib/github-worker-eligibility";
import {
  claimPages,
  pageDispatchCondition,
  finishPage,
  queuePages,
} from "../src/lib/public-page-store";
import type { PageRefresh } from "../src/lib/public-page-store";

const db = new PGlite();
const dialect = new PgDialect();
const execute = async <T>(statement: SQL) => {
  const query = dialect.sqlToQuery(statement);
  return (await db.query<T>(query.sql, query.params)).rows;
};
const time = (minute: number) =>
  sql`${new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString()}::timestamptz`;
const dispatched = async (minute = 7) => {
  const predicate = dialect.sqlToQuery(
    workerDispatchCondition(time(minute)).inlineParams()
  );
  expect(predicate.params).toHaveLength(0);
  return (await db.query(`select 1 where ${predicate.sql}`)).rows.length === 1;
};

beforeAll(async () => {
  await db.exec(`
    set time zone 'Asia/Kolkata';
    create table github_account_checkpoints (
      account text primary key,
      paused boolean default false,
      ref_backfill_since_at timestamptz,
      events_next_poll_at timestamptz,
      events_last_attempted_at timestamptz,
      head_ref_cursor_repository_id text,
      head_ref_next_page integer,
      head_ref_scan_started_at timestamptz,
      head_ref_lease_token uuid,
      head_ref_lease_until timestamptz,head_ref_cycle_started_at timestamptz,
      head_ref_last_attempted_at timestamptz,head_ref_last_succeeded_at timestamptz,
      events_etag text,events_last_succeeded_at timestamptz,gap_detected_at timestamptz,
      gap_expected_event_id text,gap_oldest_available_event_id text,gap_state text,
      latest_event_id text,pull_request_backfill_digest text,tag_ref_cursor_repository_id text,
      tag_ref_cycle_started_at timestamptz,tag_ref_last_attempted_at timestamptz,
      tag_ref_last_succeeded_at timestamptz,tag_ref_lease_token uuid,tag_ref_lease_until timestamptz,
      tag_ref_next_page integer,tag_ref_scan_started_at timestamptz
    );
    create table codex_public_revisions (scope text,revision bigint);
    create table github_public_feed_head (
      id boolean default true,
      history_initialized_at timestamptz,
      projection_request_token uuid,
      summarizing boolean default false,
      summary_policy_digest text,
      feed_revision bigint default 1,
      head_content_revision bigint default 1,
      ordering_revision bigint default 1,
      last_published_at timestamptz
    );
    create table github_commits (
      repository_id text default 'repo',
      sha text,
      author_login text,
      enrichment_state text default 'complete',
      enrichment_lease_until timestamptz,
      file_facts jsonb, file_facts_digest text, committed_at timestamptz default now(),message text default 'message',
      first_observed_at timestamptz default now(), file_facts_pruned_at timestamptz,
      pr_discovery_state text default 'complete',
      pr_discovery_lease_until timestamptz
    );
    create table github_pull_request_signals(account text,state text,lease_until timestamptz);
    create table github_push_observations(
      like github_pull_request_signals,
      id uuid default gen_random_uuid(),source text,source_id text,
      repository_id text,repository_name_snapshot text,ref_name text,
      after_sha text,before_sha text,completed_at timestamptz,
      known_shas text[],expected_commit_count integer,observed_at timestamptz,
      provider_created_at timestamptz,attempt_count integer default 0,error_code text,
      history_since_at timestamptz,history_until_at timestamptz,lease_token uuid,
      unique(repository_id,ref_name,before_sha,after_sha)
    );
    create table github_pull_requests (
      account text,
      state text,
      next_reconcile_at timestamptz,
      snapshot_id uuid, repository_id text default 'repo',node_id text default 'pr',
      number integer default 1, base_sha text default 'base',head_sha text default 'head',changed_files integer default 1,
      first_observed_at timestamptz default now(),snapshot_observed_at timestamptz,
      file_facts jsonb, file_facts_complete boolean default true,
      file_facts_digest text generated always as (encode(sha256(jsonb_send(file_facts)),'hex')) stored
    );
    create table github_repository_inventory_heads (
      account_login text,account_user_id text primary key,completed_at timestamptz,
      generation bigint default 0,updated_at timestamptz
    );
    create table github_account_repository_catalogs (
      repository_id text,active_access boolean,observed_at timestamptz,
      account_user_id text,inventory_generation bigint,unique(account_user_id,repository_id)
    );
    create table github_repository_refs (
      first_observed_at timestamptz,
      last_observed_at timestamptz default '2026-01-01',
      repair_attempts integer default 0,
      repair_error text,
      primary key(repository_id,ref_name),
      repository_id text,
      ref_name text,
      kind text default 'head',
      active boolean default true,
      projection_relevant boolean default true,
      head_sha text,
      branch_lineage_id uuid,
      repair_lease_token uuid,
      repair_lease_until timestamptz
    );
    create table github_ref_generations (
      repository_id text,
      ref_name text,
      head_sha text,
      branch_lineage_id uuid,
      coverage_since_at timestamptz,
      generation bigint default 1,
      completed_at timestamptz,
      primary key(repository_id,ref_name),
      unique(repository_id,ref_name,generation)
    );
    create table github_work_units(id uuid primary key default gen_random_uuid(),repository_id text default 'repo',
      summary_evaluation_digest text default 'digest', summary_evaluated_digest text default 'digest',activity_day date default current_date);
    create table github_work_unit_memberships(logical_repository_id text,logical_sha text,work_unit_id uuid,position integer default 0);
    create table github_ref_memberships(
      commit_repository_id text,commit_sha text,
      repository_id text,ref_name text,generation bigint, position int,
      constraint gh_ref_memberships_generation_fk foreign key(repository_id,ref_name,generation)
      references github_ref_generations(repository_id,ref_name,generation) on delete cascade
    );
    create table github_pull_request_memberships (
      commit_repository_id text,
      commit_sha text,
      version_id uuid
    );
    create table github_work_unit_summary_attempts(repository_id text,state text);
    create table github_repositories(
      id text primary key,visibility text,default_branch text,full_name text,
      heads_last_reconciled_at timestamptz,last_observed_at timestamptz,
      description text,first_observed_at timestamptz, facts_verified_at timestamptz,
      inventory_verified_at timestamptz,homepage_url text,html_url text,owner_avatar_url text,
      owner_id text,owner_login text,owner_type text,projection_request_token uuid,pushed_at timestamptz,
      topics jsonb,tags_last_reconciled_at timestamptz
    );
    create table github_activity_snapshots(repository_id text);
  `);
  for (const file of [
    "0030_github_repository_visibility_revision",
    "0031_page_refreshes",
    "0032_ref_repair_progress",
    "0033_advance_ref_memberships",
    "0035_push_history_progress",
    "0036_shared_push_history",
  ]) {
    await db.exec(await Bun.file(`drizzle/${file}.sql`).text());
  }
  const history = await Bun.file("drizzle/0023_daily_history.sql").text();
  await db.exec(
    history.slice(
      history.indexOf("CREATE FUNCTION record_github_commit_file_digest"),
      history.indexOf("CREATE FUNCTION protect_github_activity_history")
    )
  );
  await db.exec(await Bun.file("drizzle/0037_patch_retention.sql").text());
}, 20_000);
afterAll(async () => {
  await db.close();
});
beforeEach(async () => {
  await db.exec(`truncate codex_public_revisions,github_repository_inventory_heads,github_account_repository_catalogs,github_account_checkpoints, github_public_feed_head, github_commits,
 github_push_history_blocks,github_push_observations,github_pull_request_signals,github_pull_requests,github_repository_refs,github_ref_generations,
 github_work_units,github_work_unit_memberships,github_ref_memberships,github_pull_request_memberships,github_work_unit_summary_attempts,
 github_repositories,github_activity_snapshots,public_page_refreshes;`);
  await db.exec(
    `insert into public_page_refreshes(path,pending,versions) values ('/work',false,'{"githubRevision":"1"}')`
  );
  await db.query(
    "insert into github_public_feed_head(summary_policy_digest) values ($1)",
    [PIPELINE_POLICY_DIGEST]
  );
  await db.query(
    "insert into github_account_checkpoints values ($1,false,'2025-01-01')",
    [TRACKED_GITHUB_ACCOUNTS[0]]
  );
});

test("an unchanged poll only advances its own checkpoint and honors pause and backoff", async () => {
  const get = spyOn(database, "getDatabase").mockReturnValue(
    drizzle(db) as unknown as ReturnType<typeof database.getDatabase>
  );
  try {
    const [account] = TRACKED_GITHUB_ACCOUNTS;
    const now = new Date("2026-01-02T00:00:00Z");
    const later = new Date(now.getTime() + 600_000);
    const first = await beginGitHubEventPoll(account, now);
    expect(first.shouldPoll).toBe(true);
    expect((await beginGitHubEventPoll(account, now)).shouldPoll).toBe(false);
    const input = {
      account,
      events: [],
      gap: null,
      expectedCheckpoint: first.checkpoint,
      latestEventId: null,
      eventsNextPollAt: later,
      eventsEtag: "etag",
    };
    expect((await persistAccountIntake(input)).pushes).toBe(0);
    expect(
      (await beginGitHubEventPoll(account, new Date(now.getTime() + 120_000)))
        .shouldPoll
    ).toBe(false);
    const next = await beginGitHubEventPoll(account, later);
    expect(next.shouldPoll).toBe(true);
    expect(next.checkpoint.eventsEtag).toBe("etag");
    await assert.rejects(persistAccountIntake(input), CheckpointConflictError);
    await db.exec("update github_account_checkpoints set paused=true");
    expect(
      (await beginGitHubEventPoll(account, new Date(later.getTime() + 120_000)))
        .shouldPoll
    ).toBe(false);
    await db.exec("truncate github_account_checkpoints");
    expect((await beginGitHubEventPoll(account, later)).shouldPoll).toBe(true);
  } finally {
    get.mockRestore();
  }
});

test("event polling respects every account’s next poll time and pause state", async () => {
  const due = async (minute: number) =>
    (
      await execute(
        sql`select 1 where ${eventsDispatchCondition(time(minute))}`
      )
    ).length > 0;
  await db.exec("truncate github_account_checkpoints");
  expect(await due(0)).toBe(true);
  for (const login of TRACKED_GITHUB_ACCOUNTS) {
    await db.query("insert into github_account_checkpoints values($1,true)", [
      login,
    ]);
  }
  expect(await due(0)).toBe(false);
  await db.exec(
    "update github_account_checkpoints set paused=false, events_next_poll_at='2026-01-01 00:10Z',events_last_attempted_at='2026-01-01 00:09:10Z'"
  );
  expect(await due(10)).toBe(false);
  expect(await due(11)).toBe(true);
});

test("idle workers sweep hourly and notice policy or projection changes", async () => {
  expect(await dispatched()).toBe(false);
  expect(await dispatched(2)).toBe(true);
  expect(await execute(workerQueues(time(2)))).toEqual([
    {
      accounts: expect.arrayContaining([...TRACKED_GITHUB_ACCOUNTS]),
      recovery: true,
      projection: false,
      observations: false,
      signals: false,
      prs: false,
      refs: false,
      patches: false,
      commits: false,
      discovery: false,
    },
  ]);
  await db.exec(
    "update github_public_feed_head set feed_revision=2, summarizing=true"
  );
  expect(await dispatched()).toBe(false);
  for (const change of [
    "summary_policy_digest=null",
    "projection_request_token=gen_random_uuid()",
  ]) {
    await db.exec(`begin; update github_public_feed_head set ${change}`);
    expect(await dispatched()).toBe(true);
    await db.exec("rollback");
  }
});

test("scheduled claims agree on expired leases, due retries and paused accounts", async () => {
  for (const queue of [
    "github_push_observations",
    "github_pull_request_signals",
  ]) {
    await db.exec(
      `insert into ${queue} select account,'processing','2026-01-01 00:12Z' from github_account_checkpoints`
    );
    expect(await dispatched()).toBe(false);
    expect(await dispatched(12)).toBe(true);
    expect(await execute(workerQueues(time(12)))).toMatchObject([
      {
        observations: queue === "github_push_observations",
        signals: queue === "github_pull_request_signals",
        recovery: false,
      },
    ]);
    await db.exec(`update ${queue} set state='pending',lease_until=null`);
    expect(await dispatched()).toBe(true);
    await db.exec("update github_account_checkpoints set paused=true");
    expect(await dispatched()).toBe(false);
    await db.exec(
      `truncate ${queue}; update github_account_checkpoints set paused=false`
    );
  }
  await db.exec(
    "insert into github_pull_requests select account,'merged','2026-01-01 00:12Z',gen_random_uuid() from github_account_checkpoints"
  );
  expect(await dispatched()).toBe(false);
  expect(await dispatched(12)).toBe(true);
});

const files = [
  {
    filename: "app.ts",
    additions: 1,
    deletions: 0,
    patch: "@@ -0,0 +1 @@\n+code",
    previousFilename: null,
    status: "added",
  },
];
const facts = JSON.stringify(githubWorkUnitFileFactsFrom(files));
const expired = async () => {
  await db.query(
    "insert into github_commits(sha,author_login,file_facts) select i::text,account,$1 from generate_series(1,2) i cross join github_account_checkpoints",
    [facts]
  );
  await db.query(
    "insert into github_pull_requests(account,snapshot_id,file_facts) select account,gen_random_uuid(),$1 from github_account_checkpoints",
    [facts]
  );
  await db.exec(`update github_commits set file_facts_stored_at=now()-interval '31 days';
    update github_pull_requests set file_facts_stored_at=now()-interval '31 days';
    update github_public_feed_head set history_initialized_at=now();
    insert into github_repositories(id,full_name) values ('repo','owner/repo');
    insert into github_work_units default values;
    insert into github_work_unit_memberships select repository_id,'1',id from github_work_units;
    insert into github_ref_memberships values ('repo','2');
    insert into github_pull_request_memberships select 'repo','1',snapshot_id from github_pull_requests;`);
};
const prune = async () =>
  (await db.query("select cleanup_activity_history() as result")).rows;
const emptyCleanup = [
  { result: { commitPatches: 0, pullRequestPatches: 0, cronLogs: 0 } },
];

test("expiry protects live work, digests and compact facts without re-downloading by membership", async () => {
  await assert.rejects(prune(), /Initialize saved history/u);
  await expired();
  const digests = async () =>
    (
      await db.query(
        "select file_facts_digest from github_commits union all select file_facts_digest from github_pull_requests"
      )
    ).rows;
  const before = await digests();
  for (const state of ["pending", "processing", "retryable"]) {
    await db.query(
      "insert into github_work_unit_summary_attempts values ('repo',$1)",
      [state]
    );
    expect(await prune()).toEqual(emptyCleanup);
    await db.exec("truncate github_work_unit_summary_attempts");
  }
  await db.exec(
    "update github_repositories set projection_request_token=gen_random_uuid()"
  );
  expect(await prune()).toEqual(emptyCleanup);
  await db.exec("update github_repositories set projection_request_token=null");
  await assert.rejects(
    db.exec(
      "update github_pull_requests set file_facts_pruned_at=now(),file_facts='[]'"
    ),
    /compact GitHub facts/u
  );
  expect(await prune()).toEqual([
    { result: { commitPatches: 2, pullRequestPatches: 1, cronLogs: 0 } },
  ]);
  expect(await prune()).toEqual(emptyCleanup);
  expect(await digests()).toEqual(before);
  const compact = {
    ...githubWorkUnitFileFactsFrom(files)[0],
    patch: null,
    patchComplete: false,
  };
  for (const table of ["github_commits", "github_pull_requests"]) {
    expect(
      (await db.query(`select file_facts from ${table} limit 1`)).rows
    ).toEqual([{ file_facts: [compact] }]);
  }
  expect(await dispatched()).toBe(false);
  expect(
    await execute(
      sql`select sha from github_commits where ${enrichmentDue(new Date())}`
    )
  ).toEqual([]);
  await db.exec(
    "insert into github_commits(sha,author_login) select '4',account from github_account_checkpoints"
  );
  await db.exec(
    "update github_commits set pr_discovery_state='pending' where sha='4'"
  );
  expect(await dispatched()).toBe(true);
  await db.exec(
    "update github_commits set enrichment_state='processing', enrichment_lease_until='2026-01-01 00:12Z' where sha='4'"
  );
  expect(await dispatched()).toBe(false);
  expect(await dispatched(12)).toBe(true);
});

for (const mode of ["commit", "pr"] as const) {
  test(`only exact requested ${mode} evidence is restored and receives a fresh retention window`, async () => {
    const mock = spyOn(database, "getDatabase").mockReturnValue(
      drizzle(db) as unknown as ReturnType<typeof database.getDatabase>
    );
    try {
      await expired();
      await prune();
      await db.exec(
        "update github_work_units set patch_retry_at='2026-01-01 00:12Z'"
      );
      if (mode === "pr") {
        await db.exec(
          "update github_work_units set patch_snapshot_id=(select snapshot_id from github_pull_requests)"
        );
      }
      expect(await dispatched()).toBe(false);
      expect(await dispatched(12)).toBe(true);
      const claim = await claimGitHubPatch(TRACKED_GITHUB_ACCOUNTS, 3);
      assert.ok(claim);
      expect(claim.target.kind).toBe(mode);
      expect(await claimGitHubPatch(TRACKED_GITHUB_ACCOUNTS, 3)).toBeNull();
      await restoreGitHubPatch(claim, files);
      expect(
        (
          await db.query(
            "select sha from github_commits where file_facts_pruned_at is null"
          )
        ).rows
      ).toEqual(mode === "commit" ? [{ sha: "1" }] : []);
      expect(
        (
          await db.query(
            "select file_facts_complete from github_pull_requests where file_facts_pruned_at is null"
          )
        ).rows
      ).toEqual(mode === "pr" ? [{ file_facts_complete: true }] : []);
      expect(
        (
          await db.query(
            "select patch_retry_at,summary_evaluated_digest from github_work_units"
          )
        ).rows
      ).toEqual([{ patch_retry_at: null, summary_evaluated_digest: null }]);
      expect(await dispatched()).toBe(true);
      await db.exec(
        "update github_repositories set projection_request_token=null;update github_public_feed_head set projection_request_token=null"
      );
      expect(await prune()).toEqual(emptyCleanup);
    } finally {
      mock.mockRestore();
    }
  });
}

test("a composite summary waits for all its patches and skips expired activity", async () => {
  const mock = spyOn(database, "getDatabase").mockReturnValue(
    drizzle(db) as unknown as ReturnType<typeof database.getDatabase>
  );
  try {
    await expired();
    await prune();
    await db.exec(`insert into github_work_unit_memberships select repository_id,'2',id,1 from github_work_units;
       update github_work_units set patch_retry_at=now()-interval '1 minute',activity_day=current_date-2`);
    expect(await claimGitHubPatch(TRACKED_GITHUB_ACCOUNTS, 3)).toBeNull();
    await db.exec(
      "update github_work_units set patch_retry_at=now()-interval '1 minute',activity_day=current_date"
    );
    for (const sha of ["1", "2"]) {
      const row = await claimGitHubPatch(
        TRACKED_GITHUB_ACCOUNTS,
        3,
        new Date(Date.now() + 1000)
      );
      assert.ok(row);
      expect(row.target).toMatchObject({ kind: "commit", sha });
      await restoreGitHubPatch(row, files);
      expect(
        (
          await db.query(
            "select projection_request_token is not null as requested from github_public_feed_head"
          )
        ).rows
      ).toEqual([{ requested: sha === "2" }]);
    }
  } finally {
    mock.mockRestore();
  }
});

test("patch recovery rejects stale leases, changed code and exhausted retries", async () => {
  const mock = spyOn(database, "getDatabase").mockReturnValue(
    drizzle(db) as unknown as ReturnType<typeof database.getDatabase>
  );
  try {
    await expired();
    await prune();
    const claim = async () => {
      await db.exec(
        "update github_work_units set patch_retry_at=now()-interval '1 minute'"
      );
      const row = await claimGitHubPatch(TRACKED_GITHUB_ACCOUNTS, 3);
      assert.ok(row);
      return row;
    };
    const stale = await claim();
    const live = await claim();
    await restoreGitHubPatch(stale, files);
    await restoreGitHubPatch(live, [{ ...files[0], filename: "changed.ts" }]);
    expect(
      (
        await db.query(
          "select sha from github_commits where file_facts_pruned_at is null"
        )
      ).rows
    ).toEqual([]);
    expect(await dispatched()).toBe(false);
    for (const n of [1, 2, 3]) {
      const row = await claim();
      expect(row.attempt).toBe(n);
      await deferGitHubPatch(row, null);
      expect(await claimGitHubPatch(TRACKED_GITHUB_ACCOUNTS, 3)).toBeNull();
    }
    expect(
      (await db.query("select patch_retry_at from github_work_units")).rows
    ).toEqual([{ patch_retry_at: null }]);
  } finally {
    mock.mockRestore();
  }
});

test("a changed, deleted or incompletely covered ref wakes the worker", async () => {
  await db.exec(
    "insert into github_repository_refs(repository_id,ref_name,head_sha) values ('repo','main','a')"
  );
  expect(await dispatched()).toBe(true);
  await db.exec(
    "insert into github_ref_generations values ('repo','main','a',null,'2025-01-01')"
  );
  expect(await dispatched()).toBe(false);
  for (const change of ["head_sha='b'", "coverage_since_at='2025-02-01'"]) {
    await db.exec(`begin; update github_ref_generations set ${change}`);
    expect(await dispatched()).toBe(true);
    await db.exec("rollback");
  }
  await db.exec("update github_repository_refs set active=false");
  expect(await dispatched()).toBe(true);
});

const claim = async (minute: number) =>
  await execute<PageRefresh>(claimPages(time(minute)));
test("page changes merge across producers, stay isolated by path, and survive stale acknowledgments", async () => {
  await execute(queuePages("github", { "/": "a", "/work": "w" }, "1"));
  await execute(queuePages("codex", { "/": "b", "/tokens": "t" }, "1"));
  expect(await claim(8)).toHaveLength(0);
  const rows = await claim(9);
  expect(rows).toHaveLength(3);
  const home = rows.find((row) => row.path === "/");
  const work = rows.find((row) => row.path === "/work");
  if (!home || !work) {
    throw new Error("Missing claim");
  }
  expect(home.versions).toEqual({
    github: "a",
    codex: "b",
    githubRevision: "1",
    codexRevision: "1",
  });
  expect(await claim(9)).toHaveLength(0);
  await execute(queuePages("github", { "/": "c", "/work": "w" }, "1"));
  await execute(finishPage(home, true));
  await execute(finishPage(work, true));
  const retry = (await claim(19)).find((row) => row.path === "/");
  if (!retry) {
    throw new Error("Missing homepage retry");
  }
  expect(retry.versions).toEqual({
    github: "c",
    codex: "b",
    githubRevision: "1",
    codexRevision: "1",
  });
  await execute(finishPage(retry, false));
  const pending = await claim(29);
  expect(pending.map((row) => row.path).toSorted()).toEqual(["/", "/tokens"]);
  const renewed = await claim(39);
  const newLease = renewed.find((row) => row.path === "/");
  if (!newLease) {
    throw new Error("Missing new lease");
  }
  expect(newLease.path).toBe("/");
  // The late Home response must not clear its newer lease. Tokens never responds.
  for (const old of pending) {
    if (old.path === "/") {
      await execute(finishPage(old, true));
    }
  }
  expect(await claim(39)).toHaveLength(0);
  await execute(finishPage(newLease, true));
  await execute(queuePages("github", { "/": "c", "/work": "w" }, "1"));
  expect((await claim(59)).map((row) => row.path)).toEqual(["/tokens"]);
});

test("late producers cannot overwrite newer content or force a warm for unchanged output", async () => {
  await execute(queuePages("github", { "/work": "w" }, "9007199254740993"));
  await execute(queuePages("github", { "/work": "old" }, "9007199254740992"));
  const [row] = await claim(9);
  expect(row.versions.github).toBe("w");
  await execute(finishPage(row, true));
  await execute(queuePages("github", { "/work": "w" }, "9007199254740994"));
  expect(await claim(19)).toHaveLength(0);
});

test("visibility revokes in-flight claims and bypasses batching even without an activity worker", async () => {
  await execute(queuePages("github", { "/": "old", "/work": "old" }, "1"));
  const old = await claim(9);
  await db.exec(`insert into github_repositories values ('repo','public');
 insert into github_activity_snapshots values ('repo');
 update github_repositories set visibility='private'`);
  for (const row of old) {
    await execute(finishPage(row, true));
  }
  await execute(queuePages("github", { "/": "stale", "/work": "stale" }, "1"));
  const fresh = await claim(10);
  expect(fresh).toHaveLength(2);
  for (const row of fresh) {
    expect(row.urgent).toBe(true);
    expect(row.versions).toMatchObject({ visibility: "2" });
    expect(row.versions.github).toBeUndefined();
    await execute(finishPage(row, true));
  }
  expect(await claim(11)).toHaveLength(0);
});

test("only newer inventories without any access suppress an orphaned ref", async () => {
  await db.exec(`insert into github_repository_refs(repository_id,ref_name,head_sha) values ('repo','main','a');
    insert into github_account_repository_catalogs values ('repo',false,'2025-12-30')`);
  expect(await dispatched()).toBe(true);
  await db.exec(
    "update github_account_repository_catalogs set observed_at='2026-01-02'"
  );
  expect(await dispatched()).toBe(false);
  await db.exec(
    "insert into github_account_repository_catalogs values ('repo',true,'2026-01-02')"
  );
  expect(await dispatched()).toBe(true);
  await db.exec(`update github_account_repository_catalogs set active_access=false;
    update github_repository_refs set active=false;
    insert into github_ref_generations values ('repo','main','a',null,'2025-01-01')`);
  expect(await dispatched()).toBe(true);
});

test("checkpoint and retry state follow only the leased head and lineage", async () => {
  const orm = drizzle(db);
  const get = spyOn(database, "getDatabase").mockReturnValue(
    orm as unknown as ReturnType<typeof database.getDatabase>
  );
  const lineage = crypto.randomUUID();
  const head = "a".repeat(40);
  const observe = async (headSha = head, branchLineageId = lineage) => {
    await orm
      .insert(githubRepositoryRefs)
      .values({
        branchLineageId,
        headSha,
        kind: "head",
        projectionRelevant: true,
        refName: "refs/heads/main",
        repositoryId: "1",
      })
      .onConflictDoUpdate({
        set: { ...refRepairOnConflict, branchLineageId, headSha },
        target: [
          githubRepositoryRefs.repositoryId,
          githubRepositoryRefs.refName,
        ],
      });
  };
  const now = new Date("2026-01-01T00:07:00Z");
  const claimRepair = async () => {
    const [repair] = await claimGitHubRefRepairs({ limit: 1, now });
    if (!repair?.active) {
      throw new Error("Missing active ref claim.");
    }
    return repair;
  };
  try {
    await db.exec(
      "insert into github_repositories(id,full_name) values ('1','f0rr0/example')"
    );
    await observe();
    const first = await claimRepair();
    const progress = {
      commitShas: [head],
      commits: [],
      coverageSinceAt: first.coverageSinceAt.toISOString(),
      cursors: ["next"],
      repository: first.repository,
    };
    expect(await checkpointGitHubRefRepair(first, progress)).toEqual({
      stale: false,
    });
    await observe();
    const next = await claimRepair();
    expect(next.progress).toEqual(progress);
    expect(next.attemptCount).toBe(1);
    await deferGitHubRefRepair(next, "worker_deadline", null, now);
    await observe();
    expect(await dispatched(12)).toBe(false);
    expect(await dispatched(22)).toBe(true);
    expect(await claimGitHubRefRepairs({ limit: 1, now })).toHaveLength(0);
    await observe("b".repeat(40));
    expect(await dispatched()).toBe(true);
    const changed = await claimRepair();
    expect(changed.progress).toBeNull();
    expect(changed.attemptCount).toBe(1);
    await observe(changed.desiredHeadSha, crypto.randomUUID());
    expect(await checkpointGitHubRefRepair(changed, progress)).toEqual({
      stale: true,
    });
    expect((await claimRepair()).progress).toBeNull();
  } finally {
    get.mockRestore();
  }
});

const seedSparseRefPush = async () => {
  await db.exec(`insert into github_repositories(id,full_name) values ('1','f0rr0/example');
      insert into github_repository_refs(repository_id,ref_name,branch_lineage_id,head_sha)
        values ('1','refs/heads/main',gen_random_uuid(),repeat('a',40));
      insert into github_push_observations(account,source,source_id,repository_id,repository_name_snapshot,ref_name,before_sha,after_sha,known_shas,state,observed_at)
        select account,'refs','ref-1','1','f0rr0/example','refs/heads/main',repeat('0',40),repeat('a',40),array[]::text[],'pending',now() from github_account_checkpoints`);
};

test("only complete matching ref histories can satisfy a sparse push", async () => {
  const get = spyOn(database, "getDatabase").mockReturnValue(
    drizzle(db) as unknown as ReturnType<typeof database.getDatabase>
  );
  const head = "a".repeat(40);
  const old = "b".repeat(40);
  const claim = async () =>
    await claimGitHubPushObservations(
      8,
      TRACKED_GITHUB_ACCOUNTS,
      new Date(),
      undefined,
      true
    );
  try {
    await seedSparseRefPush();
    expect(await claim()).toHaveLength(0);
    const [repair] = await claimGitHubRefRepairs({ limit: 1 });
    assert.ok(repair?.active);
    await completeGitHubRefRepair(repair, {
      commitShas: [old, head],
      commits: [],
    });
    expect(
      (await db.query("select state,known_shas from github_push_observations"))
        .rows
    ).toEqual([{ state: "complete", known_shas: [old, head] }]);
    await db.exec(`delete from github_ref_generations;
      update github_push_observations set state='pending',known_shas='{}',completed_at=null;
      update github_repository_refs set head_sha=repeat('c',40)`);
    const [first] = await claim();
    expect(first).toBeDefined();
    const progress = {
      commitShas: [head],
      commits: [],
      coverageSinceAt: first.historySinceAt.toISOString(),
      cursors: ["next"],
      repository: first.repository,
    };
    expect(await checkpointGitHubPushHistory(first, progress)).toBe(true);
    const [next] = await claim();
    expect(next).toBeDefined();
    expect(next.historyProgress).toEqual(progress);
    expect(next.attemptCount).toBe(1);
    expect(await checkpointGitHubPushHistory(first, progress)).toBe(false);
    const source = { commitShas: [old, head], commits: [] };
    expect((await completeGitHubPushObservation(first, source)).stale).toBe(
      true
    );
    expect((await completeGitHubPushObservation(next, source)).stale).toBe(
      false
    );
    expect(
      (
        await db.query(
          "select state,history_progress from github_push_observations"
        )
      ).rows
    ).toEqual([{ state: "complete", history_progress: null }]);
  } finally {
    get.mockRestore();
  }
});

const shaList = (length: number) =>
  Array.from({ length }, (_, i) => (i + 1).toString(16).padStart(40, "0"));

test("compaction shares exact blocks, resumes safely and preserves every ordered SHA", async () => {
  const orm = drizzle(db);
  const shas = shaList(3190);
  const other = [...shas.slice(0, -1), "f".repeat(40)];
  const seed = async (state: string, commits: string[]) => {
    await db.query(
      "insert into github_push_observations (state, known_shas) values ($1,$2)",
      [state, commits]
    );
  };
  await assert.rejects(
    db.query("select store_github_push_history($1)", [["A".repeat(40)]]),
    /did not round-trip/
  );
  await seed("complete", shas);
  await seed("pending", shas);
  await seed("complete", shas.slice(0, 63));
  expect(await execute(compactPushHistoryBatch)).toHaveLength(1);
  await seed("complete", other);
  expect(await execute(compactPushHistoryBatch)).toHaveLength(1);
  expect(await execute(compactPushHistoryBatch)).toHaveLength(0);
  expect(
    await execute(
      sql`select count(*)::int as blocks from github_push_history_blocks`
    )
  ).toEqual([{ blocks: 201 }]);
  const read = async () =>
    await orm
      .select({
        shas: pushHistoryShas,
        inline: sql<number>`cardinality(${githubPushObservations.knownShas})`,
        state: githubPushObservations.state,
      })
      .from(githubPushObservations);
  expect(await read()).toEqual(
    expect.arrayContaining([
      { shas, inline: 0, state: "complete" },
      { shas: other, inline: 0, state: "complete" },
      { shas, inline: 3190, state: "pending" },
      { shas: shas.slice(0, 63), inline: 63, state: "complete" },
    ])
  );
  await assert.rejects(
    db.exec(
      "update github_push_observations set state='pending' where history_blocks is not null"
    ),
    /history_blocks/
  );
  await db.exec(
    "delete from github_push_history_blocks where id = (select min(id) from github_push_history_blocks)"
  );
  await assert.rejects(
    db.exec(
      "select read_github_push_history(history_blocks) from github_push_observations"
    ),
    /Missing GitHub push history block/
  );
});

test("ref completion, late push evidence and a second worker share one lossless history", async () => {
  const orm = drizzle(db);
  const get = spyOn(database, "getDatabase").mockReturnValue(
    orm as unknown as ReturnType<typeof database.getDatabase>
  );
  const [account] = TRACKED_GITHUB_ACCOUNTS;
  const head = "a".repeat(40);
  const shas = [...shaList(64), head];
  try {
    await seedSparseRefPush();
    const [repair] = await claimGitHubRefRepairs({ limit: 1 });
    assert.ok(repair?.active);
    const source = { commitShas: shas, commits: [] };
    await completeGitHubRefRepair(repair, source);
    const completed = async () =>
      await orm
        .select({
          blocks: githubPushObservations.historyBlocks,
          inline: githubPushObservations.knownShas,
          shas: pushHistoryShas,
          state: githubPushObservations.state,
        })
        .from(githubPushObservations);
    const initial = await completed();
    expect(initial[0]?.blocks).toHaveLength(5);
    expect(initial[0]?.inline).toEqual([]);
    expect(initial[0]?.shas).toEqual(shas);
    const { checkpoint } = await beginGitHubEventPoll(account);
    const intake = async (commitShas: string[], size: number | null) =>
      await persistAccountIntake({
        account,
        expectedCheckpoint: checkpoint,
        gap: null,
        latestEventId: "42",
        events: [
          {
            id: "42",
            occurredAt: new Date().toISOString(),
            issue: null,
            pullRequest: null,
            push: {
              before: "0".repeat(40),
              commitShas,
              head,
              pushedBy: account,
              ref: "refs/heads/main",
              repository: { id: "1", fullName: "f0rr0/example" },
              size,
            },
          },
        ],
      });
    await assert.rejects(
      intake([head, ...shaList(1)], null),
      /Conflicting GitHub push evidence/
    );
    await assert.rejects(intake([head], 1), /Conflicting GitHub push evidence/);
    expect(await completed()).toEqual(initial);
    await intake(shas, shas.length);
    expect(await completed()).toEqual([
      { blocks: null, inline: shas, shas, state: "pending" },
    ]);
    const [claim] = await claimGitHubPushObservations(
      1,
      TRACKED_GITHUB_ACCOUNTS
    );
    expect(claim).toBeDefined();
    expect(claim.knownShas).toEqual(shas);
    expect((await completeGitHubPushObservation(claim, source)).stale).toBe(
      false
    );
    expect(await completed()).toEqual(initial);
  } finally {
    get.mockRestore();
  }
});

test("linear ref advances retain earlier members atomically and a rewrite removes them", async () => {
  const orm = drizzle(db);
  const get = spyOn(database, "getDatabase").mockReturnValue(
    orm as unknown as ReturnType<typeof database.getDatabase>
  );
  const lineage = crypto.randomUUID();
  const base = "a".repeat(40);
  const head = "b".repeat(40);
  const rewrite = "c".repeat(40);
  try {
    await db.exec(`insert into github_repositories(id,full_name) values ('1','f0rr0/example');
      insert into github_repository_refs(repository_id,ref_name,branch_lineage_id,head_sha) values ('1','refs/heads/main','${lineage}','${head}');
      insert into github_ref_generations values ('1','refs/heads/main','${base}','${lineage}','2025-01-01');
      insert into github_ref_memberships values ('1','${base}','1','refs/heads/main',1,5)`);
    const [repair] = await claimGitHubRefRepairs({ limit: 1 });
    if (!repair?.active) {
      throw new Error("Missing repair");
    }
    expect(repair.previousHeadSha).toBe(base);
    const completion = await completeGitHubRefRepair(repair, {
      extendsHeadSha: base,
      commitShas: [head],
      commits: [],
    });
    expect(completion).toMatchObject({
      generation: 2,
      memberCount: 1,
      stale: false,
    });
    expect(
      (
        await db.query(
          "select generation::int, position from github_ref_memberships"
        )
      ).rows
    ).toEqual([{ generation: 2, position: 5 }]);
    expect(await dispatched()).toBe(false);
    await db.query("update github_repository_refs set head_sha=$1", [rewrite]);
    const [replace] = await claimGitHubRefRepairs({ limit: 1 });
    if (!replace?.active) {
      throw new Error("Missing replacement");
    }
    await completeGitHubRefRepair(replace, {
      commitShas: [rewrite],
      commits: [],
    });
    expect(
      (await db.query("select * from github_ref_memberships")).rows
    ).toHaveLength(0);
    await db.exec(
      "update github_account_checkpoints set ref_backfill_since_at='2024-01-01'"
    );
    const [expanded] = await claimGitHubRefRepairs({ limit: 1 });
    if (!expanded?.active) {
      throw new Error("Missing expanded coverage");
    }
    expect(expanded.previousHeadSha).toBeUndefined();
  } finally {
    get.mockRestore();
  }
});

test("the page clock catches missed publications and both day boundaries without waking idle workers", async () => {
  const due = async (now: SQL) =>
    (
      await execute(
        sql`select 1 where ${pageDispatchCondition(now).inlineParams()}`
      )
    ).length > 0;
  await db.exec("insert into codex_public_revisions values ('views',1)");
  expect(await due(time(3))).toBe(false);
  expect(await due(time(4))).toBe(true);
  await execute(
    queuePages("github", { "/": "a", "/work": "w" }, "1", {
      githubOrder: "1",
      githubHead: "1",
      githubDay: "2026-01-01",
    })
  );
  await execute(
    queuePages("codex", { "/": "b", "/tokens": "t" }, "1", {
      codexDay: "2026-01-01",
    })
  );
  for (const row of await claim(4)) {
    await execute(finishPage(row, true));
  }
  expect(await due(time(9))).toBe(false);
  for (const change of [
    "update github_public_feed_head set feed_revision=2",
    "update github_public_feed_head set ordering_revision=2",
    "update github_public_feed_head set head_content_revision=2",
    "update codex_public_revisions set revision=2",
    "update public_page_refreshes set versions=versions-'codexFormat' where path='/tokens'",
    "delete from public_page_refreshes where path='/work'",
  ]) {
    await db.exec(`begin; ${change}`);
    expect(await due(time(9))).toBe(true);
    expect(await dispatched()).toBe(false);
    await db.exec("rollback");
  }
  expect(await due(time(18 * 60 + 29))).toBe(false);
  expect(await due(time(18 * 60 + 34))).toBe(true);
  await execute(
    queuePages("github", { "/": "a", "/work": "w" }, "1", {
      githubOrder: "1",
      githubHead: "1",
      githubDay: "2026-01-02",
    })
  );
  expect(await due(time(18 * 60 + 39))).toBe(false);
  expect(await due(time(24 * 60 + 4))).toBe(true);
  await db.exec(
    `update public_page_refreshes set versions=versions || '{"verifyAfter":"2026-01-01T00:05:00Z"}'::jsonb where path='/work'`
  );
  expect(await due(time(5))).toBe(true);
  const [verify] = await claim(5);
  expect(verify.path).toBe("/work");
  await execute(finishPage(verify, true));
  expect(await due(time(6))).toBe(false);
});

test("in-flight HTML stays valid after a metadata-only change, but a new digest retries", async () => {
  await execute(
    queuePages("github", { "/work": "w" }, "2", {
      githubHead: "2",
      githubOrder: "2",
    })
  );
  const [first] = await claim(4);
  await execute(
    queuePages("github", { "/work": "w" }, "3", {
      githubHead: "3",
      githubOrder: "2",
    })
  );
  await execute(
    queuePages("github", { "/work": "stale" }, "3", {
      githubHead: "2",
      githubOrder: "2",
    })
  );
  await execute(finishPage(first, true));
  expect(await claim(9)).toHaveLength(0);
  await execute(
    queuePages("github", { "/work": "changed" }, "3", {
      githubHead: "3",
      githubOrder: "3",
    })
  );
  expect(await claim(14)).toHaveLength(1);
});

const scanRepository = (id: string) => ({
  id,
  fullName: `example/repo${id}`,
  defaultBranch: "main",
  ownerLogin: "example",
  description: "initial",
  topics: ["typescript"],
  homepageUrl: null,
  htmlUrl: null,
  ownerAvatarUrl: null,
  ownerId: null,
  ownerType: null,
  pushedAt: null,
  visibility: "public" as const,
});

test("a ref page records a push without replacing newer repository facts", async () => {
  const get = spyOn(database, "getDatabase").mockReturnValue(
    drizzle(db) as unknown as ReturnType<typeof database.getDatabase>
  );
  const leaseToken = crypto.randomUUID();
  const scan = {
    account: TRACKED_GITHUB_ACCOUNTS[0],
    complete: true,
    kind: "head" as const,
    leaseToken,
    nextPage: null,
    repository: scanRepository("1"),
    scanStartedAt: new Date("2026-01-02T00:00:00Z"),
    observedAt: new Date("2026-01-04T00:00:00Z"),
    refs: ["next", "side"].map((name, i) => ({
      refName: `refs/heads/${name}`,
      headSha: (i ? "b" : "a").repeat(40),
      kind: "head" as const,
    })),
  };
  try {
    await db.query(
      "update github_account_checkpoints set head_ref_lease_token=$1",
      [leaseToken]
    );
    // The branch response is still in flight when the default and visibility change.
    await db.exec(`insert into github_repositories(id,full_name,default_branch,visibility,
        heads_last_reconciled_at,facts_verified_at,last_observed_at)
      values ('1','example/repo1','next','private','2026-01-01','2026-01-03T00:00Z','2026-01-03T00:00Z');
      insert into github_repository_refs(repository_id,ref_name,branch_lineage_id,head_sha,projection_relevant)
      values ('1','refs/heads/next',gen_random_uuid(),repeat('a',40),false)`);
    await assert.rejects(
      persistGitHubRepositoryRefPage({
        ...scan,
        repository: { id: "1", fullName: "example/old-name" },
      }),
      /repository changed during the reference scan/u
    );
    expect(await persistGitHubRepositoryRefPage(scan)).toEqual({
      knownCommits: 0,
      pushes: 1,
      refs: 2,
    });
    const verified = new Date("2026-01-03T00:00:00Z");
    expect(
      (
        await db.query(
          "select visibility,default_branch,facts_verified_at,last_observed_at from github_repositories"
        )
      ).rows
    ).toEqual([
      {
        visibility: "private",
        default_branch: "next",
        facts_verified_at: verified,
        last_observed_at: verified,
      },
    ]);
    expect(
      (
        await db.query(
          "select count(*)::int as n from github_repository_refs where active and projection_relevant"
        )
      ).rows
    ).toEqual([{ n: 2 }]);
    expect(
      (await db.query("select source,ref_name from github_push_observations"))
        .rows
    ).toEqual([{ source: "refs", ref_name: "refs/heads/side" }]);
  } finally {
    get.mockRestore();
  }
});

test("an unchanged batch advances under lease without disturbing newer observations or ref repairs", async () => {
  const get = spyOn(database, "getDatabase").mockReturnValue(
    drizzle(db) as unknown as ReturnType<typeof database.getDatabase>
  );
  const leaseToken = crypto.randomUUID();
  const repositories = ["1", "2"].map(scanRepository);
  const ref = {
    kind: "head" as const,
    refName: "refs/heads/main",
    headSha: "a".repeat(40),
  };
  const pages = new Map(
    repositories.map((repo) => [repo.id, { nextPage: null, refs: [ref] }])
  );
  const scanStartedAt = new Date("2026-01-03T00:00:00Z");
  const input = {
    account: TRACKED_GITHUB_ACCOUNTS[0],
    leaseToken,
    scanStartedAt,
    repositories,
    pages,
  };
  try {
    await db.query(
      "update github_account_checkpoints set head_ref_lease_token=$1",
      [leaseToken]
    );
    await db.exec(`insert into github_repositories(id,full_name,default_branch,heads_last_reconciled_at)
      values ('1','example/repo1','main','2026-01-01'),('2','example/repo2','main','2026-01-01');
      insert into github_repository_refs(repository_id,ref_name,branch_lineage_id,head_sha,repair_attempts,last_observed_at)
      values ('1','refs/heads/main',gen_random_uuid(),'${ref.headSha}',2,'2026-01-01'),
             ('2','refs/heads/main',gen_random_uuid(),'${ref.headSha}',0,'2026-01-04T00:00:00Z')`);
    for (const change of [
      "update github_repository_refs set head_sha=repeat('b',40)",
      "update github_repository_refs set projection_relevant=false",
      "update github_repository_refs set active=false",
      "update github_repositories set heads_last_reconciled_at=null",
      "update github_repositories set full_name='other/name'",
      "insert into github_repository_refs(repository_id,ref_name) values ('1','refs/heads/missing')",
      `insert into github_repository_refs(repository_id,ref_name,branch_lineage_id,head_sha,active)
       values ('1','refs/heads/former','00000000-0000-0000-0000-000000000001','${ref.headSha}',false)`,
    ]) {
      await db.exec(change);
      expect(await advanceUnchangedGitHubHeads(input)).toBe(false);
      await db.exec(`delete from github_repository_refs where ref_name<>'refs/heads/main';
        update github_repositories set full_name='example/repo'||id,heads_last_reconciled_at='2026-01-01';
        update github_repository_refs set active=true,projection_relevant=true,head_sha='${ref.headSha}'`);
    }
    await assert.rejects(
      advanceUnchangedGitHubHeads({
        ...input,
        leaseToken: crypto.randomUUID(),
      }),
      { name: "GitHubRefReconciliationLeaseLostError" }
    );
    expect(
      (
        await db.query(
          "select head_ref_cursor_repository_id as cursor from github_account_checkpoints"
        )
      ).rows
    ).toEqual([{ cursor: null }]);
    expect(
      (
        await db.query(
          "select count(*)::int as n from github_repository_refs where last_observed_at='2026-01-01'"
        )
      ).rows
    ).toEqual([{ n: 1 }]);
    expect(await advanceUnchangedGitHubHeads(input)).toBe(true);
    expect(
      (
        await db.query(
          "select id from github_repositories where last_observed_at is not null or facts_verified_at is not null"
        )
      ).rows
    ).toEqual([]);
    expect(
      (
        await db.query(
          "select head_ref_cursor_repository_id as cursor from github_account_checkpoints"
        )
      ).rows
    ).toEqual([{ cursor: "2" }]);
    expect(
      (
        await db.query(
          "select repair_attempts as tries,last_observed_at as seen from github_repository_refs order by repository_id"
        )
      ).rows
    ).toEqual([
      { tries: 2, seen: scanStartedAt },
      { tries: 0, seen: new Date("2026-01-04T00:00:00Z") },
    ]);
  } finally {
    get.mockRestore();
  }
});
test("inventory scopes projections to changed facts and the scanner commits a whole verified batch", async () => {
  const get = spyOn(database, "getDatabase").mockReturnValue(
    drizzle(db) as unknown as ReturnType<typeof database.getDatabase>
  );
  const repositories = ["9", "10"].map(scanRepository);
  const [account] = TRACKED_GITHUB_ACCOUNTS;
  const inventory = spyOn(
    github,
    "collectAccessibleGitHubRepositories"
  ).mockResolvedValue(repositories);
  const pages = spyOn(github, "collectCompleteGitHubHeads").mockResolvedValue(
    new Map(repositories.map((repo) => [repo.id, { nextPage: null, refs: [] }]))
  );
  const refresh = async (offset: number) =>
    await loadGitHubRepositoryInventory({
      account,
      token: "token",
      now: new Date(Date.now() - 10_000 + offset),
      forceRefresh: true,
    });
  const queued = async () =>
    (
      await db.query(
        "select id from github_repositories where projection_request_token is not null order by id::int"
      )
    ).rows;
  const clear = async () =>
    await db.exec(
      "update github_repositories set projection_request_token=null;update github_public_feed_head set projection_request_token=null;"
    );
  try {
    expect(await refresh(1)).toHaveLength(2);
    expect(await queued()).toEqual([{ id: "9" }, { id: "10" }]);
    await clear();
    await refresh(2);
    expect(await queued()).toEqual([]);
    expect(await dispatched()).toBe(false);
    repositories[0].description = "updated";
    await refresh(3);
    expect(await queued()).toEqual([{ id: "9" }]);
    await clear();
    await db.exec(
      "insert into github_repository_refs(repository_id,ref_name,branch_lineage_id,projection_relevant,active) values ('10','refs/heads/main',gen_random_uuid(),false,false)"
    );
    await refresh(4);
    expect(await queued()).toEqual([{ id: "10" }]);
    await clear();
    await db.exec(
      "update github_repositories set heads_last_reconciled_at=now()"
    );
    // A daily inventory can take more than five seconds. It must leave the
    // normal scan budget available without extending the optional batch query.
    const start = Date.now();
    const clock = spyOn(Date, "now").mockReturnValue(start);
    inventory.mockImplementationOnce(async () => {
      clock.mockReturnValue(start + 7000);
      return repositories;
    });
    const scan = await reconcileGitHubRepositoryRefBatch({
      account,
      kind: "head",
      token: "token",
      deadlineAt: start + GITHUB_REFS_EXECUTION_DURATION_MS,
      forceInventoryRefresh: true,
      repositoryLimit: 8,
    }).finally(() => {
      clock.mockRestore();
    });
    expect(inventory.mock.calls.at(-1)?.[2]?.deadlineAt).toBe(start + 13_000);
    expect(pages.mock.calls[0]?.[2]).toBe(start + 7000 + 4000);
    expect(scan).toEqual({
      complete: true,
      knownCommits: 0,
      pages: 2,
      pushes: 0,
      refs: 0,
      repositories: 2,
    });
    expect(pages).toHaveBeenCalledTimes(1);
    expect(await queued()).toEqual([]);
    expect(
      (
        await db.query(
          "select head_ref_cursor_repository_id as cursor,head_ref_lease_token as lease,head_ref_last_succeeded_at is not null as done from github_account_checkpoints"
        )
      ).rows
    ).toEqual([{ cursor: null, lease: null, done: true }]);
  } finally {
    get.mockRestore();
    inventory.mockRestore();
    pages.mockRestore();
  }
});
