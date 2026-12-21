import { tokensForGitHubAccount } from "@/lib/github-accounts";
import {
  fetchGitHub,
  GitHubRequestDeadlineError,
  GitHubResponseError,
  githubApiUrl,
  nextGitHubPage,
} from "@/lib/github-api";
import type {
  GitHubCommitChangeEvidence,
  GitHubFileChangeEvidence,
} from "@/lib/github-change-evidence";
import {
  commitShaFrom,
  pullRequestFromGitHub,
  repositoryFrom,
  trackedGitHubAccountFromUserId,
  ZERO_SHA,
} from "@/lib/github-commits-core";
import type {
  GitHubCommit,
  GitHubPullRequest,
  GitHubRepository,
  TrackedGitHubAccount,
} from "@/lib/github-commits-core";
import {
  githubFilePatchIsComplete,
  recoverGitHubDiffPatches,
} from "@/lib/github-diff";

const GITHUB_FILE_PAGE_SIZE = 100;
const MAXIMUM_GITHUB_FILE_PAGES = 30;
const GITHUB_PULL_REQUEST_COMMIT_LIMIT = 250;
const GITHUB_GRAPHQL_NODE_BATCH_SIZE = 100;
const GITHUB_GRAPHQL_SECONDARY_LIMIT_WAIT_MS = 60_000;
const MAXIMUM_DURABLE_PUSH_COMMIT_FALLBACK = 100;

type JsonObject = Record<string, unknown>;

export interface GitHubActivityCommitSource {
  authorUserId: string;
  authoredAt: string;
  commit: GitHubCommitChangeEvidence;
  committerAt: string;
  committerUserId: string | null;
}

export interface GitHubActivityCommitReference {
  author: TrackedGitHubAccount;
  committedAt: string;
  message: string;
  repository: string;
  repositoryId: string;
  sha: string;
}

export interface GitHubActivityPushObservationReference {
  account: TrackedGitHubAccount;
  afterSha: string;
  beforeSha: string;
  expectedCommitCount: number | null;
  historySinceAt: Date;
  historyUntilAt: Date | null;
  knownShas: readonly string[];
  observedAt: Date;
  refName: string;
  repository: string;
  repositoryId: string;
}

export interface GitHubActivityPushObservationSource {
  commitShas: readonly string[];
  commits: readonly GitHubCommit[];
}

// Pages are read newest first. Only the ordered IDs and tracked commits
// survive a slice, never other authors' messages or raw provider payloads.
export interface GitHubRefRepairProgress extends GitHubActivityPushObservationSource {
  coverageSinceAt: string;
  cursors: readonly string[];
  repository: string;
}

export interface GitHubRefMembershipSource extends GitHubActivityPushObservationSource {
  // Set only when every returned commit is a verified linear extension.
  extendsHeadSha?: string;
}

export interface GitHubCurrentRefMembershipReference {
  previousHeadSha?: string;
  progress: GitHubRefRepairProgress | null;
  account: TrackedGitHubAccount;
  coverageSinceAt: Date;
  headSha: string;
  observedAt: Date;
  refName: string;
  repository: string;
  repositoryId: string;
}

export interface GitHubActivityPullRequestReference {
  account: TrackedGitHubAccount;
  number: number;
  repository: string;
  repositoryId: string;
}

export interface GitHubActivityPullRequestMembershipSource {
  commitShas: readonly string[];
  commits: readonly GitHubCommit[];
  membershipComplete: boolean;
}

export interface GitHubActivityPullRequestSnapshot {
  expectedCommitCount: number;
  pullRequest: GitHubPullRequest;
}

export interface GitHubPullRequestDiffReference extends GitHubActivityPullRequestReference {
  baseSha: string;
  headSha: string;
  expectedChangedFiles: number;
}

export interface GitHubPullRequestDiffSource {
  files: readonly GitHubFileChangeEvidence[];
}

export interface GitHubProviderRequestOptions {
  deadlineAt?: number;
}

export class ActivityProcessingError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "ActivityProcessingError";
    this.code = code;
  }
}

export type GitHubGraphQlResponseErrorKind =
  | "access_denied"
  | "invalid_response"
  | "partial_response"
  | "rate_limited"
  | "request_failed"
  | "request_rejected"
  | "unresolved_merge_commit";

// oxlint-disable-next-line max-classes-per-file -- This provider error carries retry metadata across worker boundaries.
export class GitHubGraphQlResponseError extends ActivityProcessingError {
  readonly kind: GitHubGraphQlResponseErrorKind;
  readonly retryable: boolean;
  readonly retryAt: Date | null;

  constructor(
    kind: GitHubGraphQlResponseErrorKind,
    options: { retryable: boolean; retryAt?: Date | null }
  ) {
    super(
      options.retryable ? "source_incomplete" : "source_invalid",
      kind === "rate_limited"
        ? "GitHub GraphQL is rate limited."
        : kind === "unresolved_merge_commit"
          ? "GitHub has not returned an authoritative pull request merge commit."
          : "GitHub returned an unusable GraphQL response."
    );
    this.name = "GitHubGraphQlResponseError";
    this.kind = kind;
    this.retryable = options.retryable;
    this.retryAt = options.retryAt ?? null;
  }
}

export const githubActivityErrorCode = (error: unknown) => {
  if (error instanceof GitHubRequestDeadlineError) {
    return "worker_deadline";
  }
  if (error instanceof GitHubGraphQlResponseError) {
    return `github_graphql_${error.kind}`;
  }
  if (error instanceof ActivityProcessingError) {
    return error.code;
  }
  if (error instanceof GitHubResponseError) {
    return `github_${String(error.status)}`;
  }
  return error instanceof Error ? error.name.slice(0, 80) : "unknown_error";
};

export interface GitHubPullRequestMergeCommitResolution {
  mergeCommitSha: string | null;
  nodeId: string;
}

const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const comparePullRequests = (
  left: GitHubPullRequest,
  right: GitHubPullRequest
) =>
  left.createdAt === right.createdAt
    ? left.number - right.number
    : left.createdAt < right.createdAt
      ? -1
      : 1;

const retryAtFromHeaders = (headers: Headers, now = Date.now()) => {
  const retryAfter = headers.get("retry-after")?.trim();
  if (retryAfter !== undefined && retryAfter !== "") {
    if (/^\d+$/.test(retryAfter)) {
      const timestamp = now + Number(retryAfter) * 1000;
      if (Number.isFinite(timestamp) && timestamp <= 8_640_000_000_000_000) {
        return new Date(timestamp);
      }
    }
    const parsed = new Date(retryAfter);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed;
    }
  }

  const reset = headers.get("x-ratelimit-reset")?.trim();
  if (reset !== undefined && /^\d+$/.test(reset)) {
    const timestamp = Number(reset) * 1000;
    if (Number.isFinite(timestamp) && timestamp <= 8_640_000_000_000_000) {
      return new Date(timestamp);
    }
  }
  return null;
};

const graphQlErrorSignals = (
  errors: readonly JsonObject[],
  includeMessages: boolean
) => {
  const signals: string[] = [];
  for (const error of errors) {
    const extensions = isObject(error.extensions) ? error.extensions : null;
    const values = [
      ...(includeMessages ? [error.message] : []),
      error.type,
      extensions?.classification,
      extensions?.code,
      extensions?.type,
    ];
    for (const value of values) {
      if (typeof value === "string") {
        signals.push(value.toUpperCase());
      }
    }
  }
  return signals;
};

const graphQlErrorIsRateLimited = (
  errors: readonly JsonObject[],
  headers: Headers
) => {
  if (
    headers.get("x-ratelimit-remaining")?.trim() === "0" ||
    headers.has("retry-after")
  ) {
    return true;
  }
  return graphQlErrorSignals(errors, true).some(
    (signal) =>
      signal.includes("RATE_LIMIT") ||
      signal.includes("RATE LIMIT") ||
      signal.includes("SECONDARY RATE")
  );
};

const graphQlErrorIsPermanent = (errors: readonly JsonObject[]) => {
  const permanentSignals = [
    "BAD_USER_INPUT",
    "GRAPHQL_VALIDATION_FAILED",
    "UNDEFINED_FIELD",
  ];
  const signals = graphQlErrorSignals(errors, false);
  return signals.some((signal) =>
    permanentSignals.some((permanent) => signal.includes(permanent))
  );
};

const graphQlErrorsFrom = (payload: JsonObject) => {
  if (!Object.hasOwn(payload, "errors")) {
    return null;
  }
  if (
    !Array.isArray(payload.errors) ||
    payload.errors.length === 0 ||
    payload.errors.some(
      (item) =>
        !isObject(item) ||
        typeof item.message !== "string" ||
        item.message.length === 0
    )
  ) {
    throw new GitHubGraphQlResponseError("invalid_response", {
      retryable: false,
    });
  }
  return payload.errors as JsonObject[];
};

const requiredString = (value: unknown, label: string) => {
  if (typeof value !== "string" || value.length === 0) {
    throw new ActivityProcessingError(
      "source_invalid",
      `GitHub returned an invalid ${label}.`
    );
  }
  return value;
};

const requiredText = (value: unknown, label: string) => {
  if (typeof value !== "string") {
    throw new ActivityProcessingError(
      "source_invalid",
      `GitHub returned an invalid ${label}.`
    );
  }
  return value;
};

const requiredInteger = (value: unknown, label: string) => {
  if (!Number.isSafeInteger(value) || Number(value) < 0) {
    throw new ActivityProcessingError(
      "source_invalid",
      `GitHub returned invalid ${label}.`
    );
  }
  return Number(value);
};

const requiredProviderId = (value: unknown, label: string) => {
  if (
    (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1) &&
    (typeof value !== "string" || !/^[1-9]\d{0,31}$/.test(value))
  ) {
    throw new ActivityProcessingError(
      "source_invalid",
      `GitHub returned an invalid ${label}.`
    );
  }
  return String(value);
};

const optionalProviderId = (value: unknown, label: string) =>
  value === null ? null : requiredProviderId(value, label);

const optionalString = (value: unknown) =>
  typeof value === "string" && value.length > 0 ? value : null;

const compareCodeUnitStrings = (left: string, right: string) => {
  if (left === right) {
    return 0;
  }
  return left < right ? -1 : 1;
};

const repositoryApiPath = (repository: string, suffix = "") => {
  const [owner, name, ...rest] = repository.split("/");
  if (owner === undefined || name === undefined || rest.length > 0) {
    throw new ActivityProcessingError(
      "source_invalid",
      "The stored GitHub repository name is invalid."
    );
  }
  return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}${suffix}`;
};

const repositoryReferenceFrom = (row: {
  repository: string;
  repositoryId: string;
}): GitHubRepository => {
  const repository = repositoryFrom({
    full_name: row.repository,
    id: row.repositoryId,
  });
  if (repository === null) {
    throw new ActivityProcessingError(
      "source_invalid",
      "The stored GitHub repository reference is invalid."
    );
  }
  return repository;
};

const githubSourceAccessIsDenied = (error: unknown) =>
  (error instanceof GitHubResponseError &&
    [401, 403, 404].includes(error.status) &&
    !error.retryable) ||
  (error instanceof GitHubGraphQlResponseError &&
    error.kind === "access_denied");

const withGitHubTokenCandidate = async <Value>(
  account: TrackedGitHubAccount,
  fetcher: (token: string) => Promise<Value>
) => {
  const tokens = tokensForGitHubAccount(account);
  if (tokens.length === 0) {
    throw new ActivityProcessingError(
      "source_auth_missing",
      `No GitHub token is configured for ${account}.`
    );
  }
  let lastError: unknown;
  for (const token of tokens) {
    try {
      return await fetcher(token);
    } catch (error) {
      lastError = error;
      if (!githubSourceAccessIsDenied(error)) {
        throw error;
      }
    }
  }
  throw lastError instanceof Error
    ? lastError
    : new ActivityProcessingError(
        "source_unavailable",
        "No configured GitHub token can read the GitHub source."
      );
};

const fetchJson = async (
  path: string,
  token: string,
  options: GitHubProviderRequestOptions = {}
) => {
  const response = await fetchGitHub(githubApiUrl(path), {
    deadlineAt: options.deadlineAt,
    token,
  });
  return (await response.json()) as unknown;
};

const fetchJsonWithResponse = async (
  url: URL,
  token: string,
  options: GitHubProviderRequestOptions = {}
) => {
  const response = await fetchGitHub(url, {
    deadlineAt: options.deadlineAt,
    token,
  });
  return { payload: (await response.json()) as unknown, response };
};

const PULL_REQUEST_MERGE_COMMITS_QUERY = `query PullRequestMergeCommits($ids: [ID!]!) {
  nodes(ids: $ids) {
    __typename
    ... on PullRequest {
      id
      merged
      mergeCommit { oid }
    }
  }
}`;

const graphQlNodeIdFrom = (value: unknown) =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= 100 &&
  !/\s/u.test(value)
    ? value
    : null;

export const githubGraphQlPayloadFrom = async (response: Response) => {
  let value: unknown;
  try {
    value = await response.json();
  } catch (error) {
    // The request deadline can expire after headers, while reading the body.
    if (
      error instanceof Error &&
      (error.name === "TimeoutError" || error.name === "AbortError")
    ) {
      throw new GitHubRequestDeadlineError();
    }
    throw new GitHubGraphQlResponseError("invalid_response", {
      retryable: false,
    });
  }
  if (!isObject(value)) {
    throw new GitHubGraphQlResponseError("invalid_response", {
      retryable: false,
    });
  }
  const errors = graphQlErrorsFrom(value);
  if (errors !== null) {
    if (graphQlErrorIsRateLimited(errors, response.headers)) {
      throw new GitHubGraphQlResponseError("rate_limited", {
        retryAt:
          retryAtFromHeaders(response.headers) ??
          new Date(Date.now() + GITHUB_GRAPHQL_SECONDARY_LIMIT_WAIT_MS),
        retryable: true,
      });
    }
    if (
      graphQlErrorSignals(errors, false).some((signal) =>
        ["FORBIDDEN", "NOT_FOUND", "UNAUTHORIZED"].some((access) =>
          signal.includes(access)
        )
      )
    ) {
      throw new GitHubGraphQlResponseError("access_denied", {
        retryable: true,
      });
    }
    const retryable = !graphQlErrorIsPermanent(errors);
    const hasPartialData = Object.hasOwn(value, "data") && value.data !== null;
    throw new GitHubGraphQlResponseError(
      hasPartialData
        ? "partial_response"
        : retryable
          ? "request_failed"
          : "request_rejected",
      { retryable }
    );
  }
  return value;
};

const resolveGitHubPullRequestMergeCommitBatch = async (
  nodeIds: readonly string[],
  token: string,
  options: GitHubProviderRequestOptions
) => {
  const response = await fetchGitHub(githubApiUrl("/graphql"), {
    body: JSON.stringify({
      query: PULL_REQUEST_MERGE_COMMITS_QUERY,
      variables: { ids: nodeIds },
    }),
    deadlineAt: options.deadlineAt,
    method: "POST",
    token,
  });
  const payload = await githubGraphQlPayloadFrom(response);
  const nodes = isObject(payload.data) ? payload.data.nodes : null;
  if (!Array.isArray(nodes) || nodes.length !== nodeIds.length) {
    throw new GitHubGraphQlResponseError("invalid_response", {
      retryable: false,
    });
  }

  const requestedNodeIds = new Set(nodeIds);
  const resolutions = new Map<string, GitHubPullRequestMergeCommitResolution>();
  for (const node of nodes) {
    if (node === null) {
      throw new GitHubGraphQlResponseError("unresolved_merge_commit", {
        retryable: true,
      });
    }
    if (!isObject(node) || node.__typename !== "PullRequest") {
      throw new GitHubGraphQlResponseError("invalid_response", {
        retryable: false,
      });
    }
    const nodeId = graphQlNodeIdFrom(node.id);
    if (
      nodeId === null ||
      !requestedNodeIds.has(nodeId) ||
      resolutions.has(nodeId)
    ) {
      throw new GitHubGraphQlResponseError("invalid_response", {
        retryable: false,
      });
    }
    if (node.merged !== true) {
      throw new GitHubGraphQlResponseError("unresolved_merge_commit", {
        retryable: true,
      });
    }
    if (node.mergeCommit === null) {
      resolutions.set(nodeId, { mergeCommitSha: null, nodeId });
      continue;
    }
    const mergeCommitSha = isObject(node.mergeCommit)
      ? commitShaFrom(node.mergeCommit.oid)
      : null;
    if (mergeCommitSha === null) {
      throw new GitHubGraphQlResponseError("invalid_response", {
        retryable: false,
      });
    }
    resolutions.set(nodeId, { mergeCommitSha, nodeId });
  }
  if (resolutions.size !== requestedNodeIds.size) {
    throw new GitHubGraphQlResponseError("unresolved_merge_commit", {
      retryable: true,
    });
  }
  return nodeIds.map((nodeId) => {
    const resolution = resolutions.get(nodeId);
    if (resolution === undefined) {
      throw new GitHubGraphQlResponseError("unresolved_merge_commit", {
        retryable: true,
      });
    }
    return resolution;
  });
};

/** Resolves only GitHub's authoritative post-merge commit identity. */
export const resolveGitHubPullRequestMergeCommits = async (
  rawNodeIds: readonly string[],
  token: string,
  options: GitHubProviderRequestOptions = {}
): Promise<readonly GitHubPullRequestMergeCommitResolution[]> => {
  const nodeIds = [...new Set(rawNodeIds)];
  if (
    rawNodeIds.some((nodeId) => graphQlNodeIdFrom(nodeId) === null) ||
    nodeIds.length !== rawNodeIds.length
  ) {
    throw new ActivityProcessingError(
      "source_invalid",
      "The GitHub pull request node IDs are invalid."
    );
  }
  const resolutions: GitHubPullRequestMergeCommitResolution[] = [];
  for (
    let offset = 0;
    offset < nodeIds.length;
    offset += GITHUB_GRAPHQL_NODE_BATCH_SIZE
  ) {
    resolutions.push(
      ...(await resolveGitHubPullRequestMergeCommitBatch(
        nodeIds.slice(offset, offset + GITHUB_GRAPHQL_NODE_BATCH_SIZE),
        token,
        options
      ))
    );
  }
  return resolutions;
};

const withAuthoritativeMergeCommits = async (
  pullRequests: readonly GitHubPullRequest[],
  token: string,
  options: GitHubProviderRequestOptions = {}
) => {
  const merged = pullRequests.filter((pullRequest) => pullRequest.merged);
  if (merged.length === 0) {
    return pullRequests;
  }
  const resolutions = await resolveGitHubPullRequestMergeCommits(
    merged.map((pullRequest) => pullRequest.nodeId),
    token,
    options
  );
  const mergeCommitShas = new Map(
    resolutions.map(({ mergeCommitSha, nodeId }) => [nodeId, mergeCommitSha])
  );
  return pullRequests.map((pullRequest) => {
    if (!pullRequest.merged) {
      return pullRequest;
    }
    const mergeCommitSha = mergeCommitShas.get(pullRequest.nodeId);
    if (!mergeCommitShas.has(pullRequest.nodeId)) {
      throw new GitHubGraphQlResponseError("unresolved_merge_commit", {
        retryable: true,
      });
    }
    return { ...pullRequest, mergeCommitSha };
  });
};

const fileEvidenceFrom = (value: unknown): GitHubFileChangeEvidence => {
  if (!isObject(value)) {
    throw new ActivityProcessingError(
      "source_invalid",
      "GitHub returned an invalid changed file."
    );
  }
  return {
    additions: requiredInteger(value.additions, "file additions"),
    deletions: requiredInteger(value.deletions, "file deletions"),
    filename: requiredString(value.filename, "file name"),
    patch: optionalString(value.patch),
    previousFilename: optionalString(value.previous_filename),
    status: requiredString(value.status, "file status"),
  };
};

const completeFilePatches = async (
  files: readonly GitHubFileChangeEvidence[],
  path: string,
  token: string,
  options: GitHubProviderRequestOptions
) => {
  if (
    !files.some(
      (file) =>
        !githubFilePatchIsComplete(file) && file.additions + file.deletions > 0
    )
  ) {
    return files;
  }
  const response = await fetchGitHub(githubApiUrl(path), {
    ...options,
    accept: "application/vnd.github.diff",
    token,
  });
  // Bound raw provider data before buffering; a larger diff remains retryable.
  const reader = response.body?.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  if (reader !== undefined) {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      bytes += value.byteLength;
      if (bytes > 8 * 1024 * 1024) {
        await reader.cancel();
        throw new ActivityProcessingError(
          "source_incomplete",
          "The raw GitHub diff exceeds the retrieval bound."
        );
      }
      chunks.push(value);
    }
  }
  const recovered = recoverGitHubDiffPatches(
    files,
    new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))
  );
  if (recovered === null) {
    throw new ActivityProcessingError(
      "source_incomplete",
      "The raw GitHub diff does not match the changed-file ledger."
    );
  }
  return recovered;
};

const commitEvidenceFrom = (
  root: JsonObject,
  files: readonly GitHubFileChangeEvidence[],
  providerFileCapReached: boolean,
  expected: GitHubActivityCommitReference
): GitHubCommitChangeEvidence => {
  if (
    !isObject(root.commit) ||
    !isObject(root.commit.author) ||
    !isObject(root.commit.committer) ||
    !isObject(root.author) ||
    !isObject(root.stats)
  ) {
    throw new ActivityProcessingError(
      "source_invalid",
      "GitHub returned incomplete commit evidence."
    );
  }
  const sha = requiredString(root.sha, "commit SHA").toLowerCase();
  const author = trackedGitHubAccountFromUserId(root.author.id);
  if (sha !== expected.sha || author !== expected.author) {
    throw new ActivityProcessingError(
      "provenance_changed",
      "The live GitHub commit no longer matches stored provenance."
    );
  }
  const authoredAt = new Date(
    requiredString(root.commit.author.date, "commit author date")
  );
  const committerAt = new Date(
    requiredString(root.commit.committer.date, "commit committer date")
  );
  if (
    Number.isNaN(authoredAt.getTime()) ||
    Number.isNaN(committerAt.getTime())
  ) {
    throw new ActivityProcessingError(
      "source_invalid",
      "GitHub returned an invalid commit date."
    );
  }
  if (!Array.isArray(root.parents)) {
    throw new ActivityProcessingError(
      "source_invalid",
      "GitHub returned incomplete commit ancestry."
    );
  }
  const parents = root.parents.map((parent) => {
    if (!isObject(parent)) {
      throw new ActivityProcessingError(
        "source_invalid",
        "GitHub returned an invalid commit parent."
      );
    }
    const parentSha = commitShaFrom(parent.sha);
    if (parentSha === null) {
      throw new ActivityProcessingError(
        "source_invalid",
        "GitHub returned an invalid commit parent SHA."
      );
    }
    return parentSha;
  });
  const additions = requiredInteger(root.stats.additions, "commit additions");
  const deletions = requiredInteger(root.stats.deletions, "commit deletions");
  const total = requiredInteger(root.stats.total, "commit changed lines");
  if (total !== additions + deletions) {
    throw new ActivityProcessingError(
      "source_invalid",
      "GitHub returned inconsistent commit statistics."
    );
  }
  return {
    committedAt: authoredAt.toISOString(),
    files,
    message: requiredText(root.commit.message, "commit message"),
    parents,
    providerFileCapReached,
    sha,
    stats: { additions, deletions, total },
  };
};

const fetchCommitSourceWithToken = async (
  row: GitHubActivityCommitReference,
  token: string,
  options: GitHubProviderRequestOptions = {}
): Promise<GitHubActivityCommitSource> => {
  const files = new Map<string, GitHubFileChangeEvidence>();
  let root: JsonObject | null = null;
  let providerFileCapReached = false;
  for (let page = 1; page <= MAXIMUM_GITHUB_FILE_PAGES; page += 1) {
    const value = await fetchJson(
      repositoryApiPath(
        row.repository,
        `/commits/${encodeURIComponent(row.sha)}?per_page=${GITHUB_FILE_PAGE_SIZE}&page=${page}`
      ),
      token,
      options
    );
    if (!isObject(value) || !Array.isArray(value.files)) {
      throw new ActivityProcessingError(
        "source_invalid",
        "GitHub returned an invalid commit response."
      );
    }
    root ??= value;
    const pageFiles = value.files.map(fileEvidenceFrom);
    for (const file of pageFiles) {
      files.set(file.filename, file);
    }
    if (pageFiles.length < GITHUB_FILE_PAGE_SIZE) {
      break;
    }
    if (page === MAXIMUM_GITHUB_FILE_PAGES) {
      providerFileCapReached = true;
    }
  }
  if (root === null) {
    throw new ActivityProcessingError(
      "source_invalid",
      "GitHub returned no commit evidence."
    );
  }
  const commit = commitEvidenceFrom(
    root,
    await completeFilePatches(
      [...files.values()].toSorted((left, right) =>
        compareCodeUnitStrings(left.filename, right.filename)
      ),
      repositoryApiPath(
        row.repository,
        `/commits/${encodeURIComponent(row.sha)}`
      ),
      token,
      options
    ),
    providerFileCapReached,
    row
  );
  if (
    !isObject(root.author) ||
    !isObject(root.commit) ||
    !isObject(root.commit.committer) ||
    (root.committer !== null && !isObject(root.committer))
  ) {
    throw new ActivityProcessingError(
      "source_invalid",
      "GitHub returned incomplete commit identity evidence."
    );
  }
  return {
    authorUserId: requiredProviderId(root.author.id, "commit author ID"),
    authoredAt: commit.committedAt,
    commit,
    committerAt: new Date(
      requiredString(root.commit.committer.date, "commit committer date")
    ).toISOString(),
    committerUserId:
      root.committer === null
        ? null
        : optionalProviderId(root.committer.id, "commit committer ID"),
  };
};

export const fetchGitHubActivityCommitSource = async (
  row: GitHubActivityCommitReference,
  options: GitHubProviderRequestOptions = {}
) =>
  await withGitHubTokenCandidate(
    row.author,
    async (token) => await fetchCommitSourceWithToken(row, token, options)
  );

interface GitHubCommitComparisonReference {
  baseSha: string;
  expectedCommitCount: number | null;
  headSha: string;
  repository: GitHubRepository;
}

const commitComparisonPath = (
  comparison: GitHubCommitComparisonReference,
  repositoryPath: string
) =>
  `${repositoryPath}/compare/${encodeURIComponent(
    comparison.baseSha
  )}...${encodeURIComponent(comparison.headSha)}`;

const validateNextCommitComparisonPage = (
  next: URL,
  currentPage: number,
  comparison: GitHubCommitComparisonReference
) => {
  const namedPath = commitComparisonPath(
    comparison,
    repositoryApiPath(comparison.repository.fullName, "")
  );
  const numericPath = commitComparisonPath(
    comparison,
    `/repositories/${encodeURIComponent(comparison.repository.id)}`
  );
  if (
    (next.pathname !== namedPath && next.pathname !== numericPath) ||
    next.searchParams.get("page") !== String(currentPage + 1) ||
    next.searchParams.get("per_page") !== "100" ||
    next.searchParams.size !== 2
  ) {
    throw new ActivityProcessingError(
      "source_invalid",
      "GitHub returned invalid commit comparison pagination."
    );
  }
};

// oxlint-disable-next-line eslint/complexity -- Every comparison pagination invariant is validated fail-closed.
const commitComparisonValuesWithToken = async (
  comparison: GitHubCommitComparisonReference,
  token: string,
  options: GitHubProviderRequestOptions = {}
) => {
  const values: unknown[] = [];
  let url: URL | null = githubApiUrl(
    commitComparisonPath(
      comparison,
      repositoryApiPath(comparison.repository.fullName, "")
    )
  );
  url.searchParams.set("per_page", "100");
  const visited = new Set<string>();
  const seenShas = new Set<string>();
  let aheadBy: number | null = null;
  let page = 1;
  let totalCommits: number | null = null;
  while (url !== null) {
    if (visited.has(url.href)) {
      throw new ActivityProcessingError(
        "source_invalid",
        "GitHub returned cyclic compare pagination."
      );
    }
    visited.add(url.href);
    const result = await fetchJsonWithResponse(url, token, options);
    const pageValues = isObject(result.payload) ? result.payload.commits : null;
    const pageAheadBy = isObject(result.payload)
      ? requiredInteger(result.payload.ahead_by, "compare ahead count")
      : null;
    const pageTotalCommits = isObject(result.payload)
      ? requiredInteger(result.payload.total_commits, "compare commit count")
      : null;
    if (
      !Array.isArray(pageValues) ||
      pageAheadBy === null ||
      pageTotalCommits === null ||
      (aheadBy !== null && aheadBy !== pageAheadBy) ||
      (totalCommits !== null && totalCommits !== pageTotalCommits) ||
      pageAheadBy !== pageTotalCommits
    ) {
      throw new ActivityProcessingError(
        "source_invalid",
        "GitHub returned invalid commit comparison evidence."
      );
    }
    aheadBy = pageAheadBy;
    totalCommits = pageTotalCommits;
    const previousSize = seenShas.size;
    for (const value of pageValues) {
      const sha = isObject(value) ? commitShaFrom(value.sha) : null;
      if (sha === null || seenShas.has(sha)) {
        throw new ActivityProcessingError(
          "source_invalid",
          "GitHub returned invalid commit comparison members."
        );
      }
      seenShas.add(sha);
    }
    values.push(...pageValues);
    const next = nextGitHubPage(result.response);
    if (next !== null) {
      validateNextCommitComparisonPage(next, page, comparison);
      if (seenShas.size === previousSize || values.length >= pageTotalCommits) {
        throw new ActivityProcessingError(
          "source_invalid",
          "GitHub returned inconsistent commit comparison pagination."
        );
      }
      page += 1;
    }
    url = next;
    if (
      values.length > pageTotalCommits ||
      (comparison.expectedCommitCount !== null &&
        values.length > comparison.expectedCommitCount)
    ) {
      throw new ActivityProcessingError(
        "source_incomplete",
        "GitHub returned more commits than the expected comparison recorded."
      );
    }
  }

  if (
    aheadBy === null ||
    totalCommits === null ||
    values.length !== aheadBy ||
    values.length !== totalCommits ||
    (comparison.expectedCommitCount !== null &&
      values.length !== comparison.expectedCommitCount)
  ) {
    throw new ActivityProcessingError(
      "source_incomplete",
      "GitHub did not return the complete commit comparison."
    );
  }
  return values;
};

const compareCommitValuesWithToken = async (
  row: GitHubActivityPushObservationReference,
  token: string,
  options: GitHubProviderRequestOptions = {}
) =>
  await commitComparisonValuesWithToken(
    {
      baseSha: row.beforeSha,
      expectedCommitCount: row.expectedCommitCount,
      headSha: row.afterSha,
      repository: repositoryReferenceFrom(row),
    },
    token,
    options
  );

// A history cursor alone cannot prove reachability after a force push.
// Stop only for a contiguous single-parent chain rooted at the requested
// head. A merge, gap or missing parent falls back to the full paginated read.
const linearExtension = (
  nodes: readonly unknown[],
  head: string,
  base: string
) => {
  let expected = head;
  const seen = new Set<string>();
  for (const [index, node] of nodes.entries()) {
    if (!isObject(node) || node.oid !== expected || seen.has(expected)) {
      return null;
    }
    seen.add(expected);
    const { parents } = node;
    if (
      !isObject(parents) ||
      parents.totalCount !== 1 ||
      !Array.isArray(parents.nodes) ||
      parents.nodes.length !== 1
    ) {
      return null;
    }
    const [parent] = parents.nodes;
    const sha = isObject(parent) ? commitShaFrom(parent.oid) : null;
    if (sha === null || seen.has(sha)) {
      return null;
    }
    if (sha === base) {
      return index + 1;
    }
    expected = sha;
  }
  return null;
};

// GitHub cannot compare the all-zero SHA used for a new branch. GraphQL's
// cursor lets us request exactly the observed number of commits when legacy
// payloads include it, or reachable history back to the account's fixed
// timeline boundary for sparse Events and newly observed refs.
// oxlint-disable-next-line complexity -- Every GraphQL history invariant fails closed.
async function* newBranchHistoryPages(
  row: GitHubActivityPushObservationReference,
  token: string,
  options: GitHubProviderRequestOptions,
  cursors: readonly string[] = [],
  previousHeadSha?: string
) {
  const { expectedCommitCount } = row;
  const historySinceAt =
    expectedCommitCount === null ? row.historySinceAt.toISOString() : null;
  const historyUntilAt =
    expectedCommitCount === null
      ? (row.historyUntilAt?.toISOString() ?? null)
      : null;
  if (expectedCommitCount !== null && expectedCommitCount < 1) {
    throw new ActivityProcessingError(
      "source_incomplete",
      "A new-branch push has an invalid commit count."
    );
  }
  const [owner, name] = row.repository.split("/");
  if (owner === undefined || name === undefined) {
    throw new ActivityProcessingError(
      "source_invalid",
      "The stored GitHub repository reference is invalid."
    );
  }
  const query = `query NewBranchCommits($owner: String!, $name: String!, $oid: GitObjectID!, $pageSize: Int!, $cursor: String, $since: GitTimestamp, $until: GitTimestamp, $checkParents: Boolean!) {
    repository(owner: $owner, name: $name) {
      object(oid: $oid) {
        ... on Commit {
          history(first: $pageSize, after: $cursor, since: $since, until: $until) {
            nodes {
              oid
              parents(first: 1) @include(if: $checkParents) { totalCount nodes { oid } }
              message
              authoredDate
              committedDate
              url
              author { user { databaseId login } }
            }
            pageInfo { hasNextPage endCursor }
          }
        }
      }
    }
  }`;
  let count = 0;
  let cursor = cursors.at(-1) ?? null;
  const visitedCursors = new Set(cursors);
  while (true) {
    const base = cursor === null ? previousHeadSha : undefined;
    const pageSize =
      base === undefined
        ? Math.min(100, (expectedCommitCount ?? Infinity) - count)
        : 16;
    const response = await fetchGitHub(githubApiUrl("/graphql"), {
      body: JSON.stringify({
        query,
        variables: {
          cursor,
          checkParents: base !== undefined,
          name,
          oid: row.afterSha,
          owner,
          pageSize,
          since: historySinceAt,
          until: historyUntilAt,
        },
      }),
      deadlineAt: options.deadlineAt,
      method: "POST",
      token,
    });
    const payload = await githubGraphQlPayloadFrom(response);
    const repository =
      isObject(payload) && isObject(payload.data)
        ? payload.data.repository
        : null;
    const object = isObject(repository) ? repository.object : null;
    const history = isObject(object) ? object.history : null;
    if (
      !isObject(history) ||
      !Array.isArray(history.nodes) ||
      history.nodes.length > pageSize ||
      (expectedCommitCount !== null && history.nodes.length !== pageSize) ||
      !isObject(history.pageInfo) ||
      typeof history.pageInfo.hasNextPage !== "boolean"
    ) {
      throw new ActivityProcessingError(
        "source_incomplete",
        "GitHub returned incomplete new-branch history."
      );
    }
    if (history.nodes.length === 0) {
      if (
        historySinceAt !== null &&
        expectedCommitCount === null &&
        !history.pageInfo.hasNextPage
      ) {
        break;
      }
      throw new ActivityProcessingError(
        "source_incomplete",
        "GitHub returned incomplete new-branch history."
      );
    }
    const prefix =
      base === undefined
        ? null
        : linearExtension(history.nodes, row.afterSha, base);
    const values: unknown[] = [];
    for (const node of history.nodes.slice(0, prefix ?? history.nodes.length)) {
      if (!isObject(node)) {
        throw new ActivityProcessingError(
          "source_incomplete",
          "GitHub returned an ambiguous new-branch commit."
        );
      }
      const user = isObject(node.author) ? node.author.user : null;
      values.push({
        author: isObject(user)
          ? { id: user.databaseId, login: user.login }
          : null,
        commit: {
          author: { date: node.authoredDate },
          committer: { date: node.committedDate },
          message: node.message,
        },
        html_url: node.url,
        sha: node.oid,
      });
    }
    if (prefix !== null) {
      yield { cursor: null, values, extendsHeadSha: base };
      return;
    }
    count += values.length;
    const needsNextPage =
      expectedCommitCount === null
        ? history.pageInfo.hasNextPage
        : count < expectedCommitCount;
    if (needsNextPage) {
      const nextCursor = history.pageInfo.endCursor;
      if (
        !history.pageInfo.hasNextPage ||
        typeof nextCursor !== "string" ||
        nextCursor.length === 0 ||
        visitedCursors.has(nextCursor)
      ) {
        throw new ActivityProcessingError(
          "source_incomplete",
          "GitHub ended new-branch history before the observed commit count."
        );
      }
      visitedCursors.add(nextCursor);
      cursor = nextCursor;
      yield { cursor, values };
    } else {
      yield { cursor: null, values };
      break;
    }
  }
}

const newBranchCommitValuesWithToken = async (
  row: GitHubActivityPushObservationReference,
  token: string,
  options: GitHubProviderRequestOptions
) => {
  const values: unknown[] = [];
  for await (const page of newBranchHistoryPages(row, token, options)) {
    values.push(...page.values);
  }
  return values.toReversed();
};

// An exact webhook/Event payload remains authoritative when later ref changes
// make GitHub's current compare or reachable history disagree with that push.
const hasCompleteDurablePushEvidence = (
  row: GitHubActivityPushObservationReference
) =>
  row.expectedCommitCount !== null &&
  row.expectedCommitCount > 0 &&
  row.knownShas.length === row.expectedCommitCount &&
  row.knownShas.at(-1) === row.afterSha &&
  new Set(row.knownShas).size === row.knownShas.length &&
  row.knownShas.every((sha) => commitShaFrom(sha) !== null);

const reachablePushCommitValuesWithToken = async (
  row: GitHubActivityPushObservationReference,
  token: string,
  options: GitHubProviderRequestOptions = {}
) => {
  if (row.beforeSha === ZERO_SHA) {
    return await newBranchCommitValuesWithToken(row, token, options);
  }
  try {
    return await compareCommitValuesWithToken(row, token, options);
  } catch (error) {
    if (
      !(error instanceof GitHubResponseError) ||
      ![404, 409].includes(error.status)
    ) {
      throw error;
    }
    if (hasCompleteDurablePushEvidence(row)) {
      // Let the outer recovery boundary hydrate the exact durable members
      // without first walking potentially long reachable branch history.
      throw error;
    }
    try {
      return await newBranchCommitValuesWithToken(
        { ...row, beforeSha: ZERO_SHA, expectedCommitCount: null },
        token,
        options
      );
    } catch {
      // Preserve the response error so token fallback can try another identity.
      throw error;
    }
  }
};

const durablePushCommitValuesWithToken = async (
  row: GitHubActivityPushObservationReference,
  token: string,
  options: GitHubProviderRequestOptions = {}
) => {
  if (row.knownShas.length > MAXIMUM_DURABLE_PUSH_COMMIT_FALLBACK) {
    throw new ActivityProcessingError(
      "source_incomplete",
      "Exact durable push recovery exceeds the bounded commit hydration limit."
    );
  }
  const values: unknown[] = [];
  for (const sha of row.knownShas) {
    const value = await fetchJson(
      repositoryApiPath(row.repository, `/commits/${encodeURIComponent(sha)}`),
      token,
      options
    );
    if (!isObject(value) || commitShaFrom(value.sha) !== sha) {
      throw new ActivityProcessingError(
        "source_invalid",
        "GitHub returned a commit that contradicted durable push evidence."
      );
    }
    values.push(value);
  }
  return values;
};

export const validateGitHubPushObservationCommitShas = (
  row: GitHubActivityPushObservationReference,
  commitShas: readonly string[]
) => {
  const emptyRewind =
    commitShas.length === 0 &&
    row.expectedCommitCount === null &&
    row.beforeSha !== ZERO_SHA;
  const emptyBoundedHistory =
    commitShas.length === 0 &&
    row.expectedCommitCount === null &&
    row.beforeSha === ZERO_SHA;
  if (
    (!emptyRewind && !emptyBoundedHistory && commitShas.length === 0) ||
    (row.expectedCommitCount !== null &&
      commitShas.length !== row.expectedCommitCount) ||
    (commitShas.length > 0 &&
      (row.historyUntilAt ?? null) === null &&
      commitShas.at(-1) !== row.afterSha) ||
    new Set(commitShas).size !== commitShas.length ||
    commitShas.some((sha) => commitShaFrom(sha) === null)
  ) {
    throw new ActivityProcessingError(
      "source_incomplete",
      "GitHub returned an ambiguous pushed commit sequence."
    );
  }
  let searchFrom = 0;
  for (const knownSha of row.knownShas) {
    const index = commitShas.indexOf(knownSha, searchFrom);
    if (index === -1) {
      throw new ActivityProcessingError(
        "source_incomplete",
        "GitHub push expansion contradicted durable commit evidence."
      );
    }
    searchFrom = index + 1;
  }
};

const trackedCommitFromPushValue = (
  value: unknown,
  sha: string,
  repository: GitHubRepository
): GitHubCommit | null => {
  if (!isObject(value)) {
    return null;
  }
  const author = isObject(value.author)
    ? trackedGitHubAccountFromUserId(value.author.id)
    : null;
  if (author === null) {
    return null;
  }
  const rawCommit = isObject(value.commit) ? value.commit : null;
  const rawDate = isObject(rawCommit?.committer)
    ? rawCommit.committer.date
    : isObject(rawCommit?.author)
      ? rawCommit.author.date
      : null;
  const providerDate =
    typeof rawDate === "string" ? new Date(rawDate) : new Date(Number.NaN);
  if (Number.isNaN(providerDate.getTime())) {
    throw new ActivityProcessingError(
      "source_invalid",
      "GitHub returned an invalid commit timestamp."
    );
  }
  const message =
    typeof rawCommit?.message === "string"
      ? (rawCommit.message.split(/\r?\n/, 1)[0] ?? "")
          .replaceAll(/\s+/g, " ")
          .trim()
          .slice(0, 240)
      : "";
  return {
    author,
    committedAt: providerDate.toISOString(),
    message,
    repository: repository.fullName,
    repositoryId: repository.id,
    sha,
    url: `https://github.com/${repository.fullName}/commit/${sha}`,
  };
};

const trackedCommitFromPullRequestValue = (
  value: unknown,
  sha: string,
  repository: GitHubRepository
) => {
  if (!isObject(value)) {
    throw new ActivityProcessingError(
      "source_invalid",
      "GitHub returned an invalid pull request commit."
    );
  }
  const author = isObject(value.author)
    ? trackedGitHubAccountFromUserId(value.author.id)
    : null;
  if (author === null) {
    return null;
  }
  if (!isObject(value.commit)) {
    throw new ActivityProcessingError(
      "source_invalid",
      "GitHub returned incomplete tracked pull request commit evidence."
    );
  }
  // Backfill window semantics and final activity ordering both use the
  // committer timestamp; author identity remains the top-level user.
  return trackedCommitFromPushValue(value, sha, repository);
};

const pushSourceFromValues = (
  repository: GitHubRepository,
  values: readonly unknown[]
) => {
  const commitShas: string[] = [];
  const commits: GitHubCommit[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const sha = isObject(value) ? commitShaFrom(value.sha) : null;
    if (sha === null) {
      throw new ActivityProcessingError(
        "source_invalid",
        "GitHub returned an invalid pushed commit."
      );
    }
    if (seen.has(sha)) {
      continue;
    }
    seen.add(sha);
    commitShas.push(sha);
    const commit = trackedCommitFromPushValue(value, sha, repository);
    if (commit !== null) {
      commits.push(commit);
    }
  }
  return { commitShas, commits };
};

const pushObservationSourceWithToken = async (
  row: GitHubActivityPushObservationReference,
  token: string,
  options: GitHubProviderRequestOptions = {}
): Promise<GitHubActivityPushObservationSource> => {
  const repository = repositoryReferenceFrom(row);
  const sourceFromValues = (values: readonly unknown[]) => {
    const source = pushSourceFromValues(repository, values);
    validateGitHubPushObservationCommitShas(row, source.commitShas);
    return source;
  };

  try {
    const values = await reachablePushCommitValuesWithToken(
      row,
      token,
      options
    );
    return sourceFromValues(values);
  } catch (error) {
    const sourceBecameIncomplete =
      (error instanceof ActivityProcessingError &&
        error.code === "source_incomplete") ||
      (error instanceof GitHubResponseError &&
        [404, 409].includes(error.status));
    if (!sourceBecameIncomplete || !hasCompleteDurablePushEvidence(row)) {
      throw error;
    }
    if (
      row.knownShas.length > MAXIMUM_DURABLE_PUSH_COMMIT_FALLBACK &&
      (error instanceof GitHubGraphQlResponseError ||
        (error instanceof GitHubResponseError && error.status === 404))
    ) {
      // Preserve provider error typing so another configured token can still
      // read a private comparison and retryable GraphQL metadata is not lost.
      throw error;
    }
    const values = await durablePushCommitValuesWithToken(row, token, options);
    return sourceFromValues(values);
  }
};

export const fetchGitHubPushObservationSource = async (
  row: GitHubActivityPushObservationReference,
  options: GitHubProviderRequestOptions = {}
) =>
  await withGitHubTokenCandidate(
    row.account,
    async (token) => await pushObservationSourceWithToken(row, token, options)
  );

const refHistoryReference = (
  row: GitHubCurrentRefMembershipReference
): GitHubActivityPushObservationReference => ({
  account: row.account,
  afterSha: row.headSha,
  beforeSha: ZERO_SHA,
  expectedCommitCount: null,
  historySinceAt: row.coverageSinceAt,
  historyUntilAt: null,
  knownShas: [],
  observedAt: row.observedAt,
  refName: row.refName,
  repository: row.repository,
  repositoryId: row.repositoryId,
});

interface RefHistoryOptions extends GitHubProviderRequestOptions {
  yieldAt?: number;
}

const resumableProgress = (row: GitHubCurrentRefMembershipReference) =>
  row.progress?.coverageSinceAt === row.coverageSinceAt.toISOString() &&
  row.progress.repository === row.repository &&
  row.progress.commitShas[0] === row.headSha
    ? row.progress
    : null;

// A continuation is never a publishable source. The lease owner can save it
// without touching the last complete generation, even on a mid-page timeout.
const refHistoryWithToken = async (
  row: GitHubCurrentRefMembershipReference,
  token: string,
  options: RefHistoryOptions
): Promise<
  GitHubRefMembershipSource | { progress: GitHubRefRepairProgress }
> => {
  const reference = refHistoryReference(row);
  const repository = repositoryReferenceFrom(reference);
  const coverageSinceAt = row.coverageSinceAt.toISOString();
  const prior = resumableProgress(row);
  const cursors = [...(prior?.cursors ?? [])];
  const commitShas = [...(prior?.commitShas ?? [])];
  const commits = [...(prior?.commits ?? [])];
  const seen = new Set(commitShas);
  const start = cursors.length;
  const continuation = () => ({
    progress: {
      commitShas,
      commits,
      coverageSinceAt,
      cursors,
      repository: row.repository,
    },
  });

  try {
    for await (const page of newBranchHistoryPages(
      reference,
      token,
      options,
      cursors,
      row.previousHeadSha
    )) {
      if (page.extendsHeadSha !== undefined) {
        const extension = pushSourceFromValues(
          repository,
          page.values.toReversed()
        );
        validateGitHubPushObservationCommitShas(
          reference,
          extension.commitShas
        );
        return { ...extension, extendsHeadSha: page.extendsHeadSha };
      }
      const source = pushSourceFromValues(repository, page.values);
      for (const sha of source.commitShas) {
        if (seen.has(sha)) {
          throw new ActivityProcessingError(
            "source_incomplete",
            "GitHub repeated a commit across history pages."
          );
        }
        seen.add(sha);
        commitShas.push(sha);
      }
      commits.push(...source.commits);
      if (page.cursor === null) {
        break;
      }
      if (commitShas[0] !== row.headSha) {
        throw new ActivityProcessingError(
          "source_incomplete",
          "GitHub history did not start at the requested head."
        );
      }
      cursors.push(page.cursor);
      if (options.yieldAt !== undefined && Date.now() >= options.yieldAt) {
        return continuation();
      }
    }
  } catch (error) {
    if (error instanceof GitHubRequestDeadlineError && cursors.length > start) {
      return continuation();
    }
    throw error;
  }
  const ordered = commitShas.toReversed();
  validateGitHubPushObservationCommitShas(reference, ordered);
  return { commitShas: ordered, commits: commits.toReversed() };
};

export const fetchGitHubCurrentRefMembership = async (
  row: GitHubCurrentRefMembershipReference,
  options: RefHistoryOptions = {}
) =>
  await withGitHubTokenCandidate(
    row.account,
    async (token) => await refHistoryWithToken(row, token, options)
  );

export const isResumablePush = (row: GitHubActivityPushObservationReference) =>
  row.beforeSha === ZERO_SHA &&
  row.expectedCommitCount === null &&
  row.historyUntilAt === null;

// Sparse new-branch observations and complete ref repairs ask GitHub for
// identical ancestry. Preserve the observed tip even if the live branch moves.
export const fetchGitHubPushHistorySlice = async (
  row: GitHubActivityPushObservationReference & {
    historyProgress: GitHubRefRepairProgress | null;
  },
  options: RefHistoryOptions
) => {
  if (!isResumablePush(row)) {
    return await fetchGitHubPushObservationSource(row, options);
  }
  return await fetchGitHubCurrentRefMembership(
    {
      account: row.account,
      coverageSinceAt: row.historySinceAt,
      headSha: row.afterSha,
      observedAt: row.observedAt,
      progress: row.historyProgress,
      refName: row.refName,
      repository: row.repository,
      repositoryId: row.repositoryId,
    },
    options
  );
};

const fetchGitHubPullRequestDiffWithToken = async (
  row: GitHubPullRequestDiffReference,
  token: string,
  options: GitHubProviderRequestOptions
): Promise<GitHubPullRequestDiffSource> => {
  if (
    !Number.isSafeInteger(row.expectedChangedFiles) ||
    row.expectedChangedFiles < 0 ||
    row.expectedChangedFiles > GITHUB_FILE_PAGE_SIZE * MAXIMUM_GITHUB_FILE_PAGES
  ) {
    throw new ActivityProcessingError(
      "source_incomplete",
      "The pull request changed-file count exceeds the complete provider bound."
    );
  }
  let url: URL | null = githubApiUrl(
    repositoryApiPath(row.repository, `/pulls/${String(row.number)}/files`)
  );
  url.searchParams.set("per_page", String(GITHUB_FILE_PAGE_SIZE));
  const visited = new Set<string>();
  const files = new Map<string, GitHubFileChangeEvidence>();
  while (url !== null) {
    if (visited.has(url.href) || visited.size >= MAXIMUM_GITHUB_FILE_PAGES) {
      throw new ActivityProcessingError(
        "source_incomplete",
        "GitHub did not return a bounded complete pull request diff."
      );
    }
    visited.add(url.href);
    const result = await fetchJsonWithResponse(url, token, options);
    if (!Array.isArray(result.payload)) {
      throw new ActivityProcessingError(
        "source_invalid",
        "GitHub returned an invalid pull request file page."
      );
    }
    for (const value of result.payload) {
      const file = fileEvidenceFrom(value);
      if (files.has(file.filename)) {
        throw new ActivityProcessingError(
          "source_invalid",
          "GitHub repeated a pull request file across pages."
        );
      }
      files.set(file.filename, file);
    }
    url = nextGitHubPage(result.response);
  }
  if (files.size !== row.expectedChangedFiles) {
    throw new ActivityProcessingError(
      "source_incomplete",
      "GitHub returned an incomplete pull request file ledger."
    );
  }
  const completeFiles = await completeFilePatches(
    [...files.values()].toSorted((left, right) =>
      compareCodeUnitStrings(left.filename, right.filename)
    ),
    repositoryApiPath(
      row.repository,
      `/compare/${encodeURIComponent(row.baseSha)}...${encodeURIComponent(row.headSha)}`
    ),
    token,
    options
  );
  const current = await fetchJson(
    repositoryApiPath(row.repository, `/pulls/${String(row.number)}`),
    token,
    options
  );
  if (
    !isObject(current) ||
    !isObject(current.base) ||
    !isObject(current.head) ||
    current.base.sha !== row.baseSha ||
    current.head.sha !== row.headSha
  ) {
    throw new ActivityProcessingError(
      "snapshot_stale",
      "The pull request changed while its file evidence was fetched."
    );
  }
  return { files: completeFiles };
};

export const fetchGitHubPullRequestDiff = async (
  row: GitHubPullRequestDiffReference,
  options: GitHubProviderRequestOptions = {}
) =>
  await withGitHubTokenCandidate(
    row.account,
    async (token) =>
      await fetchGitHubPullRequestDiffWithToken(row, token, options)
  );

const fetchAssociatedPullRequestsWithToken = async (
  row: GitHubActivityCommitReference,
  token: string,
  options: GitHubProviderRequestOptions = {}
) => {
  const repository = repositoryReferenceFrom(row);
  let url: URL | null = githubApiUrl(
    repositoryApiPath(
      repository.fullName,
      `/commits/${encodeURIComponent(row.sha)}/pulls`
    )
  );
  url.searchParams.set("per_page", "100");
  const pullRequests = new Map<string, GitHubPullRequest>();
  const seenPages = new Set<string>();

  while (url !== null) {
    if (seenPages.has(url.href)) {
      throw new ActivityProcessingError(
        "source_invalid",
        "GitHub returned cyclic associated pull request pagination."
      );
    }
    seenPages.add(url.href);
    const result = await fetchJsonWithResponse(url, token, options);
    if (!Array.isArray(result.payload)) {
      throw new ActivityProcessingError(
        "source_invalid",
        "GitHub returned invalid associated pull requests."
      );
    }
    for (const value of result.payload) {
      const baseRepository =
        isObject(value) && isObject(value.base)
          ? repositoryFrom(value.base.repo)
          : null;
      const pullRequest =
        baseRepository === null
          ? null
          : pullRequestFromGitHub(value, baseRepository);
      if (pullRequest === null) {
        throw new ActivityProcessingError(
          "source_invalid",
          "GitHub returned an invalid associated pull request."
        );
      }
      pullRequests.set(pullRequest.nodeId, pullRequest);
    }
    url = nextGitHubPage(result.response);
  }
  const resolved = await withAuthoritativeMergeCommits(
    [...pullRequests.values()],
    token,
    options
  );
  return resolved.toSorted(comparePullRequests);
};

export const fetchGitHubAssociatedPullRequests = async (
  row: GitHubActivityCommitReference,
  options: GitHubProviderRequestOptions = {}
) => {
  const tokens = tokensForGitHubAccount(row.author);
  if (tokens.length === 0) {
    throw new ActivityProcessingError(
      "source_auth_missing",
      `No GitHub token is configured for ${row.author}.`
    );
  }
  const pullRequests = new Map<string, GitHubPullRequest>();
  let successfulTokens = 0;
  let lastError: unknown;
  for (const token of tokens) {
    try {
      const visible = await fetchAssociatedPullRequestsWithToken(
        row,
        token,
        options
      );
      successfulTokens += 1;
      for (const pullRequest of visible) {
        pullRequests.set(pullRequest.nodeId, pullRequest);
      }
    } catch (error) {
      lastError = error;
      const hiddenFromToken = githubSourceAccessIsDenied(error);
      if (!hiddenFromToken) {
        throw error;
      }
    }
  }
  if (successfulTokens === 0) {
    throw lastError instanceof Error
      ? lastError
      : new ActivityProcessingError(
          "source_unavailable",
          "No configured GitHub token can inspect associated pull requests."
        );
  }
  return [...pullRequests.values()].toSorted(comparePullRequests);
};

/**
 * Reads the versioned REST snapshot without claiming merge-SHA authority.
 * A merged snapshot can contain `mergeCommitSha: undefined` under REST 2026.
 */
export const fetchGitHubPullRequestRestSnapshotWithToken = async (
  row: GitHubActivityPullRequestReference,
  token: string,
  options: GitHubProviderRequestOptions = {}
): Promise<GitHubActivityPullRequestSnapshot> => {
  const repository = repositoryReferenceFrom(row);
  const pullRequestPath = repositoryApiPath(
    repository.fullName,
    `/pulls/${String(row.number)}`
  );
  const root = await fetchJson(pullRequestPath, token, options);
  const pullRequest = pullRequestFromGitHub(root, repository, "reconciled");
  if (pullRequest === null) {
    throw new ActivityProcessingError(
      "source_invalid",
      "GitHub returned an invalid pull request snapshot."
    );
  }
  if (!isObject(root)) {
    throw new ActivityProcessingError(
      "source_invalid",
      "GitHub returned an invalid pull request snapshot."
    );
  }
  const expectedCommitCount = requiredInteger(
    root.commits,
    "pull request commit count"
  );
  return { expectedCommitCount, pullRequest };
};

const fetchPullRequestSnapshotWithToken = async (
  row: GitHubActivityPullRequestReference,
  token: string,
  options: GitHubProviderRequestOptions = {}
): Promise<GitHubActivityPullRequestSnapshot> => {
  const snapshot = await fetchGitHubPullRequestRestSnapshotWithToken(
    row,
    token,
    options
  );
  const [resolved] = await withAuthoritativeMergeCommits(
    [snapshot.pullRequest],
    token,
    options
  );
  if (resolved === undefined) {
    throw new ActivityProcessingError(
      "source_invalid",
      "GitHub returned an invalid pull request snapshot."
    );
  }
  return {
    expectedCommitCount: snapshot.expectedCommitCount,
    pullRequest: resolved,
  };
};

const pullRequestMembershipFromValues = (
  values: readonly unknown[],
  expectedCommitCount: number,
  commitRepository: GitHubRepository,
  expectedHeadSha: string | null,
  paginationComplete = true
): GitHubActivityPullRequestMembershipSource => {
  const commitShas: string[] = [];
  const commits: GitHubCommit[] = [];
  const seen = new Set<string>();
  for (const value of values) {
    const sha = isObject(value) ? commitShaFrom(value.sha) : null;
    if (sha === null) {
      throw new ActivityProcessingError(
        "source_invalid",
        "GitHub returned an invalid pull request commit."
      );
    }
    if (seen.has(sha)) {
      continue;
    }
    seen.add(sha);
    commitShas.push(sha);
    const commit = trackedCommitFromPullRequestValue(
      value,
      sha,
      commitRepository
    );
    if (commit !== null) {
      commits.push(commit);
    }
  }
  return {
    commitShas,
    commits,
    membershipComplete:
      paginationComplete &&
      commitShas.length === expectedCommitCount &&
      (expectedHeadSha === null ||
        expectedCommitCount === 0 ||
        commitShas.at(-1) === expectedHeadSha),
  };
};

const pullRequestMembershipFromComparison = async (
  row: GitHubActivityPullRequestReference,
  expectedCommitCount: number,
  token: string,
  commitRepository: GitHubRepository,
  expectedBaseSha: string,
  expectedHeadSha: string,
  options: GitHubProviderRequestOptions
) => {
  const values = await commitComparisonValuesWithToken(
    {
      baseSha: expectedBaseSha,
      expectedCommitCount,
      headSha: expectedHeadSha,
      repository: repositoryReferenceFrom(row),
    },
    token,
    options
  );
  const membership = pullRequestMembershipFromValues(
    values,
    expectedCommitCount,
    commitRepository,
    expectedHeadSha
  );
  if (!membership.membershipComplete) {
    throw new ActivityProcessingError(
      "source_incomplete",
      "GitHub returned ambiguous pull request comparison evidence."
    );
  }
  return membership;
};

export const fetchGitHubPullRequestMembershipWithToken = async (
  row: GitHubActivityPullRequestReference,
  expectedCommitCount: number,
  token: string,
  options: {
    commitRepository?: GitHubRepository;
    deadlineAt?: number;
    expectedBaseSha?: string;
    expectedHeadSha?: string;
  } = {}
): Promise<GitHubActivityPullRequestMembershipSource> => {
  const repository = repositoryReferenceFrom(row);
  const commitRepository = options.commitRepository ?? repository;
  if (!Number.isSafeInteger(expectedCommitCount) || expectedCommitCount < 0) {
    throw new ActivityProcessingError(
      "source_invalid",
      "The expected GitHub pull request commit count is invalid."
    );
  }
  const expectedBaseSha =
    options.expectedBaseSha === undefined
      ? null
      : commitShaFrom(options.expectedBaseSha);
  const expectedHeadSha =
    options.expectedHeadSha === undefined
      ? null
      : commitShaFrom(options.expectedHeadSha);
  if (
    (options.expectedBaseSha !== undefined && expectedBaseSha === null) ||
    (options.expectedHeadSha !== undefined && expectedHeadSha === null)
  ) {
    throw new ActivityProcessingError(
      "source_invalid",
      "The expected GitHub pull request comparison is invalid."
    );
  }
  if (
    expectedCommitCount > GITHUB_PULL_REQUEST_COMMIT_LIMIT &&
    expectedBaseSha !== null &&
    expectedHeadSha !== null
  ) {
    return await pullRequestMembershipFromComparison(
      row,
      expectedCommitCount,
      token,
      commitRepository,
      expectedBaseSha,
      expectedHeadSha,
      options
    );
  }
  const pullRequestPath = repositoryApiPath(
    repository.fullName,
    `/pulls/${String(row.number)}`
  );
  let url: URL | null = githubApiUrl(`${pullRequestPath}/commits`);
  url.searchParams.set("per_page", "100");
  const values: unknown[] = [];

  for (
    let page = 0;
    url !== null && page < Math.ceil(GITHUB_PULL_REQUEST_COMMIT_LIMIT / 100);
    page += 1
  ) {
    const result = await fetchJsonWithResponse(url, token, options);
    if (!Array.isArray(result.payload)) {
      throw new ActivityProcessingError(
        "source_invalid",
        "GitHub returned invalid pull request commits."
      );
    }
    values.push(...result.payload);
    url = nextGitHubPage(result.response);
  }

  const membership = pullRequestMembershipFromValues(
    values,
    expectedCommitCount,
    commitRepository,
    expectedHeadSha,
    url === null
  );
  return membership.membershipComplete ||
    expectedBaseSha === null ||
    expectedHeadSha === null
    ? membership
    : await pullRequestMembershipFromComparison(
        row,
        expectedCommitCount,
        token,
        commitRepository,
        expectedBaseSha,
        expectedHeadSha,
        options
      );
};

export const fetchGitHubPullRequestSnapshot = async (
  row: GitHubActivityPullRequestReference,
  options: GitHubProviderRequestOptions = {}
) =>
  await withGitHubTokenCandidate(
    row.account,
    async (token) =>
      await fetchPullRequestSnapshotWithToken(row, token, options)
  );

export const fetchGitHubPullRequestMembership = async (
  row: GitHubActivityPullRequestReference,
  expectedCommitCount: number,
  options: {
    commitRepository?: GitHubRepository;
    deadlineAt?: number;
    expectedBaseSha?: string;
    expectedHeadSha?: string;
  } = {}
) =>
  await withGitHubTokenCandidate(
    row.account,
    async (token) =>
      await fetchGitHubPullRequestMembershipWithToken(
        row,
        expectedCommitCount,
        token,
        options
      )
  );
