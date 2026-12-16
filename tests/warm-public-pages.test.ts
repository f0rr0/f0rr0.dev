import { afterEach, expect, mock, spyOn, test } from "bun:test";

import * as publication from "../src/lib/public-page-store";
import type { PageRefresh } from "../src/lib/public-page-store";
import { CANONICAL_SITE_URL } from "../src/lib/site-url";
import {
  preparePageRefresh,
  warmPublicPage,
} from "../src/lib/warm-public-pages";
import { env, mockFetch } from "./helpers";

const original = env.VERCEL_ENV;
const claim: PageRefresh = {
  path: "/",
  versions: { github: "abc", codex: "def", visibility: "9007199254740993" },
  urgent: false,
  token: "lease",
};
const current =
  '<main data-github-version="abc" data-codex-version="def" data-feed-revision="9007199254740993"></main>';

afterEach(() => {
  env.VERCEL_ENV = original;
});

test("production queues only successful, bounded reads without failing ingestion", async () => {
  const queue = spyOn(publication, "requestPageRefresh").mockResolvedValue();
  const late = Promise.withResolvers<{
    versions: { "/": string };
    revision: string;
  }>();
  const read = mock(async () => await late.promise);
  try {
    env.VERCEL_ENV = "preview";
    await preparePageRefresh("github", read, Date.now() + 10_000);
    env.VERCEL_ENV = "production";
    await preparePageRefresh("github", read, 0);
    expect(read).not.toHaveBeenCalled();
    await preparePageRefresh("github", read, Date.now() + 1050);
    await preparePageRefresh("github", async () => null, Date.now() + 10_000);
    expect(queue).not.toHaveBeenCalled();
    late.resolve({ versions: { "/": "abc" }, revision: "1" });
    await preparePageRefresh("github", read, Date.now() + 10_000);
    expect(queue.mock.calls).toEqual([
      ["github", { "/": "abc" }, "1", undefined],
    ]);
    queue.mockRejectedValueOnce(new Error("offline"));
    await preparePageRefresh("github", read, Date.now() + 10_000);
    expect(queue).toHaveBeenCalledTimes(2);
  } finally {
    late.resolve({ versions: { "/": "abc" }, revision: "1" });
    queue.mockRestore();
  }
});

test("only production can warm a canonical page and only matching, complete HTML succeeds", async () => {
  const request = spyOn(globalThis, "fetch").mockImplementation(
    mockFetch(async () => new Response(current))
  );
  try {
    for (const deployment of ["preview", "development", undefined] as const) {
      env.VERCEL_ENV = deployment;
      expect(await warmPublicPage(claim, Date.now() + 10_000)).toBe(false);
    }
    env.VERCEL_ENV = "production";
    expect(await warmPublicPage(claim, 0)).toBe(false);
    expect(request).not.toHaveBeenCalled();
    expect(await warmPublicPage(claim, Date.now() + 10_000)).toBe(true);
    const [[url, options]] = request.mock.calls;
    expect(url instanceof URL ? url.href : url).toBe(`${CANONICAL_SITE_URL}/`);
    expect(options?.cache).toBe("no-store");
    expect(options?.redirect).toBe("error");
    expect(options?.signal).toBeInstanceOf(AbortSignal);
    for (const response of [
      new Response("fallback"),
      new Response(current.replace("abc", "old")),
      new Response(current.replace("def", "old")),
      new Response(current.replace("993", "992")),
      new Response(current, { status: 503 }),
    ]) {
      request.mockResolvedValueOnce(response);
      expect(await warmPublicPage(claim, Date.now() + 10_000)).toBe(false);
    }
    request.mockRejectedValueOnce(new Error("offline"));
    expect(await warmPublicPage(claim, Date.now() + 10_000)).toBe(false);
  } finally {
    request.mockRestore();
  }
});

test("page warming aborts within the remaining invocation time", async () => {
  env.VERCEL_ENV = "production";
  const timeout = spyOn(AbortSignal, "timeout");
  const request = spyOn(globalThis, "fetch").mockImplementation(
    mockFetch(async (_, options) => {
      const response = Promise.withResolvers<Response>();
      options?.signal?.addEventListener(
        "abort",
        () => {
          response.reject(new Error("deadline"));
        },
        { once: true }
      );
      return await response.promise;
    })
  );
  try {
    expect(await warmPublicPage(claim, Date.now() + 50)).toBe(false);
    expect(request).toHaveBeenCalledTimes(1);
    const [[duration]] = timeout.mock.calls;
    expect(duration).toBeGreaterThan(0);
    expect(duration).toBeLessThanOrEqual(50);
  } finally {
    request.mockRestore();
    timeout.mockRestore();
  }
});
