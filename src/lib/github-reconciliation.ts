import {
  githubGraphQlPayloadFrom,
  GitHubGraphQlResponseError,
} from "@/lib/github-activity-processor";
import {
  fetchGitHub,
  GitHubResponseError,
  githubApiUrl,
  nextGitHubPage,
} from "@/lib/github-api";
import {
  commitShaFrom,
  repositoryInventoryFactsFrom,
  repositoryIdFrom,
} from "@/lib/github-commits-core";
import type {
  GitHubRepositoryFacts,
  GitHubRepositoryInventoryFacts,
} from "@/lib/github-commits-core";
import type { GitHubRepositoryRefSnapshot } from "@/lib/github-commits-store";

const GITHUB_PAGE_SIZE = 100;

type JsonObject = Record<string, unknown>;

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const compareStrings = (left: string, right: string) =>
  left < right ? -1 : left > right ? 1 : 0;

const repositoryApiPath = (repository: string, suffix: string) => {
  const [owner, name, ...rest] = repository.split("/");
  if (owner === undefined || name === undefined || rest.length > 0) {
    throw new TypeError("GitHub returned an invalid repository name.");
  }
  return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}${suffix}`;
};

const fetchJson = async (
  url: URL,
  token: string,
  options: { deadlineAt?: number } = {}
) => {
  const response = await fetchGitHub(url, {
    deadlineAt: options.deadlineAt,
    token,
  });
  return { payload: (await response.json()) as unknown, response };
};

const nextRepositoryInventoryPage = (
  response: Response,
  currentPage: number
) => {
  const next = nextGitHubPage(response);
  if (next === null) {
    return null;
  }
  if (
    next.origin !== "https://api.github.com" ||
    next.pathname !== "/user/repos" ||
    next.searchParams.get("affiliation") !==
      "owner,collaborator,organization_member" ||
    next.searchParams.get("direction") !== "asc" ||
    next.searchParams.get("page") !== String(currentPage + 1) ||
    next.searchParams.get("per_page") !== String(GITHUB_PAGE_SIZE) ||
    next.searchParams.get("sort") !== "full_name" ||
    next.searchParams.get("visibility") !== "all"
  ) {
    throw new TypeError("GitHub returned invalid repository pagination.");
  }
  return next;
};

const fetchRepositoryInventory = async (
  initialUrl: URL,
  token: string,
  options: { deadlineAt?: number } = {}
) => {
  const values: unknown[] = [];
  const visited = new Set<string>();
  let url: URL | null = initialUrl;
  let page = 1;
  while (url !== null) {
    if (visited.has(url.href)) {
      throw new TypeError("GitHub returned cyclic pagination links.");
    }
    visited.add(url.href);
    const result = await fetchJson(url, token, options);
    if (!Array.isArray(result.payload)) {
      throw new TypeError("GitHub returned an invalid paginated response.");
    }
    values.push(...result.payload);
    url = nextRepositoryInventoryPage(result.response, page);
    page += 1;
  }
  return values;
};

export const collectAccessibleGitHubRepositories = async (
  token: string,
  repositoryId: string | null = null,
  options: { deadlineAt?: number; pushedSinceAt?: Date } = {}
) => {
  if (
    options.pushedSinceAt !== undefined &&
    Number.isNaN(options.pushedSinceAt.getTime())
  ) {
    throw new RangeError("The GitHub repository activity cutoff is invalid.");
  }
  if (repositoryId !== null) {
    const { payload } = await fetchJson(
      githubApiUrl(`/repositories/${encodeURIComponent(repositoryId)}`),
      token,
      options
    );
    const facts = repositoryInventoryFactsFrom(payload);
    if (facts === null) {
      throw new TypeError("GitHub returned an invalid repository response.");
    }
    return [facts];
  }
  const url = githubApiUrl("/user/repos");
  url.searchParams.set("affiliation", "owner,collaborator,organization_member");
  url.searchParams.set("direction", "asc");
  url.searchParams.set("per_page", String(GITHUB_PAGE_SIZE));
  url.searchParams.set("page", "1");
  url.searchParams.set("sort", "full_name");
  url.searchParams.set("visibility", "all");
  const values = await fetchRepositoryInventory(url, token, options);
  const repositories = new Map<string, GitHubRepositoryInventoryFacts>();
  for (const value of values) {
    const repository = repositoryInventoryFactsFrom(value);
    if (repository === null) {
      throw new TypeError("GitHub returned an invalid repository response.");
    }
    if (options.pushedSinceAt !== undefined) {
      if (repository.pushedAt === null) {
        continue;
      }
      const pushedDate = new Date(repository.pushedAt);
      if (pushedDate < options.pushedSinceAt) {
        continue;
      }
    }
    const existing = repositories.get(repository.id);
    if (existing !== undefined && existing.fullName !== repository.fullName) {
      throw new TypeError("GitHub returned conflicting repository identities.");
    }
    repositories.set(repository.id, repository);
  }
  return [...repositories.values()].toSorted((left, right) =>
    compareStrings(left.fullName, right.fullName)
  );
};

const containsControlCharacter = (value: string) => {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code <= 31 || code === 127) {
      return true;
    }
  }
  return false;
};

const refFromListValue = (
  value: unknown,
  kind: GitHubRepositoryRefSnapshot["kind"]
) => {
  const commit =
    isObject(value) && isObject(value.commit) ? value.commit : null;
  const headSha = commitShaFrom(commit?.sha);
  const name =
    isObject(value) && typeof value.name === "string" ? value.name : null;
  const prefix = kind === "head" ? "refs/heads/" : "refs/tags/";
  if (
    headSha === null ||
    name === null ||
    name.length === 0 ||
    name.length > 1000 ||
    containsControlCharacter(name)
  ) {
    throw new TypeError("GitHub returned an invalid Git reference.");
  }
  return { headSha, kind, refName: `${prefix}${name}` };
};

const nextRepositoryRefPage = (response: Response, currentPage: number) => {
  const next = nextGitHubPage(response);
  if (next === null) {
    return null;
  }
  const page = next.searchParams.get("page");
  const perPage = next.searchParams.get("per_page");
  if (
    page !== String(currentPage + 1) ||
    perPage !== String(GITHUB_PAGE_SIZE)
  ) {
    throw new TypeError("GitHub returned invalid reference pagination.");
  }
  return currentPage + 1;
};

export interface GitHubRepositoryRefPage {
  nextPage: number | null;
  refs: readonly GitHubRepositoryRefSnapshot[];
}

export const collectGitHubRepositoryRefPage = async (
  repository: GitHubRepositoryFacts,
  kind: GitHubRepositoryRefSnapshot["kind"],
  token: string,
  input: {
    deadlineAt?: number;
    page: number;
  }
): Promise<GitHubRepositoryRefPage | null> => {
  if (!Number.isSafeInteger(input.page) || input.page < 1) {
    throw new RangeError("The GitHub reference page is invalid.");
  }
  const endpoint = kind === "head" ? "branches" : "tags";
  const url = githubApiUrl(
    repositoryApiPath(repository.fullName, `/${endpoint}`)
  );
  url.searchParams.set("per_page", String(GITHUB_PAGE_SIZE));
  url.searchParams.set("page", String(input.page));

  let response: Response;
  try {
    response = await fetchGitHub(url, {
      deadlineAt: input.deadlineAt,
      token,
    });
  } catch (error) {
    if (error instanceof GitHubResponseError && error.status === 409) {
      return { nextPage: null, refs: [] };
    }
    if (error instanceof GitHubResponseError && error.status === 404) {
      return null;
    }
    throw error;
  }
  const payload = (await response.json()) as unknown;
  if (!Array.isArray(payload)) {
    throw new TypeError("GitHub returned an invalid reference page.");
  }
  const refs = new Map<string, GitHubRepositoryRefSnapshot>();
  for (const value of payload) {
    const ref = refFromListValue(value, kind);
    const existing = refs.get(ref.refName);
    if (existing !== undefined && existing.headSha !== ref.headSha) {
      throw new TypeError("GitHub returned conflicting Git references.");
    }
    refs.set(ref.refName, ref);
  }
  return {
    nextPage: nextRepositoryRefPage(response, input.page),
    refs: [...refs.values()].toSorted((left, right) =>
      compareStrings(left.refName, right.refName)
    ),
  };
};

// REST page numbers are durable checkpoints. GraphQL can replace a full
// single-page scan only when identity, completeness and every tip agree.
const completeHeadPage = (
  value: unknown,
  repository: GitHubRepositoryFacts
) => {
  if (
    !isObject(value) ||
    String(value.databaseId) !== repository.id ||
    value.nameWithOwner !== repository.fullName ||
    !isObject(value.refs)
  ) {
    return null;
  }
  const { nodes, totalCount, pageInfo } = value.refs;
  if (
    !Array.isArray(nodes) ||
    totalCount !== nodes.length ||
    nodes.length > GITHUB_PAGE_SIZE ||
    !isObject(pageInfo) ||
    pageInfo.hasNextPage !== false
  ) {
    return null;
  }
  const refs = nodes.map((node: unknown) =>
    refFromListValue(
      isObject(node) && isObject(node.target)
        ? { name: node.name, commit: { sha: node.target.oid } }
        : null,
      "head"
    )
  );
  if (new Set(refs.map((ref) => ref.refName)).size !== refs.length) {
    return null;
  }
  return {
    nextPage: null,
    refs: refs.toSorted((a, b) => compareStrings(a.refName, b.refName)),
  };
};

export const collectCompleteGitHubHeads = async (
  repositories: readonly GitHubRepositoryFacts[],
  token: string,
  deadlineAt: number
) => {
  const pages = new Map<string, GitHubRepositoryRefPage | null>();
  if (repositories.length < 2 || deadlineAt <= Date.now()) {
    return pages;
  }
  const variables: Record<string, string> = {};
  const declarations = repositories.map(({ fullName }, i) => {
    const [owner, name] = fullName.split("/");
    variables[`owner${i}`] = owner;
    variables[`name${i}`] = name;
    return `$owner${i}:String!, $name${i}:String!`;
  });
  const fields = repositories.map(
    (_, i) =>
      `r${i}:repository(owner:$owner${i},name:$name${i}) {
      databaseId nameWithOwner
      refs(refPrefix:"refs/heads/",first:${GITHUB_PAGE_SIZE}) {
        totalCount pageInfo { hasNextPage }
        nodes { name target { ... on Commit { oid } } }
      }
    }`
  );
  try {
    const response = await fetchGitHub(githubApiUrl("/graphql"), {
      token,
      deadlineAt,
      method: "POST",
      body: JSON.stringify({
        query: `query(${declarations.join(",")}) { ${fields.join("\n")} }`,
        variables,
      }),
    });
    const body = await githubGraphQlPayloadFrom(response);
    if (!isObject(body.data)) {
      return pages;
    }
    for (const [i, repository] of repositories.entries()) {
      const result = body.data[`r${i}`];
      const id = isObject(result) ? repositoryIdFrom(result.databaseId) : null;
      // A name can be reused by an unrelated repository. Treat this like
      // REST's missing repository and wait for a new inventory.
      if (id !== null && id !== repository.id) {
        pages.set(repository.id, null);
        continue;
      }
      const page = completeHeadPage(result, repository);
      if (page) {
        pages.set(repository.id, page);
      }
    }
  } catch (error) {
    // Respect provider backoff. A timeout, malformed data or lack of
    // GraphQL access leaves the existing REST scan available.
    if (
      (error instanceof GitHubResponseError && error.retryable) ||
      (error instanceof GitHubGraphQlResponseError &&
        error.kind === "rate_limited")
    ) {
      throw error;
    }
    pages.clear();
  }
  return pages;
};
