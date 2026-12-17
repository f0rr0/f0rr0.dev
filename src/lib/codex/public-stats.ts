import "server-only";
import { cache } from "react";

import { tokenPreferences } from "@/content/tokens";
import { isDatabaseConfigured } from "@/db/client";
import {
  readClosedCodexHistory,
  readCodexPublicRevision,
  readCodexPublicViews,
} from "@/lib/codex/public-stats-store";
import type { ClosedCodexHistory } from "@/lib/codex/public-stats-store";
import { reportOperationalError } from "@/lib/operational-error";
import { codexPublicationDue } from "@/lib/public-page-store";
import {
  tokenDetailsVersion,
  tokenPreviewVersion,
} from "@/lib/public-page-versions";
import { readPublicSnapshot } from "@/lib/public-snapshot";
import { readRuntimeCache, writeRuntimeCache } from "@/lib/runtime-cache";
import { preparePageRefresh } from "@/lib/warm-public-pages";

type PublicViews = Awaited<ReturnType<typeof readCodexPublicViews>>;
const preferencesKey = JSON.stringify(tokenPreferences);
const viewsKey = (
  today: string,
  revision: Pick<PublicViews, "viewsRevision" | "historyRevision">
) =>
  JSON.stringify([
    "public-codex-v2",
    today,
    preferencesKey,
    revision.viewsRevision,
    revision.historyRevision,
  ]);
const historyKey = (today: string, historyRevision: string) =>
  JSON.stringify(["codex-closed-history-v3", today, historyRevision]);

const getViews = cache(async () => {
  if (!tokenPreferences.enabled || !isDatabaseConfigured()) {
    return null;
  }
  const today = new Date().toISOString().slice(0, 10);
  const fallbackKey = JSON.stringify([
    "public-codex-fallback-v2",
    today,
    preferencesKey,
  ]);
  const fallbackRead = readRuntimeCache<PublicViews>(fallbackKey);
  const cacheWrites: Promise<void>[] = [];
  let bodyRead: Promise<PublicViews> | undefined;
  const readBody = async (closed?: ClosedCodexHistory) =>
    await (bodyRead ??= readCodexPublicViews(today, closed));
  const healthyRead = (async () => {
    const revision = await readCodexPublicRevision(today);
    const fallback = await fallbackRead;
    const covers = (value: PublicViews | null) =>
      value !== null &&
      BigInt(value.viewsRevision) >= BigInt(revision.viewsRevision) &&
      BigInt(value.historyRevision) >= BigInt(revision.historyRevision);
    let value = covers(fallback)
      ? fallback
      : await readRuntimeCache<PublicViews>(viewsKey(today, revision));
    if (!covers(value)) {
      let closed = await readRuntimeCache<ClosedCodexHistory>(
        historyKey(today, revision.historyRevision)
      );
      if (closed === null) {
        closed = await readClosedCodexHistory(today);
        cacheWrites.push(
          writeRuntimeCache(
            historyKey(today, closed.historyRevision),
            closed,
            86_400
          )
        );
      }
      value = await readBody(closed);
      // Both store reads stamp their actual transaction revision. A publication
      // between reads must never put newer data under an older revision key.
      cacheWrites.push(writeRuntimeCache(viewsKey(today, value), value, 900));
    }
    if (value === null) {
      throw new Error("Missing Codex public views");
    }
    if (
      fallback?.viewsRevision !== value.viewsRevision ||
      fallback.historyRevision !== value.historyRevision
    ) {
      cacheWrites.push(writeRuntimeCache(fallbackKey, value));
    }
    return value;
  })();
  try {
    const views = await readPublicSnapshot(async () => await healthyRead);
    // Cache writes are optional, and must not trigger an older outage snapshot.
    await Promise.all(cacheWrites);
    return views;
  } catch (error) {
    reportOperationalError("public_codex_stats", error);
    const fallback = await fallbackRead;
    if (fallback !== null) {
      return fallback;
    }
    try {
      // Keep a cold timeout on the same history/body read already in flight.
      const views = await healthyRead;
      await Promise.all(cacheWrites);
      return views;
    } catch {
      try {
        const value = await readBody();
        await writeRuntimeCache(fallbackKey, value);
        return value;
      } catch {
        return null;
      }
    }
  }
});

export const getPublicCodexStats = async () =>
  (await getViews())?.views.stats ?? null;
const tokenPageFrom = (snapshot: PublicViews | null) => {
  const views = snapshot?.views;
  const data = {
    stats: views?.stats ?? null,
    weekDetails: views?.details[7] ?? null,
    details: views?.details[30] ?? null,
    historyDetails:
      tokenPreferences.historyDays > 30
        ? (views?.details[tokenPreferences.historyDays] ?? null)
        : null,
  };
  return { data, version: tokenDetailsVersion(data) };
};

export const getPublicTokenPage = async () => tokenPageFrom(await getViews());

export const publishCodexStats = async (deadlineAt: number) => {
  await preparePageRefresh(
    "codex",
    async () => {
      if (!(await codexPublicationDue())) {
        return null;
      }
      const codexDay = new Date().toISOString().slice(0, 10);
      const snapshot = await getViews();
      if (snapshot === null) {
        return null;
      }
      const {
        data: { stats },
        version,
      } = tokenPageFrom(snapshot);
      return {
        revision: snapshot.viewsRevision,
        stamps: { codexDay },
        versions: {
          ...(tokenPreferences.homepagePreview && stats !== null
            ? { "/": tokenPreviewVersion(stats) }
            : {}),
          "/tokens": version,
        },
      };
    },
    deadlineAt
  );
};
