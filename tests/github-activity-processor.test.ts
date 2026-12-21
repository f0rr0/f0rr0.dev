import {
  afterEach,
  beforeEach,
  describe,
  expect,
  setSystemTime,
  test,
} from "bun:test";
import assert from "node:assert/strict";

import {
  fetchGitHubActivityCommitSource,
  fetchGitHubAssociatedPullRequests,
  fetchGitHubCurrentRefMembership,
  fetchGitHubPushHistorySlice,
  fetchGitHubPullRequestMembership,
  fetchGitHubPullRequestSnapshot,
  fetchGitHubPullRequestMembershipWithToken,
  fetchGitHubPushObservationSource,
  resolveGitHubPullRequestMergeCommits,
} from "../src/lib/github-activity-processor.ts";
import { GitHubRequestDeadlineError } from "../src/lib/github-api.ts";
import { mockFetch, env } from "./helpers.ts";

const originalFetch = globalThis.fetch;
const originalTokens = env.GITHUB_TOKENS;
const originalDefaultToken = env.GITHUB_TOKEN;

const pushCommitValue = (sha: string, login: string, id: number) => ({
  author: { id, login },
  commit: {
    author: { date: "2026-08-28T12:00:00Z" },
    message: `feat: ${login} change`,
  },
  html_url: `https://github.com/example-org/example-repo/commit/${sha}`,
  sha,
});

const restoreEnvironmentValue = (
  name: keyof typeof env,
  value: string | undefined,
  target = env
) => {
  if (value === undefined) {
    Reflect.deleteProperty(target, name);
  } else {
    Reflect.set(target, name, value);
  }
};

beforeEach(() => {
  setSystemTime(new Date("2026-09-29T12:00:00Z"));
  delete env.GITHUB_TOKENS;
  delete env.GITHUB_TOKEN;
});

afterEach(() => {
  setSystemTime();
  globalThis.fetch = originalFetch;
  restoreEnvironmentValue("GITHUB_TOKENS", originalTokens);
  restoreEnvironmentValue("GITHUB_TOKEN", originalDefaultToken);
});

describe("GitHub activity commit acquisition", () => {
  test("accepts an exactly full 3,000-file response and marks the provider cap", async () => {
    const sha = "a".repeat(40);
    const parentSha = "b".repeat(40);
    const filenames = Array.from(
      { length: 3000 },
      (_, index) => `src/file-${String(index).padStart(4, "0")}.ts`
    );
    filenames[0] = "é.ts";
    filenames[1] = "z.ts";
    filenames[2] = "A.ts";
    const requestedPages: number[] = [];

    env.GITHUB_TOKENS = JSON.stringify({ f0rr0: "test-token" });
    globalThis.fetch = mockFetch(async (input) => {
      const url =
        input instanceof Request ? new URL(input.url) : new URL(input);
      expect(url.pathname).toBe(
        `/repos/example-org/example-repo/commits/${sha}`
      );
      const page = Number(url.searchParams.get("page"));
      requestedPages.push(page);
      const offset = (page - 1) * 100;
      return Response.json({
        author: { id: 8_574_219, login: "f0rr0" },
        commit: {
          author: { date: "2026-08-28T12:00:00Z" },
          committer: { date: "2026-08-28T12:01:00Z" },
          message: "feat: process a very large commit",
          tree: { sha: "c".repeat(40) },
        },
        committer: { id: 200, login: "github" },
        files: filenames.slice(offset, offset + 100).map((filename) => ({
          additions: 1,
          deletions: 0,
          filename,
          patch: "@@ -0,0 +1 @@\n+change",
          status: "modified",
        })),
        parents: [{ sha: parentSha }],
        sha,
        stats: { additions: 3000, deletions: 0, total: 3000 },
      });
    });

    const source = await fetchGitHubActivityCommitSource({
      author: "f0rr0" as const,
      committedAt: "2026-08-28T12:00:00.000Z",
      message: "feat: process a very large commit",
      repository: "example-org/example-repo",
      repositoryId: "123",
      sha,
    });

    expect(requestedPages).toEqual(Array.from({ length: 30 }, (_, i) => i + 1));
    expect(source.commit.files).toHaveLength(3000);
    expect(source.commit.providerFileCapReached).toBe(true);
    expect(source.authorUserId).toBe("8574219");
    expect(source.authoredAt).toBe("2026-08-28T12:00:00.000Z");
    expect(source.committerAt).toBe("2026-08-28T12:01:00.000Z");
    expect(source.committerUserId).toBe("200");
    expect(source.commit.files[0]?.filename).toBe("A.ts");
    expect(source.commit.files.at(-2)?.filename).toBe("z.ts");
    expect(source.commit.files.at(-1)?.filename).toBe("é.ts");
  });

  test("requires explicit valid ancestry while accepting a root commit", async () => {
    const sha = "d".repeat(40);
    const ancestryResponses = [undefined, [{ sha: "not-a-sha" }], []];
    let commitReads = 0;
    env.GITHUB_TOKENS = JSON.stringify({ f0rr0: "test-token" });
    globalThis.fetch = mockFetch(async (input) => {
      const url =
        input instanceof Request ? new URL(input.url) : new URL(input);
      expect(url.pathname).toBe(
        `/repos/example-org/example-repo/commits/${sha}`
      );
      const parents = ancestryResponses[commitReads];
      commitReads += 1;
      return Response.json({
        author: { id: 8_574_219, login: "f0rr0" },
        commit: {
          author: { date: "2026-08-28T12:00:00Z" },
          committer: { date: "2026-08-28T12:01:00Z" },
          message: "feat: preserve authoritative ancestry",
          tree: { sha: "e".repeat(40) },
        },
        committer: { id: 200, login: "github" },
        files: [],
        ...(parents === undefined ? {} : { parents }),
        sha,
        stats: { additions: 0, deletions: 0, total: 0 },
      });
    });
    const reference = {
      author: "f0rr0" as const,
      committedAt: "2026-08-28T12:00:00.000Z",
      message: "feat: preserve authoritative ancestry",
      repository: "example-org/example-repo",
      repositoryId: "123",
      sha,
    };

    await assert.rejects(fetchGitHubActivityCommitSource(reference), {
      code: "source_invalid",
    });
    await assert.rejects(fetchGitHubActivityCommitSource(reference), {
      code: "source_invalid",
    });
    const root = await fetchGitHubActivityCommitSource(reference);
    expect(root.commit.parents).toEqual([]);
  });

  test("expands a push durably while retaining only tracked-authored commits", async () => {
    const beforeSha = "1".repeat(40);
    const trackedSha = "3".repeat(40);
    const foreignSha = "4".repeat(40);
    const afterSha = foreignSha;
    env.GITHUB_TOKENS = JSON.stringify({ f0rr0: "test-token" });
    globalThis.fetch = mockFetch(async (input) => {
      const url =
        input instanceof Request ? new URL(input.url) : new URL(input);
      expect(url.pathname).toBe(
        `/repos/example-org/example-repo/compare/${beforeSha}...${afterSha}`
      );
      return Response.json({
        ahead_by: 2,
        total_commits: 2,
        commits: [
          pushCommitValue(trackedSha, "f0rr0", 8_574_219),
          pushCommitValue(foreignSha, "octocat", 200),
        ],
      });
    });

    const source = await fetchGitHubPushObservationSource({
      historySinceAt: new Date("2026-08-01T00:00:00.000Z"),
      historyUntilAt: null,
      account: "f0rr0" as const,
      afterSha,
      beforeSha,
      expectedCommitCount: 2,
      knownShas: [trackedSha, foreignSha],
      observedAt: new Date("2026-08-28T12:00:00.000Z"),
      refName: "refs/heads/main",
      repository: "example-org/example-repo",
      repositoryId: "123",
    });
    expect(source.commitShas).toEqual([trackedSha, foreignSha]);
    expect(source.commits).toHaveLength(1);
    expect(source.commits[0]?.author).toBe("f0rr0");
  });

  test("recovers an exact durable push when the current compare has surplus commits", async () => {
    const beforeSha = "1".repeat(40);
    const firstSha = "2".repeat(40);
    const surplusSha = "3".repeat(40);
    const afterSha = "4".repeat(40);
    const paths: string[] = [];
    env.GITHUB_TOKENS = JSON.stringify({ f0rr0: "test-token" });
    globalThis.fetch = mockFetch(async (input) => {
      const url =
        input instanceof Request ? new URL(input.url) : new URL(input);
      paths.push(url.pathname);
      if (url.pathname.includes("/compare/")) {
        return Response.json({
          ahead_by: 3,
          total_commits: 3,
          commits: [
            pushCommitValue(surplusSha, "octocat", 200),
            pushCommitValue(firstSha, "f0rr0", 8_574_219),
            pushCommitValue(afterSha, "f0rr0", 8_574_219),
          ],
        });
      }
      const sha = url.pathname.split("/").at(-1);
      assert.ok(sha !== undefined);
      return Response.json(pushCommitValue(sha, "f0rr0", 8_574_219));
    });

    const source = await fetchGitHubPushObservationSource({
      historySinceAt: new Date("2026-08-01T00:00:00.000Z"),
      historyUntilAt: null,
      account: "f0rr0" as const,
      afterSha,
      beforeSha,
      expectedCommitCount: 2,
      knownShas: [firstSha, afterSha],
      observedAt: new Date("2026-08-28T12:00:00.000Z"),
      refName: "refs/heads/main",
      repository: "example-org/example-repo",
      repositoryId: "123",
    });

    expect(paths).toEqual([
      `/repos/example-org/example-repo/compare/${beforeSha}...${afterSha}`,
      `/repos/example-org/example-repo/commits/${firstSha}`,
      `/repos/example-org/example-repo/commits/${afterSha}`,
    ]);
    expect(source.commitShas).toEqual([firstSha, afterSha]);
    expect(source.commits.map(({ sha }) => sha)).toEqual([firstSha, afterSha]);
  });

  test("recovers durable members when the current compare has the same count and head", async () => {
    const beforeSha = "1".repeat(40);
    const firstSha = "2".repeat(40);
    const otherSha = "3".repeat(40);
    const afterSha = "4".repeat(40);
    const paths: string[] = [];
    env.GITHUB_TOKENS = JSON.stringify({ f0rr0: "test-token" });
    globalThis.fetch = mockFetch(async (input) => {
      const url =
        input instanceof Request ? new URL(input.url) : new URL(input);
      paths.push(url.pathname);
      if (url.pathname.includes("/compare/")) {
        return Response.json({
          ahead_by: 2,
          total_commits: 2,
          commits: [
            pushCommitValue(otherSha, "octocat", 200),
            pushCommitValue(afterSha, "f0rr0", 8_574_219),
          ],
        });
      }
      const sha = url.pathname.split("/").at(-1);
      assert.ok(sha !== undefined);
      return Response.json(pushCommitValue(sha, "f0rr0", 8_574_219));
    });

    const source = await fetchGitHubPushObservationSource({
      historySinceAt: new Date("2026-08-01T00:00:00.000Z"),
      historyUntilAt: null,
      account: "f0rr0" as const,
      afterSha,
      beforeSha,
      expectedCommitCount: 2,
      knownShas: [firstSha, afterSha],
      observedAt: new Date("2026-08-28T12:00:00.000Z"),
      refName: "refs/heads/main",
      repository: "example-org/example-repo",
      repositoryId: "123",
    });

    expect(paths).toEqual([
      `/repos/example-org/example-repo/compare/${beforeSha}...${afterSha}`,
      `/repos/example-org/example-repo/commits/${firstSha}`,
      `/repos/example-org/example-repo/commits/${afterSha}`,
    ]);
    expect(source.commitShas).toEqual([firstSha, afterSha]);
  });

  test("rejects surplus compare commits without complete durable evidence", async () => {
    const beforeSha = "1".repeat(40);
    const firstSha = "2".repeat(40);
    const surplusSha = "3".repeat(40);
    const afterSha = "4".repeat(40);
    env.GITHUB_TOKENS = JSON.stringify({ f0rr0: "test-token" });
    globalThis.fetch = mockFetch(async () =>
      Response.json({
        ahead_by: 3,
        total_commits: 3,
        commits: [
          pushCommitValue(firstSha, "f0rr0", 8_574_219),
          pushCommitValue(surplusSha, "octocat", 200),
          pushCommitValue(afterSha, "f0rr0", 8_574_219),
        ],
      })
    );

    await assert.rejects(
      fetchGitHubPushObservationSource({
        historySinceAt: new Date("2026-08-01T00:00:00.000Z"),
        historyUntilAt: null,
        account: "f0rr0" as const,
        afterSha,
        beforeSha,
        expectedCommitCount: 2,
        knownShas: [afterSha],
        observedAt: new Date("2026-08-28T12:00:00.000Z"),
        refName: "refs/heads/main",
        repository: "example-org/example-repo",
        repositoryId: "123",
      }),
      { code: "source_incomplete" }
    );
  });

  test("rejects a pushed sequence that contradicts durable commit order", async () => {
    const beforeSha = "1".repeat(40);
    const firstSha = "2".repeat(40);
    const afterSha = "3".repeat(40);
    env.GITHUB_TOKENS = JSON.stringify({ f0rr0: "test-token" });
    globalThis.fetch = mockFetch(async () =>
      Response.json({
        ahead_by: 2,
        total_commits: 2,
        commits: [
          pushCommitValue(firstSha, "f0rr0", 8_574_219),
          pushCommitValue(afterSha, "f0rr0", 8_574_219),
        ],
      })
    );

    await assert.rejects(
      fetchGitHubPushObservationSource({
        historySinceAt: new Date("2026-08-01T00:00:00.000Z"),
        historyUntilAt: null,
        account: "f0rr0" as const,
        afterSha,
        beforeSha,
        expectedCommitCount: 2,
        knownShas: [afterSha, firstSha],
        observedAt: new Date("2026-08-28T12:00:00.000Z"),
        refName: "refs/heads/main",
        repository: "example-org/example-repo",
        repositoryId: "123",
      }),
      { code: "source_incomplete" }
    );
  });

  test("isolates malformed foreign commits and accepts an empty tracked message", async () => {
    const beforeSha = "1".repeat(40);
    const foreignSha = "2".repeat(40);
    const afterSha = "3".repeat(40);
    env.GITHUB_TOKENS = JSON.stringify({ f0rr0: "test-token" });
    globalThis.fetch = mockFetch(async () =>
      Response.json({
        ahead_by: 2,
        total_commits: 2,
        commits: [
          { author: { login: "octocat" }, commit: null, sha: foreignSha },
          {
            author: { id: 8_574_219, login: "f0rr0" },
            commit: {
              author: { date: "2026-08-28T12:01:00Z" },
              message: "",
            },
            sha: afterSha,
          },
        ],
      })
    );

    const observedAt = new Date("2026-08-28T12:34:00.000Z");
    const source = await fetchGitHubPushObservationSource({
      historySinceAt: new Date("2026-08-01T00:00:00.000Z"),
      historyUntilAt: null,
      account: "f0rr0" as const,
      afterSha,
      beforeSha,
      expectedCommitCount: 2,
      knownShas: [foreignSha, afterSha],
      observedAt,
      refName: "refs/heads/main",
      repository: "example-org/example-repo",
      repositoryId: "123",
    });
    expect(source.commitShas).toEqual([foreignSha, afterSha]);
    expect(source.commits).toEqual([
      expect.objectContaining({
        committedAt: "2026-08-28T12:01:00.000Z",
        message: "",
        sha: afterSha,
      }),
    ]);
  });

  test("rejects a tracked commit without a provider timestamp", async () => {
    const beforeSha = "1".repeat(40);
    const afterSha = "2".repeat(40);
    env.GITHUB_TOKENS = JSON.stringify({ f0rr0: "test-token" });
    globalThis.fetch = mockFetch(async () =>
      Response.json({
        ahead_by: 1,
        total_commits: 1,
        commits: [
          {
            author: { id: 8_574_219, login: "f0rr0" },
            commit: { author: { date: "not-a-date" }, message: "change" },
            sha: afterSha,
          },
        ],
      })
    );

    await assert.rejects(
      fetchGitHubPushObservationSource({
        historySinceAt: new Date("2026-08-01T00:00:00.000Z"),
        historyUntilAt: null,
        account: "f0rr0" as const,
        afterSha,
        beforeSha,
        expectedCommitCount: 1,
        knownShas: [afterSha],
        observedAt: new Date("2026-08-28T12:34:00.000Z"),
        refName: "refs/heads/main",
        repository: "example-org/example-repo",
        repositoryId: "123",
      }),
      { code: "source_invalid" }
    );
  });

  test("accepts a ref rewind with no newly reachable commits", async () => {
    const beforeSha = "1".repeat(40);
    const afterSha = "2".repeat(40);
    env.GITHUB_TOKENS = JSON.stringify({ f0rr0: "test-token" });
    globalThis.fetch = mockFetch(async () =>
      Response.json({ ahead_by: 0, commits: [], total_commits: 0 })
    );

    const source = await fetchGitHubPushObservationSource({
      historyUntilAt: null,
      account: "f0rr0" as const,
      afterSha,
      beforeSha,
      expectedCommitCount: null,
      historySinceAt: new Date("2026-08-18T00:00:00.000Z"),
      knownShas: [],
      observedAt: new Date("2026-08-28T12:34:00.000Z"),
      refName: "refs/heads/main",
      repository: "example-org/example-repo",
      repositoryId: "123",
    });
    expect(source).toEqual({ commitShas: [], commits: [] });
  });

  test("falls back to bounded reachable history when a force-push base is gone", async () => {
    const beforeSha = "1".repeat(40);
    const olderSha = "2".repeat(40);
    const afterSha = "3".repeat(40);
    const paths: string[] = [];
    env.GITHUB_TOKENS = JSON.stringify({ f0rr0: "test-token" });
    globalThis.fetch = mockFetch(async (input, init) => {
      const url =
        input instanceof Request ? new URL(input.url) : new URL(input);
      paths.push(url.pathname);
      if (url.pathname.includes("/compare/")) {
        return new Response(null, { status: 404 });
      }
      const request = JSON.parse(await new Response(init?.body).text());
      expect(request.variables.since).toBe("2026-08-18T00:00:00.000Z");
      return Response.json({
        data: {
          repository: {
            object: {
              history: {
                nodes: [
                  {
                    author: { user: { databaseId: 8_574_219, login: "f0rr0" } },
                    authoredDate: "2026-08-28T12:00:00Z",
                    committedDate: "2026-08-28T12:01:00Z",
                    message: "head",
                    oid: afterSha,
                    url: `https://github.com/example-org/example-repo/commit/${afterSha}`,
                  },
                  {
                    author: { user: { databaseId: 200, login: "octocat" } },
                    authoredDate: "2026-08-28T11:00:00Z",
                    committedDate: "2026-08-28T11:01:00Z",
                    message: "older",
                    oid: olderSha,
                    url: `https://github.com/example-org/example-repo/commit/${olderSha}`,
                  },
                ],
                pageInfo: { endCursor: null, hasNextPage: false },
              },
            },
          },
        },
      });
    });

    const source = await fetchGitHubPushObservationSource({
      historyUntilAt: null,
      account: "f0rr0" as const,
      afterSha,
      beforeSha,
      expectedCommitCount: null,
      historySinceAt: new Date("2026-08-18T00:00:00.000Z"),
      knownShas: [],
      observedAt: new Date("2026-08-28T12:34:00.000Z"),
      refName: "refs/heads/main",
      repository: "example-org/example-repo",
      repositoryId: "123",
    });
    expect(paths).toEqual([
      `/repos/example-org/example-repo/compare/${beforeSha}...${afterSha}`,
      "/graphql",
    ]);
    expect(source.commitShas).toEqual([olderSha, afterSha]);
    expect(source.commits.map(({ sha }) => sha)).toEqual([afterSha]);
    expect(source.commits[0]?.committedAt).toBe("2026-08-28T12:01:00.000Z");
  });

  test("bypasses reachable history when exact durable members survive a force-push", async () => {
    const beforeSha = "1".repeat(40);
    const firstSha = "3".repeat(40);
    const afterSha = "4".repeat(40);
    const paths: string[] = [];
    env.GITHUB_TOKENS = JSON.stringify({ f0rr0: "test-token" });
    globalThis.fetch = mockFetch(async (input) => {
      const url =
        input instanceof Request ? new URL(input.url) : new URL(input);
      paths.push(url.pathname);
      if (url.pathname.includes("/compare/")) {
        return new Response(null, { status: 404 });
      }
      expect(url.pathname).not.toBe("/graphql");
      const sha = url.pathname.split("/").at(-1);
      assert.ok(sha !== undefined);
      return Response.json(pushCommitValue(sha, "f0rr0", 8_574_219));
    });

    const source = await fetchGitHubPushObservationSource({
      historyUntilAt: null,
      account: "f0rr0" as const,
      afterSha,
      beforeSha,
      expectedCommitCount: 2,
      historySinceAt: new Date("2026-08-18T00:00:00.000Z"),
      knownShas: [firstSha, afterSha],
      observedAt: new Date("2026-08-28T12:34:00.000Z"),
      refName: "refs/heads/main",
      repository: "example-org/example-repo",
      repositoryId: "123",
    });

    expect(paths).toEqual([
      `/repos/example-org/example-repo/compare/${beforeSha}...${afterSha}`,
      `/repos/example-org/example-repo/commits/${firstSha}`,
      `/repos/example-org/example-repo/commits/${afterSha}`,
    ]);
    expect(source.commitShas).toEqual([firstSha, afterSha]);
  });

  test("rejects an over-cap durable fallback before commit hydration", async () => {
    const beforeSha = "f".repeat(40);
    const knownShas = Array.from({ length: 101 }, (_, index) =>
      (index + 1).toString(16).padStart(40, "0")
    );
    const afterSha = knownShas.at(-1);
    assert.ok(afterSha !== undefined);
    const paths: string[] = [];
    env.GITHUB_TOKENS = JSON.stringify({ f0rr0: "test-token" });
    globalThis.fetch = mockFetch(async (input) => {
      const url =
        input instanceof Request ? new URL(input.url) : new URL(input);
      paths.push(url.pathname);
      return new Response(null, { status: 404 });
    });

    await assert.rejects(
      fetchGitHubPushObservationSource({
        historyUntilAt: null,
        account: "f0rr0" as const,
        afterSha,
        beforeSha,
        expectedCommitCount: knownShas.length,
        historySinceAt: new Date("2026-08-18T00:00:00.000Z"),
        knownShas,
        observedAt: new Date("2026-08-28T12:34:00.000Z"),
        refName: "refs/heads/main",
        repository: "example-org/example-repo",
        repositoryId: "123",
      }),
      { status: 404 }
    );

    expect(paths).toEqual([
      `/repos/example-org/example-repo/compare/${beforeSha}...${afterSha}`,
    ]);
  });

  test("lets another token settle an over-cap exact comparison", async () => {
    const beforeSha = "f".repeat(40);
    const knownShas = Array.from({ length: 101 }, (_, index) =>
      (index + 1).toString(16).padStart(40, "0")
    );
    const afterSha = knownShas.at(-1);
    assert.ok(afterSha !== undefined);
    let calls = 0;
    env.GITHUB_TOKENS = JSON.stringify({
      f0rr0: "first-token",
      yuppiestechdev: "second-token",
    });
    globalThis.fetch = mockFetch(async () => {
      calls += 1;
      if (calls === 1) {
        return new Response(null, { status: 404 });
      }
      return Response.json({
        ahead_by: knownShas.length,
        commits: knownShas.map((sha) =>
          pushCommitValue(sha, "f0rr0", 8_574_219)
        ),
        total_commits: knownShas.length,
      });
    });

    const source = await fetchGitHubPushObservationSource({
      historyUntilAt: null,
      account: "f0rr0" as const,
      afterSha,
      beforeSha,
      expectedCommitCount: knownShas.length,
      historySinceAt: new Date("2026-08-18T00:00:00.000Z"),
      knownShas,
      observedAt: new Date("2026-08-28T12:34:00.000Z"),
      refName: "refs/heads/main",
      repository: "example-org/example-repo",
      repositoryId: "123",
    });

    expect(calls).toBe(2);
    expect(source.commitShas).toEqual(knownShas);
  });

  test("turns an over-cap comparison conflict into a bounded evidence gap", async () => {
    const knownShas = Array.from({ length: 101 }, (_, index) =>
      (index + 1).toString(16).padStart(40, "0")
    );
    const afterSha = knownShas.at(-1);
    assert.ok(afterSha !== undefined);
    let calls = 0;
    env.GITHUB_TOKENS = JSON.stringify({ f0rr0: "test-token" });
    globalThis.fetch = mockFetch(async () => {
      calls += 1;
      return new Response(null, { status: 409 });
    });

    await assert.rejects(
      fetchGitHubPushObservationSource({
        historyUntilAt: null,
        account: "f0rr0" as const,
        afterSha,
        beforeSha: "f".repeat(40),
        expectedCommitCount: knownShas.length,
        historySinceAt: new Date("2026-08-18T00:00:00.000Z"),
        knownShas,
        observedAt: new Date("2026-08-28T12:34:00.000Z"),
        refName: "refs/heads/main",
        repository: "example-org/example-repo",
        repositoryId: "123",
      }),
      { code: "source_incomplete" }
    );

    expect(calls).toBe(1);
  });

  test("preserves retryable GraphQL metadata for an over-cap exact new branch", async () => {
    const knownShas = Array.from({ length: 101 }, (_, index) =>
      (index + 1).toString(16).padStart(40, "0")
    );
    const afterSha = knownShas.at(-1);
    assert.ok(afterSha !== undefined);
    env.GITHUB_TOKENS = JSON.stringify({ f0rr0: "test-token" });
    globalThis.fetch = mockFetch(async () =>
      Response.json(
        {
          errors: [
            {
              extensions: { code: "RATE_LIMITED" },
              message: "rate limited",
            },
          ],
        },
        { headers: { "retry-after": "120" } }
      )
    );

    await assert.rejects(
      fetchGitHubPushObservationSource({
        historyUntilAt: null,
        account: "f0rr0" as const,
        afterSha,
        beforeSha: "0".repeat(40),
        expectedCommitCount: knownShas.length,
        historySinceAt: new Date("2026-08-18T00:00:00.000Z"),
        knownShas,
        observedAt: new Date("2026-08-28T12:34:00.000Z"),
        refName: "refs/heads/main",
        repository: "example-org/example-repo",
        repositoryId: "123",
      }),
      {
        code: "source_incomplete",
        kind: "rate_limited",
        retryable: true,
        retryAt: new Date("2026-09-29T12:02:00Z"),
      }
    );
  });

  test("bounds a new branch by the observed count without slicing history", async () => {
    const olderSha = "1".repeat(40);
    const afterSha = "2".repeat(40);
    env.GITHUB_TOKENS = JSON.stringify({ f0rr0: "test-token" });
    globalThis.fetch = mockFetch(async (input, init) => {
      const url =
        input instanceof Request ? new URL(input.url) : new URL(input);
      expect(url.pathname).toBe("/graphql");
      expect(init?.method).toBe("POST");
      const request = JSON.parse(await new Response(init?.body).text());
      expect(request.variables.pageSize).toBe(2);
      expect(request.variables.since).toBeNull();
      expect(request.variables.until).toBeNull();
      return Response.json({
        data: {
          repository: {
            object: {
              history: {
                nodes: [
                  {
                    author: { user: { databaseId: 8_574_219, login: "f0rr0" } },
                    authoredDate: "2026-08-28T12:00:00Z",
                    committedDate: "2026-08-28T12:01:00Z",
                    message: "head",
                    oid: afterSha,
                    url: `https://github.com/example-org/example-repo/commit/${afterSha}`,
                  },
                  {
                    author: { user: { databaseId: 200, login: "octocat" } },
                    authoredDate: "2026-08-28T11:00:00Z",
                    committedDate: "2026-08-28T11:01:00Z",
                    message: "older",
                    oid: olderSha,
                    url: `https://github.com/example-org/example-repo/commit/${olderSha}`,
                  },
                ],
                pageInfo: { endCursor: null, hasNextPage: true },
              },
            },
          },
        },
      });
    });

    const source = await fetchGitHubPushObservationSource({
      historyUntilAt: null,
      account: "f0rr0" as const,
      afterSha,
      beforeSha: "0".repeat(40),
      expectedCommitCount: 2,
      historySinceAt: new Date("2026-08-18T00:00:00.000Z"),
      knownShas: [olderSha, afterSha],
      observedAt: new Date("2026-08-28T12:00:00.000Z"),
      refName: "refs/heads/new",
      repository: "example-org/example-repo",
      repositoryId: "123",
    });
    expect(source.commitShas).toEqual([olderSha, afterSha]);
    expect(source.commits.map(({ sha }) => sha)).toEqual([afterSha]);
  });

  test("walks new-ref history back to the fixed timeline boundary", async () => {
    const olderSha = "1".repeat(40);
    const middleSha = "2".repeat(40);
    const afterSha = "3".repeat(40);
    const cursors: (string | null)[] = [];
    env.GITHUB_TOKENS = JSON.stringify({ f0rr0: "test-token" });
    globalThis.fetch = mockFetch(async (_input, init) => {
      const request = JSON.parse(await new Response(init?.body).text());
      cursors.push(request.variables.cursor);
      expect(request.variables.pageSize).toBe(100);
      expect(request.variables.since).toBe("2026-08-18T00:00:00.000Z");
      expect(request.variables.until).toBeNull();
      const secondPage = request.variables.cursor === "page-2";
      return Response.json({
        data: {
          repository: {
            object: {
              history: secondPage
                ? {
                    nodes: [
                      {
                        author: { user: { databaseId: 200, login: "octocat" } },
                        authoredDate: "2026-08-28T10:00:00Z",
                        committedDate: "2026-08-28T10:01:00Z",
                        message: "older",
                        oid: olderSha,
                        url: `https://github.com/example-org/example-repo/commit/${olderSha}`,
                      },
                    ],
                    pageInfo: { endCursor: null, hasNextPage: false },
                  }
                : {
                    nodes: [
                      {
                        author: {
                          user: { databaseId: 8_574_219, login: "f0rr0" },
                        },
                        authoredDate: "2026-08-28T12:00:00Z",
                        committedDate: "2026-08-28T12:01:00Z",
                        message: "head",
                        oid: afterSha,
                        url: `https://github.com/example-org/example-repo/commit/${afterSha}`,
                      },
                      {
                        author: {
                          user: { databaseId: 8_574_219, login: "f0rr0" },
                        },
                        authoredDate: "2026-08-28T11:00:00Z",
                        committedDate: "2026-08-28T11:01:00Z",
                        message: "middle",
                        oid: middleSha,
                        url: `https://github.com/example-org/example-repo/commit/${middleSha}`,
                      },
                    ],
                    pageInfo: {
                      endCursor: "page-2",
                      hasNextPage: true,
                    },
                  },
            },
          },
        },
      });
    });

    const source = await fetchGitHubPushObservationSource({
      historyUntilAt: null,
      account: "f0rr0" as const,
      afterSha,
      beforeSha: "0".repeat(40),
      expectedCommitCount: null,
      historySinceAt: new Date("2026-08-18T00:00:00.000Z"),
      knownShas: [],
      observedAt: new Date("2026-08-28T12:00:00.000Z"),
      refName: "refs/heads/new",
      repository: "example-org/example-repo",
      repositoryId: "123",
    });
    expect(cursors).toEqual([null, "page-2"]);
    expect(source.commitShas).toEqual([olderSha, middleSha, afterSha]);
    expect(source.commits.map(({ sha }) => sha)).toEqual([middleSha, afterSha]);
  });

  test("backfills a closed date window without requiring the current ref head", async () => {
    const rangedSha = "4".repeat(40);
    const afterSha = "5".repeat(40);
    env.GITHUB_TOKENS = JSON.stringify({ f0rr0: "test-token" });
    globalThis.fetch = mockFetch(async (_input, init) => {
      const request = JSON.parse(await new Response(init?.body).text());
      expect(request.variables.since).toBe("2026-07-01T00:00:00.000Z");
      expect(request.variables.until).toBe("2026-07-31T23:59:59.999Z");
      return Response.json({
        data: {
          repository: {
            object: {
              history: {
                nodes: [
                  {
                    author: { user: { databaseId: 8_574_219, login: "f0rr0" } },
                    authoredDate: "2026-07-15T12:00:00Z",
                    committedDate: "2026-07-15T12:01:00Z",
                    message: "historical change",
                    oid: rangedSha,
                    url: `https://github.com/example-org/example-repo/commit/${rangedSha}`,
                  },
                ],
                pageInfo: { endCursor: null, hasNextPage: false },
              },
            },
          },
        },
      });
    });

    const source = await fetchGitHubPushObservationSource({
      account: "f0rr0" as const,
      afterSha,
      beforeSha: "0".repeat(40),
      expectedCommitCount: null,
      historySinceAt: new Date("2026-07-01T00:00:00.000Z"),
      historyUntilAt: new Date("2026-07-31T23:59:59.999Z"),
      knownShas: [],
      observedAt: new Date("2026-08-29T12:00:00.000Z"),
      refName: "refs/heads/main",
      repository: "example-org/example-repo",
      repositoryId: "123",
    });
    expect(source.commitShas).toEqual([rangedSha]);
    expect(source.commits.map(({ sha }) => sha)).toEqual([rangedSha]);
  });

  test("accepts a ref whose reachable history predates the boundary", async () => {
    const afterSha = "4".repeat(40);
    env.GITHUB_TOKENS = JSON.stringify({ f0rr0: "test-token" });
    globalThis.fetch = mockFetch(async (_input, init) => {
      const request = JSON.parse(await new Response(init?.body).text());
      expect(request.variables.since).toBe("2026-08-18T00:00:00.000Z");
      return Response.json({
        data: {
          repository: {
            object: {
              history: {
                nodes: [],
                pageInfo: { endCursor: null, hasNextPage: false },
              },
            },
          },
        },
      });
    });

    const source = await fetchGitHubPushObservationSource({
      account: "f0rr0" as const,
      afterSha,
      beforeSha: "0".repeat(40),
      expectedCommitCount: null,
      historySinceAt: new Date("2026-08-18T00:00:00.000Z"),
      historyUntilAt: null,
      knownShas: [],
      observedAt: new Date("2026-08-28T12:00:00.000Z"),
      refName: "refs/heads/old",
      repository: "example-org/example-repo",
      repositoryId: "123",
    });
    expect(source).toEqual({ commitShas: [], commits: [] });
  });
});

describe("GitHub pull request merge commit resolution", () => {
  test("batches node IDs and returns authoritative merge commits in input order", async () => {
    const firstSha = "6".repeat(40);
    const secondSha = "7".repeat(40);
    let calls = 0;
    globalThis.fetch = mockFetch(async (input, init) => {
      calls += 1;
      const url =
        input instanceof Request ? new URL(input.url) : new URL(input);
      expect(url.pathname).toBe("/graphql");
      expect(init?.method).toBe("POST");
      const request = JSON.parse(await new Response(init?.body).text());
      expect(request.variables.ids).toEqual(["PR_first", "PR_second"]);
      return Response.json({
        data: {
          nodes: [
            {
              __typename: "PullRequest",
              id: "PR_second",
              mergeCommit: { oid: secondSha },
              merged: true,
            },
            {
              __typename: "PullRequest",
              id: "PR_first",
              mergeCommit: { oid: firstSha },
              merged: true,
            },
          ],
        },
      });
    });

    expect(
      await resolveGitHubPullRequestMergeCommits(
        ["PR_first", "PR_second"],
        "test-token"
      )
    ).toEqual([
      { mergeCommitSha: firstSha, nodeId: "PR_first" },
      { mergeCommitSha: secondSha, nodeId: "PR_second" },
    ]);
    expect(calls).toBe(1);
  });

  test("resolves an authoritative null merge commit for a rebase merge", async () => {
    globalThis.fetch = mockFetch(async () =>
      Response.json({
        data: {
          nodes: [
            {
              __typename: "PullRequest",
              id: "PR_pending",
              mergeCommit: null,
              merged: true,
            },
          ],
        },
      })
    );

    expect(
      await resolveGitHubPullRequestMergeCommits(["PR_pending"], "test-token")
    ).toEqual([{ mergeCommitSha: null, nodeId: "PR_pending" }]);
  });

  test("rejects HTTP-200 GraphQL errors instead of consuming partial data", async () => {
    globalThis.fetch = mockFetch(async () =>
      Response.json({
        data: {
          nodes: [
            {
              __typename: "PullRequest",
              id: "PR_partial",
              mergeCommit: { oid: "8".repeat(40) },
              merged: true,
            },
          ],
        },
        errors: [{ message: "Resolver timed out", type: "INTERNAL" }],
      })
    );

    await assert.rejects(
      resolveGitHubPullRequestMergeCommits(["PR_partial"], "test-token"),
      {
        code: "source_incomplete",
        kind: "partial_response",
        retryable: true,
      }
    );
  });

  test("classifies HTTP-200 GraphQL rate limits with their reset time", async () => {
    const resetAt = new Date("2026-08-30T18:00:00.000Z");
    globalThis.fetch = mockFetch(async () =>
      Response.json(
        {
          data: null,
          errors: [
            { message: "API rate limit exceeded", type: "RATE_LIMITED" },
          ],
        },
        {
          headers: {
            "x-ratelimit-remaining": "0",
            "x-ratelimit-reset": String(resetAt.getTime() / 1000),
          },
        }
      )
    );

    await assert.rejects(
      resolveGitHubPullRequestMergeCommits(["PR_limited"], "test-token"),
      {
        code: "source_incomplete",
        kind: "rate_limited",
        retryable: true,
        retryAt: resetAt,
      }
    );
  });

  test("waits at least one minute for a headerless GraphQL secondary limit", async () => {
    const requestedAt = Date.now();
    globalThis.fetch = mockFetch(async () =>
      Response.json({
        data: null,
        errors: [{ message: "Secondary rate limit exceeded" }],
      })
    );

    await assert.rejects(
      resolveGitHubPullRequestMergeCommits(
        ["PR_secondary_limited"],
        "test-token"
      ),
      {
        name: "GitHubGraphQlResponseError",
        code: "source_incomplete",
        kind: "rate_limited",
        retryable: true,
        retryAt: new Date(requestedAt + 60_000),
      }
    );
  });

  test("defers GraphQL access loss without declaring source evidence invalid", async () => {
    globalThis.fetch = mockFetch(async () =>
      Response.json({
        data: null,
        errors: [{ message: "Resource not accessible", type: "FORBIDDEN" }],
      })
    );

    await assert.rejects(
      resolveGitHubPullRequestMergeCommits(["PR_hidden"], "test-token"),
      {
        code: "source_incomplete",
        kind: "access_denied",
        retryable: true,
      }
    );
  });
});

describe("GitHub pull request acquisition", () => {
  const repository = {
    full_name: "example-org/example-repo",
    html_url: "https://github.com/example-org/example-repo",
    id: 123,
    owner: {
      avatar_url: "https://avatars.githubusercontent.com/u/123?v=4",
      id: 123,
      login: "example-org",
      type: "Organization",
    },
    private: false,
    visibility: "public",
  };
  const baseSha = "e".repeat(40);
  const memberShas = ["f".repeat(40), "1".repeat(40)];
  const headSha = memberShas.at(-1);
  assert.ok(headSha !== undefined);
  const pullRequest = {
    base: { ref: "main", repo: repository, sha: baseSha },
    body: "Adds the public activity worker.",
    closed_at: null,
    commits: memberShas.length,
    created_at: "2026-08-27T10:00:00Z",
    draft: false,
    head: { ref: "feature/worker", repo: repository, sha: headSha },
    html_url: "https://github.com/example-org/example-repo/pull/7",
    id: 700,
    merged: false,
    merged_at: null,
    node_id: "PR_node_700",
    number: 7,
    state: "open",
    title: "Build a durable activity worker",
    updated_at: "2026-08-28T10:00:00Z",
    user: { id: 900, login: "other-maintainer" },
  };
  const authoritativeMergeSha = "2".repeat(40);
  const rest2026MergedPullRequest = {
    ...pullRequest,
    closed_at: "2026-08-28T11:00:00Z",
    merged: true,
    merged_at: "2026-08-28T11:00:00Z",
    state: "closed",
    updated_at: "2026-08-28T11:00:00Z",
  };

  test("rejects an invalid associated-PR item instead of completing empty", async () => {
    env.GITHUB_TOKENS = JSON.stringify({ f0rr0: "test-token" });
    globalThis.fetch = mockFetch(async () =>
      Response.json([{ ...pullRequest, node_id: null }])
    );

    await assert.rejects(
      fetchGitHubAssociatedPullRequests({
        author: "f0rr0" as const,
        committedAt: "2026-08-28T12:00:00.000Z",
        message: "feat: reject ambiguous PR evidence",
        repository: repository.full_name,
        repositoryId: String(repository.id),
        sha: "3".repeat(40),
      }),
      { code: "source_invalid" }
    );
  });

  test("resolves an associated REST 2026 merged PR through GraphQL", async () => {
    expect(Object.hasOwn(rest2026MergedPullRequest, "merge_commit_sha")).toBe(
      false
    );
    env.GITHUB_TOKENS = JSON.stringify({ f0rr0: "test-token" });
    globalThis.fetch = mockFetch(async (input) => {
      const url =
        input instanceof Request ? new URL(input.url) : new URL(input);
      if (url.pathname === "/graphql") {
        return Response.json({
          data: {
            nodes: [
              {
                __typename: "PullRequest",
                id: pullRequest.node_id,
                mergeCommit: { oid: authoritativeMergeSha },
                merged: true,
              },
            ],
          },
        });
      }
      return Response.json([rest2026MergedPullRequest]);
    });

    const [associated] = await fetchGitHubAssociatedPullRequests({
      author: "f0rr0" as const,
      committedAt: "2026-08-28T12:00:00.000Z",
      message: "feat: resolve merged PR identity",
      repository: repository.full_name,
      repositoryId: String(repository.id),
      sha: "4".repeat(40),
    });
    expect(associated?.mergeCommitSha).toBe(authoritativeMergeSha);
  });

  test("resolves an authoritative merge SHA for REST 2026 snapshots", async () => {
    env.GITHUB_TOKENS = JSON.stringify({ f0rr0: "test-token" });
    const requestedPaths: string[] = [];
    globalThis.fetch = mockFetch(async (input) => {
      const url =
        input instanceof Request ? new URL(input.url) : new URL(input);
      requestedPaths.push(url.pathname);
      if (url.pathname === "/graphql") {
        return Response.json({
          data: {
            nodes: [
              {
                __typename: "PullRequest",
                id: pullRequest.node_id,
                mergeCommit: { oid: authoritativeMergeSha },
                merged: true,
              },
            ],
          },
        });
      }
      return Response.json(rest2026MergedPullRequest);
    });

    const snapshot = await fetchGitHubPullRequestSnapshot({
      account: "f0rr0" as const,
      number: 7,
      repository: repository.full_name,
      repositoryId: String(repository.id),
    });
    expect(snapshot.pullRequest.mergeCommitSha).toBe(authoritativeMergeSha);
    expect(requestedPaths).toEqual([
      `/repos/${repository.full_name}/pulls/7`,
      "/graphql",
    ]);
  });

  test("preserves an authoritative null merge SHA for a rebase merge", async () => {
    env.GITHUB_TOKENS = JSON.stringify({ f0rr0: "test-token" });
    globalThis.fetch = mockFetch(async (input) => {
      const url =
        input instanceof Request ? new URL(input.url) : new URL(input);
      if (url.pathname === "/graphql") {
        return Response.json({
          data: {
            nodes: [
              {
                __typename: "PullRequest",
                id: pullRequest.node_id,
                mergeCommit: null,
                merged: true,
              },
            ],
          },
        });
      }
      return Response.json(rest2026MergedPullRequest);
    });

    const snapshot = await fetchGitHubPullRequestSnapshot({
      account: "f0rr0" as const,
      number: 7,
      repository: repository.full_name,
      repositoryId: String(repository.id),
    });
    expect(snapshot.pullRequest.mergeCommitSha).toBeNull();
  });

  test("retains tracked PR commits at their committer timestamp", async () => {
    const sha = headSha;
    globalThis.fetch = mockFetch(async () =>
      Response.json([
        {
          author: { id: 8_574_219, login: "f0rr0" },
          commit: {
            author: { date: "2026-08-01T09:00:00Z" },
            committer: { date: "2026-08-01T12:00:00Z" },
            message: "feat: retain the provider timestamp",
          },
          sha,
        },
      ])
    );

    const membership = await fetchGitHubPullRequestMembershipWithToken(
      {
        account: "f0rr0" as const,
        number: 7,
        repository: repository.full_name,
        repositoryId: String(repository.id),
      },
      1,
      "test-token",
      { expectedHeadSha: sha }
    );
    expect(membership).toMatchObject({
      commits: [
        {
          committedAt: "2026-08-01T12:00:00.000Z",
          sha,
        },
      ],
      membershipComplete: true,
    });
  });

  test("does not accept PR membership before pagination terminates", async () => {
    let calls = 0;
    globalThis.fetch = mockFetch(async (input) => {
      calls += 1;
      const url = new URL(input instanceof Request ? input.url : input);
      const next = new URL(url);
      next.searchParams.set("page", String(calls + 1));
      assert.ok(headSha !== undefined);
      return Response.json([pushCommitValue(headSha, "f0rr0", 8_574_219)], {
        headers: { link: `<${next.href}>; rel="next"` },
      });
    });

    const membership = await fetchGitHubPullRequestMembershipWithToken(
      {
        account: "f0rr0" as const,
        number: 7,
        repository: repository.full_name,
        repositoryId: String(repository.id),
      },
      1,
      "test-token",
      { expectedHeadSha: headSha }
    );

    expect(calls).toBe(3);
    expect(membership.membershipComplete).toBe(false);
  });

  test("accepts an upstream PR discovered from a fork commit", async () => {
    const commitSha = "9".repeat(40);
    const forkRepository = {
      full_name: "f0rr0/example-repo-fork",
      html_url: "https://github.com/f0rr0/example-repo-fork",
      id: 456,
      owner: {
        avatar_url: "https://avatars.githubusercontent.com/u/456?v=4",
        id: 456,
        login: "f0rr0",
        type: "User",
      },
      private: false,
      visibility: "public",
    };
    const upstreamPullRequest = {
      ...pullRequest,
      head: {
        ref: "feature/worker",
        repo: forkRepository,
        sha: headSha,
      },
    };
    env.GITHUB_TOKENS = JSON.stringify({ f0rr0: "test-token" });
    globalThis.fetch = mockFetch(async (input) => {
      const url =
        input instanceof Request ? new URL(input.url) : new URL(input);
      expect(url.pathname).toBe(
        `/repos/${forkRepository.full_name}/commits/${commitSha}/pulls`
      );
      return Response.json([upstreamPullRequest]);
    });

    const [associated] = await fetchGitHubAssociatedPullRequests({
      author: "f0rr0" as const,
      committedAt: "2026-08-28T12:00:00.000Z",
      message: "feat: contribute through a fork",
      repository: forkRepository.full_name,
      repositoryId: String(forkRepository.id),
      sha: commitSha,
    });
    expect(associated?.repository.id).toBe("123");
    expect(associated?.repository.ownerLogin).toBe("example-org");
    expect(associated?.repository.visibility).toBe("public");
    expect(associated?.headRepository?.id).toBe("456");
    expect(associated?.headRepository?.ownerLogin).toBe("f0rr0");
  });

  test("unions associated PR visibility across both tracked identities", async () => {
    const commitSha = "8".repeat(40);
    env.GITHUB_TOKENS = JSON.stringify({
      f0rr0: "f0-token",
      yuppiestechdev: "yuppies-token",
    });
    let calls = 0;
    globalThis.fetch = mockFetch(async () => {
      calls += 1;
      return Response.json(calls === 1 ? [] : [pullRequest]);
    });

    const associated = await fetchGitHubAssociatedPullRequests({
      author: "f0rr0" as const,
      committedAt: "2026-08-28T12:00:00.000Z",
      message: "feat: visible through the second identity",
      repository: repository.full_name,
      repositoryId: String(repository.id),
      sha: commitSha,
    });
    expect(calls).toBe(2);
    expect(associated.map(({ nodeId }) => nodeId)).toEqual([
      pullRequest.node_id,
    ]);
  });

  test("discovers associated tracked pull requests and reconciles membership", async () => {
    const commitSha = "a".repeat(40);
    const requestedPaths: string[] = [];
    env.GITHUB_TOKENS = JSON.stringify({ f0rr0: "test-token" });
    globalThis.fetch = mockFetch(async (input) => {
      const url =
        input instanceof Request ? new URL(input.url) : new URL(input);
      requestedPaths.push(url.pathname);
      if (url.pathname.endsWith(`/commits/${commitSha}/pulls`)) {
        return Response.json([pullRequest]);
      }
      if (url.pathname.endsWith("/pulls/7")) {
        return Response.json(pullRequest);
      }
      if (url.pathname.endsWith("/pulls/7/commits")) {
        return Response.json(memberShas.map((sha) => ({ sha })));
      }
      return Response.json({ message: "not found" }, { status: 404 });
    });

    const associated = await fetchGitHubAssociatedPullRequests({
      author: "f0rr0" as const,
      committedAt: "2026-08-28T12:00:00.000Z",
      message: "feat: build the worker",
      repository: "example-org/example-repo",
      repositoryId: "123",
      sha: commitSha,
    });
    expect(associated).toHaveLength(1);
    expect(associated[0]?.id).toBe("700");
    expect(associated[0]?.title).toBe("Build a durable activity worker");

    const reference = {
      account: "f0rr0" as const,
      number: 7,
      repository: "example-org/example-repo",
      repositoryId: "123",
    };
    const snapshot = await fetchGitHubPullRequestSnapshot(reference);
    const membership = await fetchGitHubPullRequestMembership(
      reference,
      snapshot.expectedCommitCount,
      {
        commitRepository:
          snapshot.pullRequest.headRepository ??
          snapshot.pullRequest.baseRepository,
        expectedBaseSha: snapshot.pullRequest.baseSha,
        expectedHeadSha: snapshot.pullRequest.headSha,
      }
    );
    expect(membership.commitShas).toEqual(memberShas);
    expect(membership.membershipComplete).toBe(true);
    expect(snapshot.pullRequest.headSha).toBe(headSha);
    expect(requestedPaths).toEqual([
      `/repos/${repository.full_name}/commits/${commitSha}/pulls`,
      `/repos/${repository.full_name}/pulls/7`,
      `/repos/${repository.full_name}/pulls/7/commits`,
    ]);
  });

  test("recovers an incomplete bounded PR response from its pinned comparison", async () => {
    const requestedPaths: string[] = [];
    globalThis.fetch = mockFetch(async (input) => {
      const url = new URL(input instanceof Request ? input.url : input);
      requestedPaths.push(url.pathname);
      if (url.pathname.endsWith("/pulls/7/commits")) {
        return Response.json([{ sha: memberShas[0] }]);
      }
      if (
        url.pathname ===
        `/repos/${repository.full_name}/compare/${baseSha}...${headSha}`
      ) {
        return Response.json({
          ahead_by: 2,
          commits: memberShas.map((sha) =>
            pushCommitValue(sha, "f0rr0", 8_574_219)
          ),
          total_commits: 2,
        });
      }
      return Response.json({ message: "not found" }, { status: 404 });
    });

    const membership = await fetchGitHubPullRequestMembershipWithToken(
      {
        account: "f0rr0" as const,
        number: 7,
        repository: repository.full_name,
        repositoryId: String(repository.id),
      },
      memberShas.length,
      "test-token",
      { expectedBaseSha: baseSha, expectedHeadSha: headSha }
    );

    expect(membership.commitShas).toEqual(memberShas);
    expect(membership.membershipComplete).toBe(true);
    expect(requestedPaths).toEqual([
      `/repos/${repository.full_name}/pulls/7/commits`,
      `/repos/${repository.full_name}/compare/${baseSha}...${headSha}`,
    ]);
  });

  test("uses a complete paginated comparison beyond the PR commit cap", async () => {
    env.GITHUB_TOKENS = JSON.stringify({ f0rr0: "test-token" });
    const comparePages: number[] = [];
    globalThis.fetch = mockFetch(async (input) => {
      const url =
        input instanceof Request ? new URL(input.url) : new URL(input);
      if (url.pathname.endsWith("/pulls/7")) {
        return Response.json({ ...pullRequest, commits: 368 });
      }
      if (
        url.pathname ===
          `/repos/${repository.full_name}/compare/${baseSha}...${headSha}` ||
        url.pathname ===
          `/repositories/${String(repository.id)}/compare/${baseSha}...${headSha}`
      ) {
        const page = Number(url.searchParams.get("page") ?? "1");
        comparePages.push(page);
        const count = page < 4 ? 100 : 68;
        const commits = Array.from({ length: count }, (_, index) =>
          pushCommitValue(
            ((page - 1) * 100 + index + 10_000).toString(16).padStart(40, "0"),
            "f0rr0",
            8_574_219
          )
        );
        if (page === 4) {
          const lastCommit = commits.at(-1);
          assert.ok(lastCommit !== undefined);
          lastCommit.sha = headSha;
        }
        return Response.json(
          { ahead_by: 368, commits, total_commits: 368 },
          {
            headers:
              page < 4
                ? {
                    link: `<https://api.github.com/repositories/${String(repository.id)}/compare/${baseSha}...${headSha}?per_page=100&page=${String(page + 1)}>; rel="next"`,
                  }
                : undefined,
          }
        );
      }
      return Response.json({ message: "not found" }, { status: 404 });
    });

    const reference = {
      account: "f0rr0" as const,
      number: 7,
      repository: "example-org/example-repo",
      repositoryId: "123",
    };
    const snapshot = await fetchGitHubPullRequestSnapshot(reference);
    const membership = await fetchGitHubPullRequestMembership(
      reference,
      snapshot.expectedCommitCount,
      {
        commitRepository:
          snapshot.pullRequest.headRepository ??
          snapshot.pullRequest.baseRepository,
        expectedBaseSha: snapshot.pullRequest.baseSha,
        expectedHeadSha: snapshot.pullRequest.headSha,
      }
    );
    expect(membership.commitShas).toHaveLength(368);
    expect(membership.membershipComplete).toBe(true);
    expect(membership.commitShas.at(-1)).toBe(headSha);
    expect(membership.commits[0]?.committedAt).toBe("2026-08-28T12:00:00.000Z");
    expect(comparePages).toEqual([1, 2, 3, 4]);
  });

  test("rejects a truncated comparison instead of accepting partial membership", async () => {
    const commits = Array.from({ length: 250 }, (_, index) =>
      pushCommitValue(
        (index + 20_000).toString(16).padStart(40, "0"),
        "f0rr0",
        8_574_219
      )
    );
    globalThis.fetch = mockFetch(async (input) => {
      const url = new URL(input instanceof Request ? input.url : input);
      expect(url.pathname).toBe(
        `/repos/${repository.full_name}/compare/${baseSha}...${headSha}`
      );
      return Response.json({
        ahead_by: 251,
        commits,
        total_commits: 251,
      });
    });

    await assert.rejects(
      fetchGitHubPullRequestMembershipWithToken(
        {
          account: "f0rr0" as const,
          number: 7,
          repository: repository.full_name,
          repositoryId: String(repository.id),
        },
        251,
        "test-token",
        { expectedBaseSha: baseSha, expectedHeadSha: headSha }
      ),
      { code: "source_incomplete" }
    );
  });

  test("rejects comparison links that skip a page", async () => {
    const commits = Array.from({ length: 100 }, (_, index) =>
      pushCommitValue(
        (index + 30_000).toString(16).padStart(40, "0"),
        "f0rr0",
        8_574_219
      )
    );
    globalThis.fetch = mockFetch(async () =>
      Response.json(
        { ahead_by: 251, commits, total_commits: 251 },
        {
          headers: {
            link: `<https://api.github.com/repositories/${String(repository.id)}/compare/${baseSha}...${headSha}?per_page=100&page=3>; rel="next"`,
          },
        }
      )
    );

    await assert.rejects(
      fetchGitHubPullRequestMembershipWithToken(
        {
          account: "f0rr0" as const,
          number: 7,
          repository: repository.full_name,
          repositoryId: String(repository.id),
        },
        251,
        "test-token",
        { expectedBaseSha: baseSha, expectedHeadSha: headSha }
      ),
      { code: "source_invalid" }
    );
  });
});

describe("GitHub activity provider deadlines", () => {
  test("propagates one absolute deadline through every worker acquisition path", async () => {
    env.GITHUB_TOKENS = JSON.stringify({ f0rr0: "test-token" });
    let calls = 0;
    globalThis.fetch = mockFetch(async () => {
      calls += 1;
      return Response.json({});
    });
    const deadlineAt = Date.now() - 1;
    const commit = {
      author: "f0rr0" as const,
      committedAt: "2026-08-28T12:00:00.000Z",
      message: "feat: enforce the worker deadline",
      repository: "example-org/example-repo",
      repositoryId: "123",
      sha: "2".repeat(40),
    };
    const pullRequest = {
      account: "f0rr0" as const,
      number: 7,
      repository: "example-org/example-repo",
      repositoryId: "123",
    };
    const observation = {
      account: "f0rr0" as const,
      afterSha: "2".repeat(40),
      beforeSha: "1".repeat(40),
      expectedCommitCount: 1,
      historySinceAt: new Date("2026-08-01T00:00:00.000Z"),
      historyUntilAt: null,
      knownShas: ["2".repeat(40)],
      observedAt: new Date("2026-08-28T12:00:00.000Z"),
      refName: "refs/heads/main",
      repository: "example-org/example-repo",
      repositoryId: "123",
    };

    const callsWithDeadline = [
      async () => await fetchGitHubActivityCommitSource(commit, { deadlineAt }),
      async () =>
        await fetchGitHubPushObservationSource(observation, { deadlineAt }),
      async () =>
        await fetchGitHubAssociatedPullRequests(commit, { deadlineAt }),
      async () =>
        await fetchGitHubPullRequestSnapshot(pullRequest, { deadlineAt }),
      async () =>
        await fetchGitHubPullRequestMembershipWithToken(
          pullRequest,
          1,
          "test-token",
          { deadlineAt }
        ),
    ];
    for (const call of callsWithDeadline) {
      await assert.rejects(call(), GitHubRequestDeadlineError);
    }
    expect(calls).toBe(0);
  });
});

describe("resumable current-head history", () => {
  const headSha = "a".repeat(40);
  const olderSha = "b".repeat(40);
  const row = {
    account: "f0rr0",
    coverageSinceAt: new Date("2026-08-01T00:00:00Z"),
    headSha,
    observedAt: new Date("2026-09-01T00:00:00Z"),
    progress: null,
    refName: "refs/heads/main",
    repository: "f0rr0/example",
    repositoryId: "1",
  } as const;

  const page = (oid: string, endCursor: string | null, tracked = false) =>
    Response.json({
      data: {
        repository: {
          object: {
            history: {
              nodes: [
                {
                  author: { user: { databaseId: tracked ? 8_574_219 : 100 } },
                  committedDate: "2026-08-29T00:00:00Z",
                  message: tracked ? "tracked" : "untracked text",
                  oid,
                },
              ],
              pageInfo: { endCursor, hasNextPage: endCursor !== null },
            },
          },
        },
      },
    });

  beforeEach(() => {
    env.GITHUB_TOKENS = JSON.stringify({ f0rr0: "test-token" });
  });

  test("a verified linear extension stops on the old tip, while merges and gaps keep scanning", async () => {
    const base = "c".repeat(40);
    const reference = { ...row, previousHeadSha: base };
    for (const kind of ["linear", "merge", "gap", "missing", "cycle"]) {
      let calls = 0;
      globalThis.fetch = mockFetch(async (_, init) => {
        const { variables } = JSON.parse(await new Response(init?.body).text());
        calls += 1;
        if (calls > 1) {
          expect(variables.checkParents).toBe(false);
          return page("d".repeat(40), null);
        }
        expect(variables.checkParents).toBe(true);
        const first = await page(headSha, "older", true).json();
        const { nodes } = first.data.repository.object.history;
        nodes[0].parents = {
          totalCount: kind === "merge" ? 2 : 1,
          nodes: [
            { oid: kind === "gap" ? base.replaceAll("c", "e") : olderSha },
          ],
        };
        nodes.push({
          ...nodes[0],
          oid: olderSha,
          parents:
            kind === "missing"
              ? null
              : {
                  totalCount: 1,
                  nodes: [{ oid: kind === "cycle" ? headSha : base }],
                },
        });
        return Response.json(first);
      });
      const result = await fetchGitHubCurrentRefMembership(reference);
      assert.ok("commits" in result);
      if (kind === "linear") {
        expect(calls).toBe(1);
        expect(result.extendsHeadSha).toBe(base);
        expect(result.commits.map(({ sha }) => sha)).toEqual([
          olderSha,
          headSha,
        ]);
      } else {
        expect(calls).toBe(2);
        expect(result.extendsHeadSha).toBeUndefined();
        expect(result.commitShas).toEqual(["d".repeat(40), olderSha, headSha]);
      }
    }
  });

  test("a deadline saves only complete pages and the next claim resumes in order", async () => {
    const cursors: (string | null)[] = [];
    globalThis.fetch = mockFetch(async (_, init) => {
      const { variables } = JSON.parse(await new Response(init?.body).text());
      cursors.push(variables.cursor);
      if (variables.cursor === null) {
        setSystemTime(Date.now() + 2000);
        return page(headSha, "older");
      }
      return page(olderSha, null, true);
    });
    const first = await fetchGitHubCurrentRefMembership(row, {
      deadlineAt: Date.now() + 1000,
    });
    assert.ok("progress" in first);
    expect(JSON.stringify(first.progress)).not.toContain("untracked text");
    expect(first.progress.commitShas).toEqual([headSha]);
    const next = await fetchGitHubCurrentRefMembership({
      ...row,
      progress: first.progress,
    });
    assert.ok("commits" in next);
    expect(next.commitShas).toEqual([olderSha, headSha]);
    expect(next.commits.map(({ sha }) => sha)).toEqual([olderSha]);
    expect(cursors).toEqual([null, "older"]);
  });

  test("a sparse push resumes from its pinned history without rereading pages", async () => {
    const cursors: (string | null)[] = [];
    globalThis.fetch = mockFetch(async (_, init) => {
      const { variables } = JSON.parse(await new Response(init?.body).text());
      cursors.push(variables.cursor);
      return variables.cursor === null
        ? page(headSha, "older")
        : page(olderSha, null, true);
    });
    const push = {
      ...row,
      afterSha: headSha,
      beforeSha: "0".repeat(40),
      expectedCommitCount: null,
      historySinceAt: row.coverageSinceAt,
      historyUntilAt: null,
      knownShas: [],
      historyProgress: null,
    };
    const first = await fetchGitHubPushHistorySlice(push, {
      yieldAt: Date.now(),
    });
    assert.ok("progress" in first);
    const next = await fetchGitHubPushHistorySlice(
      { ...push, historyProgress: first.progress },
      {}
    );
    assert.ok("commits" in next);
    expect(next.commitShas).toEqual([olderSha, headSha]);
    expect(next.commits.map(({ sha }) => sha)).toEqual([olderSha]);
    expect(cursors).toEqual([null, "older"]);
  });

  test("an aborted response body resumes from the preceding complete page", async () => {
    let calls = 0;
    globalThis.fetch = mockFetch(async () => {
      calls += 1;
      if (calls === 1) {
        return page(headSha, "older");
      }
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.error(
              new DOMException("body interrupted", "AbortError")
            );
          },
        })
      );
    });
    const first = await fetchGitHubCurrentRefMembership(row);
    assert.ok("progress" in first);
    expect(first.progress.cursors).toEqual(["older"]);
    await assert.rejects(
      fetchGitHubCurrentRefMembership({ ...row, progress: first.progress }),
      GitHubRequestDeadlineError
    );
  });

  test("a new coverage boundary restarts history and a cyclic cursor never publishes", async () => {
    const cursors: (string | null)[] = [];
    globalThis.fetch = mockFetch(async (_, init) => {
      const { variables } = JSON.parse(await new Response(init?.body).text());
      cursors.push(variables.cursor);
      return page(variables.cursor === null ? headSha : olderSha, "older");
    });
    const first = await fetchGitHubCurrentRefMembership(row, {
      yieldAt: Date.now(),
    });
    assert.ok("progress" in first);
    const resumed = { ...row, progress: first.progress };
    await assert.rejects(
      fetchGitHubCurrentRefMembership(resumed),
      /ended new-branch history/u
    );
    await fetchGitHubCurrentRefMembership(
      { ...resumed, coverageSinceAt: new Date("2026-07-01") },
      { yieldAt: Date.now() }
    );
    expect(cursors).toEqual([null, "older", null]);
    await assert.rejects(
      fetchGitHubCurrentRefMembership(resumed, { deadlineAt: Date.now() }),
      GitHubRequestDeadlineError
    );
  });
});
