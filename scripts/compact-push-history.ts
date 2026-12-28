import { closeDatabase, getDatabase } from "../src/db/client";
import { compactPushHistoryBatch } from "../src/lib/github-push-history";

try {
  const db = getDatabase();
  let total = 0;
  while (true) {
    const { rows } = await db.execute(compactPushHistoryBatch);
    if (rows.length === 0) {
      break;
    }
    total += rows.length;
  }
  console.log(`Compacted ${total} completed push histories.`);
} finally {
  await closeDatabase();
}
