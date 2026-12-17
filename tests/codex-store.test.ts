import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
import assert from "node:assert/strict";

import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

import * as database from "../src/db/client";
import { utcOffset } from "../src/lib/codex/analytics";
import { createCodexAccountSnapshot } from "../src/lib/codex/stats";
import {
  claimCodexAccount,
  releaseCodexAccount,
  saveCodexAccount,
} from "../src/lib/codex/store";

const db = new PGlite();
const auth = JSON.stringify({
  auth_mode: "chatgpt",
  tokens: {
    account_id: "provider-one",
    access_token: "test-access",
    refresh_token: "test-refresh",
  },
});
beforeAll(async () => {
  await db.exec(`
    create schema vault;
    create table vault.decrypted_secrets(name text,decrypted_secret text);
    create table codex_accounts(
      id text primary key, enabled boolean default true, provider_account_id text unique,
      sync_token uuid,sync_until timestamptz,snapshot jsonb,snapshot_at timestamptz
    );
    create table codex_usage_days(account_id text, day date, payload jsonb, recorded_at timestamptz default now(),primary key(account_id,day));
    insert into codex_accounts(id) values ('one');
    insert into vault.decrypted_secrets values ('codex_auth_one','${auth}');
  `);
  for (const name of [
    "0029_codex_public_revisions",
    "0034_codex_content_revisions",
  ]) {
    await db.exec(await Bun.file(`drizzle/${name}.sql`).text());
  }
}, 20_000);
afterAll(async () => {
  await db.close();
});

const revision = async () =>
  (
    await db.query<{ n: number }>(
      "select revision::int n from codex_public_revisions where scope='views'"
    )
  ).rows[0].n;

test("timestamp-only polls still advance the ledger, and the next correction changes the public revision", async () => {
  const get = spyOn(database, "getDatabase").mockReturnValue(
    drizzle(db) as unknown as ReturnType<typeof database.getDatabase>
  );
  try {
    const account = await claimCodexAccount("one");
    if (!account) {
      throw new Error("Missing test account");
    }
    const day = new Date().toISOString().slice(0, 10);
    const yesterday = utcOffset(day, -1);
    const closed = utcOffset(day, -2);
    const snapshot = (hour: string, value: number) => {
      const result = createCodexAccountSnapshot({ stats: {} }, {});
      result.dailyUsageBuckets = [closed, yesterday, day].map((startDate) => ({
        startDate,
        tokens: value,
      }));
      const timestamp = `${day}T${hour}:00:00Z`;
      result.analytics = {
        plugins: {
          start: yesterday,
          end: day,
          fetchedAt: timestamp,
          response: {
            data_freshness_ts: timestamp,
            data: [yesterday, day].map((date) => ({
              date,
              plugin_usage_overviews: [
                { plugin_name: "tool", invocation_counts: value },
              ],
            })),
          },
        },
      };
      return result;
    };
    await saveCodexAccount(account, auth, snapshot("01", 1));
    const first = await revision();
    expect(first).toBeGreaterThan(0);
    await saveCodexAccount(account, auth, snapshot("02", 1));
    expect(await revision()).toBe(first);
    expect(
      (
        await db.query(
          "select payload#>>'{analytics,plugins,fetchedAt}' as fetched from codex_usage_days where day=$1",
          [day]
        )
      ).rows
    ).toEqual([{ fetched: `${day}T02:00:00Z` }]);
    await saveCodexAccount(account, auth, snapshot("03", 2));
    expect(await revision()).toBe(first + 2);
    expect(
      (
        await db.query(
          "select payload#>>'{dailyUsageBuckets,0,tokens}' as value from codex_usage_days order by day"
        )
      ).rows
    ).toEqual([{ value: "1" }, { value: "2" }, { value: "2" }]);
    await db.query(
      "update codex_usage_days set payload=jsonb_set(payload,'{analytics,plugins,response,data,0,plugin_usage_overviews,0,invocation_counts}','3') where day=$1",
      [day]
    );
    expect(await revision()).toBe(first + 3);
    await db.query("delete from codex_usage_days where day=$1", [closed]);
    expect(await revision()).toBe(first + 4);
    await releaseCodexAccount(account);
    await assert.rejects(
      saveCodexAccount(account, auth, snapshot("04", 3)),
      /expired/u
    );
    const reclaimed = await claimCodexAccount("one");
    if (!reclaimed) {
      throw new Error("Missing account lease");
    }
    await releaseCodexAccount(reclaimed);
    await db.exec("update codex_accounts set provider_account_id='wrong'");
    await assert.rejects(claimCodexAccount("one"), /identity changed/u);
    expect(
      (await db.query("select sync_token from codex_accounts")).rows
    ).toEqual([{ sync_token: null }]);
  } finally {
    get.mockRestore();
  }
});
