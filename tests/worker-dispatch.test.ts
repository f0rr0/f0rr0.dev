import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";

import { PGlite } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/pglite";

import {
  eventsDispatchCondition,
  workerDispatchCondition,
} from "../scripts/github-worker-dispatch";
import * as database from "../src/db/client";
import { githubRepositoryRefs } from "../src/db/schema";
import { TRACKED_GITHUB_ACCOUNTS } from "../src/lib/github-commits-core";
import {
  checkpointGitHubRefRepair,
  claimGitHubRefRepairs,
  deferGitHubRefRepair,
} from "../src/lib/github-ref-membership-store";
import { refRepairOnConflict } from "../src/lib/github-ref-repair-state";
import { PIPELINE_POLICY_DIGEST } from "../src/lib/github-work-unit-projection-state";
import { enrichmentDue } from "../src/lib/github-worker-eligibility";
import {
  claimPages,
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
      account text,
      paused boolean,
      ref_backfill_since_at timestamptz,
      events_next_poll_at timestamptz,
      events_last_attempted_at timestamptz
    );
    create table github_public_feed_head (
      id boolean default true,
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
      file_facts_pruned_at timestamptz,
      pr_discovery_state text default 'complete',
      pr_discovery_lease_until timestamptz
    );
    create table github_push_observations(account text,state text,lease_until timestamptz);
    create table github_pull_request_signals(like github_push_observations);
    create table github_pull_requests (
      account text,
      state text,
      next_reconcile_at timestamptz,
      snapshot_id int
    );
    create table github_account_repository_catalogs (repository_id text,active_access boolean,observed_at timestamptz);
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
      coverage_since_at timestamptz
    );
    create table github_work_unit_memberships(logical_repository_id text,logical_sha text);
    create table github_ref_memberships(commit_repository_id text,commit_sha text);
    create table github_pull_request_memberships (
      commit_repository_id text,
      commit_sha text,
      version_id int
    );
    create table github_work_unit_summary_attempts(repository_id text,state text);
    create table github_repositories(id text,visibility text,default_branch text,full_name text);
    create table github_activity_snapshots(repository_id text);
  `);
  for (const file of [
    "0030_github_repository_visibility_revision",
    "0031_page_refreshes",
    "0032_ref_repair_progress",
  ]) {
    await db.exec(await Bun.file(`drizzle/${file}.sql`).text());
  }
}, 20_000);
afterAll(async () => {
  await db.close();
});
beforeEach(async () => {
  await db.exec(`truncate github_account_repository_catalogs,github_account_checkpoints, github_public_feed_head, github_commits,
 github_push_observations,github_pull_request_signals,github_pull_requests,github_repository_refs,github_ref_generations,
 github_work_unit_memberships,github_ref_memberships,github_pull_request_memberships,github_work_unit_summary_attempts,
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

test("idle slots skip Vercel but sweep hourly, reconcile status and notice policy or projection changes", async () => {
  expect(await dispatched()).toBe(false);
  expect(await dispatched(2)).toBe(true);
  for (const change of [
    "feed_revision=2",
    "summarizing=true",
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
    await db.exec(`update ${queue} set state='pending',lease_until=null`);
    expect(await dispatched()).toBe(true);
    await db.exec("update github_account_checkpoints set paused=true");
    expect(await dispatched()).toBe(false);
    await db.exec(
      `truncate ${queue}; update github_account_checkpoints set paused=false`
    );
  }
  await db.exec(
    "insert into github_pull_requests select account,'merged','2026-01-01 00:12Z',1 from github_account_checkpoints"
  );
  expect(await dispatched()).toBe(false);
  expect(await dispatched(12)).toBe(true);
});

test("a summary protects stored evidence without re-downloading unrelated patches", async () => {
  await db.exec(`insert into github_commits(sha,author_login,file_facts_pruned_at)
 select i::text,account,now() from generate_series(1,162) i cross join github_account_checkpoints;
 insert into github_pull_requests(snapshot_id) values (1);
 insert into github_pull_request_memberships values ('repo','4',2);`);
  for (const state of ["pending", "processing", "retryable"]) {
    await db.query(
      "insert into github_work_unit_summary_attempts values ('repo',$1)",
      [state]
    );
    expect(
      (
        await db.query(
          "select count(*)::int as n from github_commits where github_commit_evidence_needed(repository_id,sha)"
        )
      ).rows
    ).toEqual([{ n: 162 }]);
    expect(await dispatched()).toBe(false);
    await db.exec("truncate github_work_unit_summary_attempts");
  }
  await db.exec(`insert into github_work_unit_memberships values ('repo','1');
 insert into github_ref_memberships values ('repo','2');
 insert into github_pull_request_memberships values ('repo','3',1),('another','5',1);`);
  expect(await dispatched()).toBe(true);
  const due = await execute(
    sql`select sha from github_commits where ${enrichmentDue(new Date())} order by sha`
  );
  expect(due).toEqual([{ sha: "1" }, { sha: "2" }, { sha: "3" }]);
  await db.exec("update github_commits set file_facts_pruned_at=null");
  expect(await dispatched()).toBe(false);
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
  expect(rows).toHaveLength(2);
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
  const [retry] = await claim(19);
  expect(retry.versions).toEqual({
    github: "c",
    codex: "b",
    githubRevision: "1",
    codexRevision: "1",
  });
  await execute(finishPage(retry, false));
  const pending = await claim(29);
  expect(pending.map((row) => row.path).toSorted()).toEqual(["/", "/tokens"]);
  const [newLease] = await claim(39);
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
