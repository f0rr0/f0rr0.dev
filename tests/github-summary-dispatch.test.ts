import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";

import { PGlite } from "@electric-sql/pglite";
import { sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";

import { summaryDispatchCondition } from "../scripts/configure-supabase-cron";
import { summaryCapacityAt } from "../src/lib/github-summary-eligibility";
import { GITHUB_WORK_UNIT_SUMMARY_RECIPE } from "../src/lib/github-work-unit-summary";

const db = new PGlite();
const midnight = "2026-01-31T00:00:00Z";

// Exercise the actual pg_cron predicate, with a session clock outside UTC.
beforeAll(async () => {
  await db.exec(`
    set time zone 'Asia/Kolkata';
    create table github_work_unit_summary_daily_usage (day date primary key, started_requests int);
    create table github_work_unit_summary_attempts (
      work_unit_id int default 1, state text default 'pending', started_requests int default 0,
      request_payload text default '{}', recipe text, debounce_until timestamptz, lease_until timestamptz,
      outcome_digest text default 'a', summary_input_digest text default 'b', attribution_mode text default 'c'
    );
    create table github_work_units (
      id int primary key, activity_at timestamptz,
      summary_evaluation_digest text default 'd', summary_evaluated_digest text default 'd',
      outcome_digest text default 'a', summary_input_digest text default 'b', attribution_mode text default 'c'
    );
    create table github_activity_snapshots (
      work_unit_id int, payload jsonb, outcome_digest text, summary_input_digest text, attribution_mode text
    );
  `);
}, 20_000);

afterAll(async () => {
  await db.close();
});

beforeEach(async () => {
  await db.exec(`
    truncate github_work_unit_summary_daily_usage, github_work_unit_summary_attempts,
             github_work_units, github_activity_snapshots;
    insert into github_work_units (id, activity_at) values (1, '2026-01-31 00:00Z');
  `);
  await db.query(
    "insert into github_work_unit_summary_attempts (recipe, debounce_until) values ($1, $2)",
    [GITHUB_WORK_UNIT_SUMMARY_RECIPE, midnight]
  );
});

const dispatchAt = async (instant: string) => {
  const predicate = new PgDialect().sqlToQuery(
    summaryDispatchCondition(sql`${instant}::timestamptz`).inlineParams()
  ).sql;
  const result = await db.query(`select 1 where ${predicate}`);
  return result.rows.length === 1;
};

test("recent work can use the remaining daily and monthly budget until each UTC reset", async () => {
  await db.exec(
    "insert into github_work_unit_summary_daily_usage values ('2026-01-31', 99)"
  );
  expect(await dispatchAt(midnight)).toBe(true);
  await db.exec(
    "update github_work_unit_summary_daily_usage set started_requests = 100"
  );
  expect(await dispatchAt("2026-01-31T23:59:59Z")).toBe(false);
  expect(await dispatchAt("2026-02-01T00:00:00Z")).toBe(true);
  await db.exec(`
    truncate github_work_unit_summary_daily_usage;
    insert into github_work_unit_summary_daily_usage
    select date '2026-01-01' + n, 100 from generate_series(0, 29) n;
  `);
  expect(await dispatchAt("2026-01-31T23:59:59Z")).toBe(false);
  expect(await dispatchAt("2026-02-01T00:00:00Z")).toBe(true);
});

test("saved work waits for its next historical slot, even without a live work unit", async () => {
  await db.exec(`
    insert into github_work_unit_summary_daily_usage values ('2026-01-31', 1);
    insert into github_activity_snapshots values (1, '{}', 'a', 'b', 'c');
    delete from github_work_units;
  `);
  expect(await dispatchAt("2026-01-31T00:28:47.999Z")).toBe(false);
  expect(await dispatchAt("2026-01-31T00:28:48Z")).toBe(true);
  await db.exec(
    `update github_activity_snapshots set payload = '{"headline":"done"}'`
  );
  expect(await dispatchAt("2026-01-31T00:30:00Z")).toBe(false);
});

test("an older unit cannot spend the allowance reserved for recent work", async () => {
  await db.exec(`
    update github_work_units set activity_at = '2026-01-30 11:59:59Z';
    insert into github_work_unit_summary_daily_usage values ('2026-01-31', 50);
  `);
  expect(await dispatchAt("2026-01-31T12:00:00Z")).toBe(false);
  expect(await dispatchAt("2026-01-31T12:14:24Z")).toBe(true);
  await db.exec(
    "update github_work_units set activity_at = '2026-01-30 12:00:00Z'"
  );
  expect(await dispatchAt("2026-01-31T12:00:00Z")).toBe(true);
});

test("retry delay, remaining attempts and matching content are required", async () => {
  await db.exec(`
    update github_work_unit_summary_attempts
    set state = 'retryable', started_requests = 1, debounce_until = '2026-01-31 00:15Z';
  `);
  expect(await dispatchAt(midnight)).toBe(false);
  const due = "2026-01-31T00:15:00Z";
  expect(await dispatchAt(due)).toBe(true);
  await db.exec(
    "update github_work_unit_summary_attempts set started_requests = 2"
  );
  expect(await dispatchAt(due)).toBe(false);
  await db.exec(
    "update github_work_unit_summary_attempts set started_requests = 1, outcome_digest = 'obsolete'"
  );
  expect(await dispatchAt(due)).toBe(false);
});

test("expired leases can still be recovered after the daily cap", async () => {
  await db.exec(`
    insert into github_work_unit_summary_daily_usage values ('2026-01-31', 100);
    update github_work_unit_summary_attempts set state = 'processing', lease_until = '2026-01-31 00:01Z';
  `);
  expect(await dispatchAt(midnight)).toBe(false);
  expect(await dispatchAt("2026-01-31T00:01:00Z")).toBe(true);
});

test("the worker can recheck capacity using bound parameters under its claim lock", async () => {
  await db.exec(
    "insert into github_work_unit_summary_daily_usage values ('2026-01-31', 50)"
  );
  const query = new PgDialect().sqlToQuery(
    summaryCapacityAt(sql`${"2026-01-31T12:00:00Z"}::timestamptz`)
  );
  expect((await db.query(query.sql, query.params)).rows).toEqual([
    { daily: 50, monthly: 50, available: true, historical: false },
  ]);
});
