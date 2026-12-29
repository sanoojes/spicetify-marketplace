export const GITHUB_API_VERSION = "2026-03-10";
const DEFAULT_SECONDARY_BACKOFF_MS = 60_000;
const MAX_SECONDARY_BACKOFF_MS = 15 * 60_000;
const MAX_INLINE_RETRY_MS = 5_000;
const LATEST_RELEASE_CACHE_TTL_MS = 5 * 60_000;

export type RateLimitState = {
  resource: string;
  limit: number | null;
  remaining: number | null;
  used: number | null;
  resetAt: number | null;
  blockedUntil: number;
  consecutiveSecondaryHits: number;
};

export class GitHubRateLimitError extends Error {
  status: number;
  resource: string;
  retryAt: number;
  isSecondary: boolean;

  constructor(message: string, options: { status: number; resource: string; retryAt: number; isSecondary: boolean }) {
    super(message);
    this.name = "GitHubRateLimitError";
    this.status = options.status;
    this.resource = options.resource;
    this.retryAt = options.retryAt;
    this.isSecondary = options.isSecondary;
  }
}

const rateLimits = new Map<string, RateLimitState>();
const inFlightGets = new Map<string, Promise<Response>>();
let latestReleaseCache: { data: Record<string, unknown>; expiresAt: number } | null = null;

function inferResource(url: string): string {
  try {
    const { pathname } = new URL(url);
    if (pathname.startsWith("/search/")) return "search";
  } catch {
    // Fall back to core bucket when URL cannot be parsed.
  }
  return "core";
}

function getOrCreateState(resource: string): RateLimitState {
  let state = rateLimits.get(resource);
  if (!state) {
    state = {
      resource,
      limit: null,
      remaining: null,
      used: null,
      resetAt: null,
      blockedUntil: 0,
      consecutiveSecondaryHits: 0
    };
    rateLimits.set(resource, state);
  }
  return state;
}

function parseIntHeader(headers: Headers, name: string): number | null {
  const raw = headers.get(name);
  if (raw === null || raw.trim() === "") return null;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) ? parsed : null;
}

function parseRetryAfterMs(headers: Headers): number | null {
  const raw = headers.get("retry-after");
  if (!raw) return null;

  const seconds = Number.parseInt(raw, 10);
  if (/^\d+$/.test(raw.trim()) && Number.isFinite(seconds)) {
    return Math.max(0, seconds * 1000);
  }

  const dateMs = Date.parse(raw);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, dateMs - Date.now());
  }

  return null;
}

function updateRateLimitFromHeaders(fallbackResource: string, headers: Headers): RateLimitState {
  const resource = headers.get("x-ratelimit-resource")?.trim() || fallbackResource;
  const state = getOrCreateState(resource);

  const limit = parseIntHeader(headers, "x-ratelimit-limit");
  const remaining = parseIntHeader(headers, "x-ratelimit-remaining");
  const used = parseIntHeader(headers, "x-ratelimit-used");
  const resetSeconds = parseIntHeader(headers, "x-ratelimit-reset");

  if (limit !== null) state.limit = limit;
  if (remaining !== null) state.remaining = remaining;
  if (used !== null) state.used = used;
  if (resetSeconds !== null) state.resetAt = resetSeconds * 1000;

  // If the primary window is exhausted, block until x-ratelimit-reset so callers stop hitting GitHub.
  if (remaining === 0 && state.resetAt !== null && state.resetAt > Date.now()) {
    state.blockedUntil = Math.max(state.blockedUntil, state.resetAt);
  }

  return state;
}

function isRateLimitResponse(status: number, headers: Headers, bodyText: string): boolean {
  if (status === 429) return true;
  if (status !== 403) return false;
  if (headers.get("x-ratelimit-remaining") === "0") return true;
  if (headers.has("retry-after")) return true;
  return /rate limit/i.test(bodyText);
}

function computeBackoffMs(state: RateLimitState, headers: Headers): { waitMs: number; isSecondary: boolean } {
  const retryAfterMs = parseRetryAfterMs(headers);
  if (retryAfterMs !== null) {
    state.consecutiveSecondaryHits += 1;
    return { waitMs: retryAfterMs, isSecondary: true };
  }

  const now = Date.now();
  if (state.remaining === 0 && state.resetAt !== null && state.resetAt > now) {
    return { waitMs: state.resetAt - now, isSecondary: false };
  }

  // Per GitHub docs: secondary rate limit without retry-after -> wait >= 1 min, then back off exponentially.
  const exponent = state.consecutiveSecondaryHits;
  state.consecutiveSecondaryHits += 1;
  const waitMs = Math.min(DEFAULT_SECONDARY_BACKOFF_MS * 2 ** exponent, MAX_SECONDARY_BACKOFF_MS);
  return { waitMs, isSecondary: true };
}

function buildHeaders(init?: RequestInit): Headers {
  const headers = new Headers(init?.headers);
  if (!headers.has("Accept")) headers.set("Accept", "application/vnd.github+json");
  if (!headers.has("X-GitHub-Api-Version")) headers.set("X-GitHub-Api-Version", GITHUB_API_VERSION);
  if (init?.body !== undefined && !headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  return headers;
}

export function getRateLimitState(resource = "core"): RateLimitState | undefined {
  const state = rateLimits.get(resource);
  return state ? { ...state } : undefined;
}

export function isRateLimitError(error: unknown): error is GitHubRateLimitError {
  return error instanceof GitHubRateLimitError;
}

async function performGitHubFetch(url: string, init: RequestInit | undefined, maxRetries: number): Promise<Response> {
  const resource = inferResource(url);
  const headers = buildHeaders(init);

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const state = getOrCreateState(resource);
    const now = Date.now();

    if (state.blockedUntil > now) {
      const waitMs = state.blockedUntil - now;
      throw new GitHubRateLimitError(
        `GitHub API rate limit active for ${resource} (${Math.ceil(waitMs / 1000)}s left)`,
        {
          status: 429,
          resource,
          retryAt: state.blockedUntil,
          isSecondary: state.remaining !== 0
        }
      );
    }

    const response = await fetch(url, { ...init, headers });
    const updatedState = updateRateLimitFromHeaders(resource, response.headers);

    if (response.status === 403 || response.status === 429) {
      const bodyText = await response
        .clone()
        .text()
        .catch(() => "");

      if (isRateLimitResponse(response.status, response.headers, bodyText)) {
        const { waitMs, isSecondary } = computeBackoffMs(updatedState, response.headers);
        const retryAt = Date.now() + waitMs;
        updatedState.blockedUntil = Math.max(updatedState.blockedUntil, retryAt);

        if (attempt < maxRetries && waitMs <= MAX_INLINE_RETRY_MS) {
          await new Promise((resolve) => setTimeout(resolve, waitMs));
          continue;
        }

        throw new GitHubRateLimitError(
          `GitHub API ${isSecondary ? "secondary " : ""}rate limit exceeded for ${updatedState.resource} (retry in ${Math.ceil(waitMs / 1000)}s)`,
          {
            status: response.status,
            resource: updatedState.resource,
            retryAt,
            isSecondary
          }
        );
      }
    }

    if (response.ok) {
      updatedState.consecutiveSecondaryHits = 0;
    }

    return response;
  }

  throw new Error(`GitHub API request failed after ${maxRetries + 1} attempts: ${url}`);
}

/**
 * Fetch from the GitHub REST API with version headers, per-resource
 * `x-ratelimit-*` tracking, `retry-after` / exponential backoff, and
 * concurrent GET deduplication.
 */
export async function githubFetch(
  url: string,
  init?: RequestInit,
  options?: { maxRetries?: number }
): Promise<Response> {
  const maxRetries = options?.maxRetries ?? 1;
  const method = (init?.method ?? "GET").toUpperCase();

  if (method !== "GET") {
    return performGitHubFetch(url, init, maxRetries);
  }

  const existing = inFlightGets.get(url);
  if (existing) {
    const response = await existing;
    return response.clone();
  }

  const request = performGitHubFetch(url, init, maxRetries).finally(() => {
    inFlightGets.delete(url);
  });
  inFlightGets.set(url, request);
  const response = await request;
  return response.clone();
}

/**
 * Fetch the latest release JSON with a short in-memory TTL so Grid and
 * UpdateModal share one request instead of hitting GitHub twice.
 */
export async function fetchLatestReleaseJson(url: string): Promise<Record<string, unknown> | null> {
  if (latestReleaseCache && latestReleaseCache.expiresAt > Date.now()) {
    return latestReleaseCache.data;
  }

  const response = await githubFetch(url);
  if (!response.ok) return null;

  const data = (await response.json()) as Record<string, unknown>;
  if (data && !data.message) {
    latestReleaseCache = {
      data,
      expiresAt: Date.now() + LATEST_RELEASE_CACHE_TTL_MS
    };
  }
  return data;
}
