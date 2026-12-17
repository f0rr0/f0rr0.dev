import { afterEach, describe, expect, test } from "bun:test";
import assert from "node:assert/strict";

import type { GitHubRepositoryInventoryFacts } from "../src/lib/github-commits-core.ts";
import {
  collectAccessibleGitHubRepositories,
  collectCompleteGitHubHeads,
  collectGitHubRepositoryRefPage,
} from "../src/lib/github-reconciliation.ts";
import { mockFetch } from "./helpers.ts";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

const repository = {
  default_branch: "main",
  description: "A private example repository.",
  full_name: "example-org/example-repo",
  homepage: "https://example.com/project",
  html_url: "https://github.com/example-org/example-repo",
  id: 123,
  owner: {
    avatar_url: "https://avatars.githubusercontent.com/u/456?v=4",
    id: 456,
    login: "example-org",
    type: "Organization",
  },
  private: true,
  pushed_at: "2026-08-20T00:00:00Z",
  topics: ["typescript", "example"],
  visibility: "private",
};

const repositoryFacts: GitHubRepositoryInventoryFacts = {
  defaultBranch: "main",
  description: "A private example repository.",
  fullName: "example-org/example-repo",
  homepageUrl: "https://example.com/project",
  htmlUrl: "https://github.com/example-org/example-repo",
  id: "123",
  ownerAvatarUrl: "https://avatars.githubusercontent.com/u/456?v=4",
  ownerId: "456",
  ownerLogin: "example-org",
  ownerType: "Organization",
  pushedAt: "2026-08-20T00:00:00.000Z",
  topics: ["example", "typescript"],
  visibility: "private",
};

describe("GitHub repository reconciliation", () => {
  test("enumerates every repository affiliation available to the token", async () => {
    globalThis.fetch = mockFetch(async (input) => {
      const url =
        input instanceof Request ? new URL(input.url) : new URL(input);
      expect(url.pathname).toBe("/user/repos");
      expect(url.searchParams.get("affiliation")).toBe(
        "owner,collaborator,organization_member"
      );
      expect(url.searchParams.get("visibility")).toBe("all");
      expect(url.searchParams.get("per_page")).toBe("100");
      return Response.json([repository]);
    });

    expect(await collectAccessibleGitHubRepositories("token")).toEqual([
      repositoryFacts,
    ]);
  });

  test("fetches one opaque repository ID even when its push predates the global cutoff", async () => {
    globalThis.fetch = mockFetch(async (input) => {
      const url =
        input instanceof Request ? new URL(input.url) : new URL(input);
      expect(url.pathname).toBe("/repositories/123");
      return Response.json(repository);
    });

    expect(
      await collectAccessibleGitHubRepositories("token", "123", {
        pushedSinceAt: new Date("2026-09-01T00:00:00.000Z"),
      })
    ).toEqual([repositoryFacts]);
  });

  test("rejects sparse repository responses instead of inventing summary context", async () => {
    globalThis.fetch = mockFetch(async () =>
      Response.json([{ ...repository, topics: undefined }])
    );

    await assert.rejects(
      collectAccessibleGitHubRepositories("token"),
      /invalid repository response/u
    );
  });

  test("bounds a historical inventory to repositories pushed since the window began", async () => {
    globalThis.fetch = mockFetch(async () =>
      Response.json([
        repository,
        {
          ...repository,
          full_name: "example-org/stale-repo",
          html_url: "https://github.com/example-org/stale-repo",
          id: 124,
          pushed_at: "2026-07-31T23:59:59Z",
        },
        {
          ...repository,
          full_name: "example-org/empty-repo",
          html_url: "https://github.com/example-org/empty-repo",
          id: 125,
          pushed_at: null,
        },
      ])
    );

    expect(
      await collectAccessibleGitHubRepositories("token", null, {
        pushedSinceAt: new Date("2026-08-01T00:00:00.000Z"),
      })
    ).toEqual([repositoryFacts]);
  });

  test("rejects a next inventory page that drops the access constraints", async () => {
    let requests = 0;
    globalThis.fetch = mockFetch(async () => {
      requests += 1;
      return Response.json([repository], {
        headers: {
          link: '<https://api.github.com/user/repos?page=2&per_page=100>; rel="next"',
        },
      });
    });

    await assert.rejects(
      collectAccessibleGitHubRepositories("token"),
      TypeError
    );
    expect(requests).toBe(1);
  });

  test("collects current heads without scanning tags", async () => {
    const headSha = "a".repeat(40);
    const paths: string[] = [];
    globalThis.fetch = mockFetch(async (input) => {
      const url =
        input instanceof Request ? new URL(input.url) : new URL(input);
      paths.push(`${url.pathname}?${url.searchParams.toString()}`);
      if (url.pathname.endsWith("/branches")) {
        return Response.json([
          {
            commit: { sha: headSha },
            name: "main",
          },
        ]);
      }
      throw new Error(`Unexpected GitHub path: ${url.pathname}`);
    });

    expect(
      await collectGitHubRepositoryRefPage(repositoryFacts, "head", "token", {
        page: 1,
      })
    ).toEqual({
      nextPage: null,
      refs: [{ headSha, kind: "head", refName: "refs/heads/main" }],
    });
    expect(paths).toEqual([
      "/repos/example-org/example-repo/branches?per_page=100&page=1",
    ]);
  });

  test("follows every branch page without imposing a completeness cap", async () => {
    const firstSha = "d".repeat(40);
    const secondSha = "e".repeat(40);
    const pages: string[] = [];
    globalThis.fetch = mockFetch(async (input) => {
      const url =
        input instanceof Request ? new URL(input.url) : new URL(input);
      pages.push(`${url.pathname}:${url.searchParams.get("page")}`);
      if (
        url.pathname.endsWith("/branches") &&
        url.searchParams.get("page") === "1"
      ) {
        return Response.json([{ commit: { sha: firstSha }, name: "first" }], {
          headers: {
            link: `<https://api.github.com/repos/example-org/example-repo/branches?per_page=100&page=2>; rel="next"`,
          },
        });
      }
      if (url.pathname.endsWith("/branches")) {
        return Response.json([{ commit: { sha: secondSha }, name: "second" }]);
      }
      return Response.json([]);
    });

    const first = await collectGitHubRepositoryRefPage(
      repositoryFacts,
      "head",
      "token",
      { page: 1 }
    );
    const second = await collectGitHubRepositoryRefPage(
      repositoryFacts,
      "head",
      "token",
      { page: 2 }
    );
    expect(first).toEqual({
      nextPage: 2,
      refs: [{ headSha: firstSha, kind: "head", refName: "refs/heads/first" }],
    });
    expect(second).toEqual({
      nextPage: null,
      refs: [
        { headSha: secondSha, kind: "head", refName: "refs/heads/second" },
      ],
    });
    expect(pages).toEqual([
      "/repos/example-org/example-repo/branches:1",
      "/repos/example-org/example-repo/branches:2",
    ]);
  });
});
test("a single query accepts only complete branch lists for the expected repositories", async () => {
  const sha = "a".repeat(40);
  const a = { name: "main", target: { oid: sha } };
  const complete = {
    nodes: [a],
    totalCount: 1,
    pageInfo: { hasNextPage: false },
  };
  const repositories = Array.from({ length: 7 }, (_, i) => ({
    ...repositoryFacts,
    fullName: `example/repo${i}`,
    id: String(i + 1),
  }));
  const result = (i: number, refs: unknown) => ({
    nameWithOwner: repositories[i].fullName,
    databaseId: i + 1,
    refs,
  });
  const data = {
    r0: result(0, complete),
    r1: result(1, { ...complete, pageInfo: { hasNextPage: true } }),
    r2: result(2, { ...complete, totalCount: 2 }),
    r3: { ...result(3, complete), databaseId: 999 },
    r4: result(4, { ...complete, nodes: [a, a], totalCount: 2 }),
    r5: result(5, { ...complete, nodes: [], totalCount: 0 }),
    r6: null,
  };
  let calls = 0;
  globalThis.fetch = mockFetch(async (url, options) => {
    calls++;
    expect(url instanceof URL ? url.href : url).toBe(
      "https://api.github.com/graphql"
    );
    const { variables, query } = JSON.parse(
      typeof options?.body === "string" ? options.body : ""
    );
    expect(variables.name0).toBe("repo0");
    expect(query).not.toContain("example");
    return Response.json({ data });
  });
  const pages = await collectCompleteGitHubHeads(
    repositories,
    "token",
    Date.now() + 5000
  );
  expect(calls).toBe(1);
  expect([...pages.keys()]).toEqual(["1", "4", "6"]);
  expect(pages.get("4")).toBeNull();
  expect(pages.get("1")?.refs).toEqual([
    { headSha: sha, kind: "head", refName: "refs/heads/main" },
  ]);
  expect(pages.get("6")?.refs).toEqual([]);
  for (const body of [
    { data, errors: [{ message: "partial" }] },
    {
      data: {
        r0: result(0, { ...complete, nodes: [{ name: "main", target: null }] }),
      },
    },
  ]) {
    globalThis.fetch = mockFetch(async () => Response.json(body));
    expect(
      (
        await collectCompleteGitHubHeads(
          repositories,
          "token",
          Date.now() + 5000
        )
      ).size
    ).toBe(0);
  }
  globalThis.fetch = mockFetch(async () =>
    Response.json({
      data,
      errors: [{ type: "RATE_LIMITED", message: "API rate limit exceeded" }],
    })
  );
  await assert.rejects(
    collectCompleteGitHubHeads(repositories, "token", Date.now() + 5000),
    /rate limited/u
  );
  globalThis.fetch = mockFetch(async () => new Response(null, { status: 429 }));
  await assert.rejects(
    collectCompleteGitHubHeads(repositories, "token", Date.now() + 5000),
    /HTTP 429/u
  );
});
