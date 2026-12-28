import { sql } from "drizzle-orm";
import type { SQLWrapper } from "drizzle-orm";

import { githubPushObservations } from "@/db/schema";

// Keep small pushes and all resumable work inline. Only complete histories
// are eligible for sharing, regardless of which worker completed them.
const MIN_SHARED_COMMITS = 64;
const { historyBlocks, knownShas } = githubPushObservations;
const storeBlocks = (shas: SQLWrapper) =>
  sql<number[]>`public.store_github_push_history(${shas})`;

export const completedPushHistory = (shas: readonly string[]) =>
  shas.length < MIN_SHARED_COMMITS
    ? { historyBlocks: null, knownShas: [...shas] }
    : {
        historyBlocks: storeBlocks(sql.param([...shas], knownShas)),
        knownShas: [],
      };

export const pushHistoryShas = sql<
  string[]
>`coalesce(public.read_github_push_history(${historyBlocks}), ${knownShas})`.mapWith(
  knownShas
);

// Bounded and restartable. Skip rows locked by a concurrent promotion.
export const compactPushHistoryBatch = sql`
  with batch as (
    select id from ${githubPushObservations}
    where state = 'complete' and ${historyBlocks} is null
      and cardinality(${knownShas}) >= ${MIN_SHARED_COMMITS}
    order by id limit 24 for update skip locked
  )
  update ${githubPushObservations}
  set history_blocks = ${storeBlocks(knownShas)}, known_shas = '{}'
  where id in (select id from batch)
  returning id
`;
