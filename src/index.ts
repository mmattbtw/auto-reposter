#!/usr/bin/env bun

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

const DEFAULT_SOURCE_INSTANCE = "https://mastodon.social";
const DEFAULT_SOURCE_ACCT = "matt.evil.gay@bsky.brid.gy";
const DEFAULT_DEST_INSTANCE = "https://fediverse.mmatt.net";
const DEFAULT_STATE_FILE = ".auto-reposter-state.json";
const DEFAULT_BSKY_RESOLVER = "https://public.api.bsky.app";
const DEFAULT_JETSTREAM_INSTANCE = "wss://jetstream2.us-east.bsky.network/subscribe";
const DEFAULT_BRIDGY_BSKY_INSTANCE = "https://bsky.brid.gy";
const RETRY_QUEUE_INTERVAL_MS = 15_000;
const RETRY_DELAYS_MS = [15_000, 30_000, 60_000, 120_000, 300_000, 600_000];
const DEFAULT_OAUTH_CLIENT_NAME = "auto-reposter";
const DEFAULT_OAUTH_REDIRECT_URI = "urn:ietf:wg:oauth:2.0:oob";
const DEFAULT_OAUTH_SCOPES = "read:search write:statuses";

type Config = {
  command: "repost" | "watch" | "create-oauth-app" | "print-oauth-url" | "exchange-oauth-code";
  sourceInstance: string;
  sourceAcct: string;
  sourceBskyHandle: string;
  destInstance: string;
  destToken: string;
  bskyResolver: string;
  jetstreamInstance: string;
  bridgyBskyInstance: string;
  stateFile: string;
  limit: number;
  dryRun: boolean;
  fallbackPostLink: boolean;
  includeReplies: boolean;
  includeMentionStarts: boolean;
  markSeen: boolean;
  oauthClientName: string;
  oauthRedirectUri: string;
  oauthScopes: string;
  oauthClientId: string;
  oauthClientSecret: string;
  oauthCode: string;
};

type Account = {
  id: string;
};

type Status = {
  id: string;
  uri: string;
  url?: string | null;
  content?: string;
  visibility?: string;
  in_reply_to_id?: string | null;
  account?: Account;
};

type SearchResult = {
  statuses?: Status[];
};

type State = {
  repostedSourceIds: string[];
  queuedPosts: QueuedPost[];
  lastCheckedAt?: string;
};

type QueuedPost = {
  id: string;
  uri: string;
  url?: string | null;
  content?: string;
  visibility?: string;
  in_reply_to_id?: string | null;
  attempts: number;
  firstSeenAt: string;
  nextAttemptAt: string;
  lastAttemptAt?: string;
  lastError?: string;
};

type OAuthApp = {
  client_id: string;
  client_secret: string;
};

type OAuthToken = {
  access_token: string;
  scope?: string;
  token_type?: string;
};

type BskyIdentity = {
  did: string;
};

type JetstreamEvent = {
  did?: string;
  time_us?: number;
  kind?: string;
  commit?: {
    operation?: string;
    collection?: string;
    rkey?: string;
    record?: {
      text?: string;
      reply?: unknown;
    };
  };
};

class ReposterError extends Error {}

class MastodonClient {
  readonly instance: string;
  readonly token?: string;

  constructor(instance: string, token?: string) {
    this.instance = instance.replace(/\/+$/, "");
    this.token = token;
  }

  async get<T>(path: string, params?: Record<string, string | number | boolean>): Promise<T> {
    return this.request<T>("GET", path, undefined, params);
  }

  async post<T>(path: string, data?: Record<string, string>): Promise<T> {
    return this.request<T>("POST", path, data);
  }

  private async request<T>(
    method: string,
    path: string,
    data?: Record<string, string>,
    params?: Record<string, string | number | boolean>,
  ): Promise<T> {
    const url = new URL(`${this.instance}${path}`);
    for (const [key, value] of Object.entries(params ?? {})) {
      url.searchParams.set(key, String(value));
    }

    const headers = new Headers({ "User-Agent": "auto-reposter/0.1" });
    let body: URLSearchParams | undefined;
    if (this.token) headers.set("Authorization", `Bearer ${this.token}`);
    if (data) {
      headers.set("Content-Type", "application/x-www-form-urlencoded");
      body = new URLSearchParams(data);
    }

    const response = await fetch(url, { method, headers, body });
    if (!response.ok) {
      throw new ReposterError(`${method} ${url.toString()} failed: ${response.status} ${await response.text()}`);
    }
    if (response.status === 204) return undefined as T;
    return (await response.json()) as T;
  }
}

function loadDotEnv(path = ".env"): void {
  if (!existsSync(path)) return;

  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || !trimmed.includes("=")) continue;

    const [rawKey, ...rawValue] = trimmed.split("=");
    const key = rawKey.trim();
    const value = rawValue.join("=").trim().replace(/^['"]|['"]$/g, "");
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

function parseArgs(argv: string[]): Config {
  loadDotEnv();

  const config: Config = {
    command: "repost",
    sourceInstance: process.env.SOURCE_INSTANCE ?? DEFAULT_SOURCE_INSTANCE,
    sourceAcct: process.env.SOURCE_ACCT ?? DEFAULT_SOURCE_ACCT,
    sourceBskyHandle: process.env.SOURCE_BSKY_HANDLE ?? "",
    destInstance: process.env.DEST_INSTANCE ?? DEFAULT_DEST_INSTANCE,
    destToken: process.env.DEST_TOKEN ?? "",
    bskyResolver: process.env.BSKY_RESOLVER ?? DEFAULT_BSKY_RESOLVER,
    jetstreamInstance: process.env.JETSTREAM_INSTANCE ?? DEFAULT_JETSTREAM_INSTANCE,
    bridgyBskyInstance: process.env.BRIDGY_BSKY_INSTANCE ?? DEFAULT_BRIDGY_BSKY_INSTANCE,
    stateFile: process.env.STATE_FILE ?? DEFAULT_STATE_FILE,
    limit: Number(process.env.LIMIT ?? "20"),
    dryRun: false,
    fallbackPostLink: false,
    includeReplies: false,
    includeMentionStarts: false,
    markSeen: false,
    oauthClientName: process.env.OAUTH_CLIENT_NAME ?? DEFAULT_OAUTH_CLIENT_NAME,
    oauthRedirectUri: process.env.OAUTH_REDIRECT_URI ?? DEFAULT_OAUTH_REDIRECT_URI,
    oauthScopes: process.env.OAUTH_SCOPES ?? DEFAULT_OAUTH_SCOPES,
    oauthClientId: process.env.OAUTH_CLIENT_ID ?? "",
    oauthClientSecret: process.env.OAUTH_CLIENT_SECRET ?? "",
    oauthCode: process.env.OAUTH_CODE ?? "",
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    const next = () => {
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) throw new ReposterError(`${arg} requires a value`);
      index += 1;
      return value;
    };

    switch (arg) {
      case "create-oauth-app":
        config.command = "create-oauth-app";
        break;
      case "watch":
        config.command = "watch";
        break;
      case "print-oauth-url":
        config.command = "print-oauth-url";
        break;
      case "exchange-oauth-code":
        config.command = "exchange-oauth-code";
        break;
      case "--source-instance":
        config.sourceInstance = next();
        break;
      case "--source-acct":
        config.sourceAcct = next();
        break;
      case "--source-bsky-handle":
        config.sourceBskyHandle = next();
        break;
      case "--dest-instance":
        config.destInstance = next();
        break;
      case "--dest-token":
        config.destToken = next();
        break;
      case "--bsky-resolver":
        config.bskyResolver = next();
        break;
      case "--jetstream-instance":
        config.jetstreamInstance = next();
        break;
      case "--bridgy-bsky-instance":
        config.bridgyBskyInstance = next();
        break;
      case "--oauth-client-name":
        config.oauthClientName = next();
        break;
      case "--oauth-redirect-uri":
        config.oauthRedirectUri = next();
        break;
      case "--oauth-scopes":
        config.oauthScopes = next();
        break;
      case "--oauth-client-id":
        config.oauthClientId = next();
        break;
      case "--oauth-client-secret":
        config.oauthClientSecret = next();
        break;
      case "--oauth-code":
        config.oauthCode = next();
        break;
      case "--state-file":
        config.stateFile = next();
        break;
      case "--limit":
        config.limit = Number(next());
        break;
      case "--dry-run":
        config.dryRun = true;
        break;
      case "--fallback-post-link":
        config.fallbackPostLink = true;
        break;
      case "--include-replies":
        config.includeReplies = true;
        break;
      case "--include-mention-starts":
        config.includeMentionStarts = true;
        break;
      case "--mark-seen":
        config.markSeen = true;
        break;
      case "--help":
      case "-h":
        printHelp();
        process.exit(0);
      default:
        throw new ReposterError(`Unknown argument: ${arg}`);
    }
  }

  if (!Number.isInteger(config.limit) || config.limit < 1 || config.limit > 40) {
    throw new ReposterError("--limit must be an integer from 1 to 40");
  }
  if ((config.command === "repost" || config.command === "watch") && !config.destToken && !config.dryRun && !config.markSeen) {
    throw new ReposterError("DEST_TOKEN is required unless --dry-run or --mark-seen is set.");
  }
  if (config.command === "exchange-oauth-code") {
    if (!config.oauthClientId) throw new ReposterError("OAUTH_CLIENT_ID or --oauth-client-id is required.");
    if (!config.oauthClientSecret) throw new ReposterError("OAUTH_CLIENT_SECRET or --oauth-client-secret is required.");
    if (!config.oauthCode) throw new ReposterError("OAUTH_CODE or --oauth-code is required.");
  }
  if (config.command === "print-oauth-url" && !config.oauthClientId) {
    throw new ReposterError("OAUTH_CLIENT_ID or --oauth-client-id is required.");
  }

  config.sourceAcct = config.sourceAcct.replace(/^@/, "");
  config.sourceBskyHandle = (config.sourceBskyHandle || bskyHandleFromBridgedAcct(config.sourceAcct)).replace(/^@/, "");
  return config;
}

function printHelp(): void {
  console.log(`Usage:
  bun run start -- [options]
  bun run start -- watch [options]
  bun run start -- create-oauth-app [options]
  bun run start -- print-oauth-url [options]
  bun run start -- exchange-oauth-code [options]

Options:
  --source-instance URL   Instance used to read source account
  --source-acct ACCT      Source acct without leading @
  --source-bsky-handle HANDLE
                          Original Bluesky handle for watch mode
  --dest-instance URL     Destination instance
  --dest-token TOKEN      Destination access token, or set DEST_TOKEN
  --bsky-resolver URL     Bluesky API host for handle resolution
  --jetstream-instance URL
                          Bluesky Jetstream websocket URL
  --bridgy-bsky-instance URL
                          Bridgy Fed Bluesky bridge URL
  --oauth-client-name NAME
                          OAuth app name, default auto-reposter
  --oauth-redirect-uri URI
                          OAuth redirect URI, default urn:ietf:wg:oauth:2.0:oob
  --oauth-scopes SCOPES   OAuth scopes, default "read:search write:statuses"
  --oauth-client-id ID    OAuth client ID for exchange-oauth-code
  --oauth-client-secret SECRET
                          OAuth client secret for exchange-oauth-code
  --oauth-code CODE       Authorization code for exchange-oauth-code
  --state-file PATH       State JSON path
  --limit N               Recent source statuses to inspect, 1-40
  --dry-run               Print what would be reposted
  --mark-seen             Mark visible source statuses handled, then exit
  --include-replies       Include replies from the source account
  --include-mention-starts
                          Include posts whose visible text starts with @
  --fallback-post-link    Publish a link post if boosting cannot resolve
`);
}

function authorizationUrl(config: Config): string {
  const url = new URL(`${config.destInstance.replace(/\/+$/, "")}/oauth/authorize`);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", config.oauthClientId);
  url.searchParams.set("redirect_uri", config.oauthRedirectUri);
  url.searchParams.set("scope", config.oauthScopes);
  return url.toString();
}

async function createOAuthApp(config: Config): Promise<void> {
  const client = new MastodonClient(config.destInstance);
  const app = await client.post<OAuthApp>("/api/v1/apps", {
    client_name: config.oauthClientName,
    redirect_uris: config.oauthRedirectUri,
    scopes: config.oauthScopes,
    website: "https://github.com/mmattbtw/auto-reposter",
  });

  config.oauthClientId = app.client_id;
  config.oauthClientSecret = app.client_secret;

  console.info("OAuth app created.");
  console.info("");
  console.info("Add these to .env:");
  console.info(`OAUTH_CLIENT_ID=${app.client_id}`);
  console.info(`OAUTH_CLIENT_SECRET=${app.client_secret}`);
  console.info(`OAUTH_REDIRECT_URI=${config.oauthRedirectUri}`);
  console.info(`OAUTH_SCOPES=${config.oauthScopes}`);
  console.info("");
  console.info("Authorize the app:");
  console.info(authorizationUrl(config));
  console.info("");
  console.info("After approving it, exchange the authorization code:");
  console.info("bun run start -- exchange-oauth-code --oauth-code CODE_FROM_BROWSER");
}

async function exchangeOAuthCode(config: Config): Promise<void> {
  const client = new MastodonClient(config.destInstance);
  const token = await client.post<OAuthToken>("/oauth/token", {
    grant_type: "authorization_code",
    client_id: config.oauthClientId,
    client_secret: config.oauthClientSecret,
    redirect_uri: config.oauthRedirectUri,
    scope: config.oauthScopes,
    code: config.oauthCode,
  });

  console.info("OAuth token received.");
  console.info("");
  console.info("Add this to .env:");
  console.info(`DEST_TOKEN=${token.access_token}`);
  if (token.scope) console.info(`# granted scopes: ${token.scope}`);
}

function loadState(path: string): State {
  if (!existsSync(path)) return { repostedSourceIds: [], queuedPosts: [] };

  const rawState = JSON.parse(readFileSync(path, "utf8")) as Partial<State> & {
    reposted_source_ids?: string[];
  };
  return {
    repostedSourceIds: rawState.repostedSourceIds ?? rawState.reposted_source_ids ?? [],
    queuedPosts: rawState.queuedPosts ?? [],
    lastCheckedAt: rawState.lastCheckedAt,
  };
}

function saveState(path: string, state: State): void {
  const dir = dirname(path);
  if (dir !== ".") mkdirSync(dir, { recursive: true });

  const tmpPath = `${path}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  renameSync(tmpPath, path);
}

async function lookupAccount(client: MastodonClient, acct: string): Promise<Account> {
  return client.get<Account>("/api/v1/accounts/lookup", { acct });
}

async function fetchStatuses(
  client: MastodonClient,
  accountId: string,
  limit: number,
  includeReplies: boolean,
): Promise<Status[]> {
  const statuses = await client.get<Status[]>(`/api/v1/accounts/${accountId}/statuses`, {
    limit,
    exclude_reblogs: true,
    exclude_replies: !includeReplies,
  });
  return [...statuses].reverse();
}

async function resolveStatusOnDestination(client: MastodonClient, sourceUrl: string): Promise<Status | null> {
  const result = await client.get<SearchResult>("/api/v2/search", {
    q: sourceUrl,
    type: "statuses",
    resolve: true,
    limit: 1,
  });
  return result.statuses?.[0] ?? null;
}

async function boostStatus(client: MastodonClient, statusId: string): Promise<void> {
  await client.post<unknown>(`/api/v1/statuses/${statusId}/reblog`);
}

async function publishLinkPost(client: MastodonClient, sourceStatus: Status): Promise<void> {
  const sourceUrl = sourceStatus.url ?? sourceStatus.uri;
  const text = htmlToText(sourceStatus.content ?? "");
  const status = `${text}\n\n${sourceUrl}`.trim();
  await client.post<unknown>("/api/v1/statuses", {
    status,
    visibility: sourceStatus.visibility ?? "public",
  });
}

function htmlToText(value: string): string {
  return value
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function bskyHandleFromBridgedAcct(acct: string): string {
  return acct.replace(/@bsky\.brid\.gy$/i, "");
}

function startsWithMention(status: Status): boolean {
  return htmlToText(status.content ?? "").startsWith("@");
}

function shouldSkipStatus(config: Config, status: Status): string | null {
  if (status.visibility === "direct") return "direct status";
  if (!config.includeReplies && status.in_reply_to_id) return "reply";
  if (!config.includeMentionStarts && startsWithMention(status)) return "likely reply";
  return null;
}

function markSeen(state: State, sourceId: string): void {
  state.repostedSourceIds.push(sourceId);
  state.repostedSourceIds = state.repostedSourceIds.slice(-1000);
}

function removeQueuedPost(state: State, sourceId: string): void {
  state.queuedPosts = state.queuedPosts.filter((post) => post.id !== sourceId);
}

function queuedPostToStatus(post: QueuedPost): Status {
  return {
    id: post.id,
    uri: post.uri,
    url: post.url,
    content: post.content,
    visibility: post.visibility,
    in_reply_to_id: post.in_reply_to_id,
  };
}

function enqueuePost(state: State, status: Status, error: unknown): void {
  const now = new Date();
  const existing = state.queuedPosts.find((post) => post.id === status.id);
  const attempts = (existing?.attempts ?? 0) + 1;
  const delayMs = RETRY_DELAYS_MS[Math.min(attempts - 1, RETRY_DELAYS_MS.length - 1)];
  const nextAttemptAt = new Date(now.getTime() + delayMs).toISOString();

  const queuedPost: QueuedPost = {
    id: status.id,
    uri: status.uri,
    url: status.url,
    content: status.content,
    visibility: status.visibility,
    in_reply_to_id: status.in_reply_to_id,
    attempts,
    firstSeenAt: existing?.firstSeenAt ?? now.toISOString(),
    nextAttemptAt,
    lastAttemptAt: now.toISOString(),
    lastError: error instanceof Error ? error.message : String(error),
  };

  if (existing) Object.assign(existing, queuedPost);
  else state.queuedPosts.push(queuedPost);
}

async function processRetryQueue(config: Config, dest: MastodonClient, state: State, seen: Set<string>): Promise<number> {
  const now = Date.now();
  let handledCount = 0;

  for (const post of [...state.queuedPosts]) {
    if (seen.has(post.id)) {
      removeQueuedPost(state, post.id);
      continue;
    }
    if (Date.parse(post.nextAttemptAt) > now) continue;

    console.info(`Retrying queued post ${post.url ?? post.uri} (attempt ${post.attempts + 1})`);
    handledCount += await handleSourceStatus(config, dest, state, seen, queuedPostToStatus(post), {
      queueOnUnresolved: true,
    });
  }

  if (handledCount > 0 || state.queuedPosts.length > 0) saveState(config.stateFile, state);
  return handledCount;
}

async function repostOnce(config: Config): Promise<number> {
  const source = new MastodonClient(config.sourceInstance);
  const dest = new MastodonClient(config.destInstance, config.destToken || undefined);
  const state = loadState(config.stateFile);
  const seen = new Set(state.repostedSourceIds);

  const account = await lookupAccount(source, config.sourceAcct);
  const statuses = await fetchStatuses(source, account.id, config.limit, config.includeReplies);

  if (config.markSeen) {
    for (const status of statuses) {
      if (!seen.has(status.id)) markSeen(state, status.id);
    }
    state.lastCheckedAt = new Date().toISOString();
    saveState(config.stateFile, state);
    console.info(`Marked ${statuses.length} visible source status(es) as seen.`);
    return 0;
  }

  let repostedCount = 0;
  for (const status of statuses) {
    if (seen.has(status.id)) continue;

    repostedCount += await handleSourceStatus(config, dest, state, seen, status);
  }

  if (!config.dryRun) {
    state.lastCheckedAt = new Date().toISOString();
    saveState(config.stateFile, state);
  }

  return repostedCount;
}

async function handleSourceStatus(
  config: Config,
  dest: MastodonClient,
  state: State,
  seen: Set<string>,
  status: Status,
  options: { queueOnUnresolved?: boolean } = {},
): Promise<number> {
  const sourceUrl = status.url ?? status.uri;
  const skipReason = shouldSkipStatus(config, status);
  if (skipReason) {
    console.info(`Skipping ${skipReason} ${sourceUrl}`);
    markSeen(state, status.id);
    removeQueuedPost(state, status.id);
    saveState(config.stateFile, state);
    seen.add(status.id);
    return 0;
  }

  if (config.dryRun) {
    console.info(`Would repost ${sourceUrl}`);
    return 0;
  }

  console.info(`Resolving ${sourceUrl} on ${config.destInstance}`);
  const resolved = await resolveStatusOnDestination(dest, sourceUrl);
  if (resolved) {
    console.info(`Boosting ${sourceUrl} as destination status ${resolved.id}`);
    await boostStatus(dest, resolved.id);
    removeQueuedPost(state, status.id);
  } else if (config.fallbackPostLink) {
    console.info(`Could not resolve ${sourceUrl}; publishing link post`);
    await publishLinkPost(dest, status);
    removeQueuedPost(state, status.id);
  } else if (options.queueOnUnresolved) {
    const error = new ReposterError(`Could not resolve ${sourceUrl} on ${config.destInstance}`);
    enqueuePost(state, status, error);
    const queued = state.queuedPosts.find((post) => post.id === status.id);
    console.warn(
      `Could not resolve ${sourceUrl}; queued retry ` +
        `${queued ? `for ${queued.nextAttemptAt}` : "for later"}.`,
    );
    saveState(config.stateFile, state);
    return 0;
  } else {
    console.warn(
      `Could not resolve ${sourceUrl} on ${config.destInstance}. ` +
        "Re-run with --fallback-post-link to publish a link.",
    );
    return 0;
  }

  markSeen(state, status.id);
  removeQueuedPost(state, status.id);
  saveState(config.stateFile, state);
  seen.add(status.id);
  return 1;
}

async function watchSourceStream(config: Config): Promise<void> {
  const dest = new MastodonClient(config.destInstance, config.destToken || undefined);
  const sourceDid = await resolveBskyHandle(config);
  const state = loadState(config.stateFile);
  const seen = new Set(state.repostedSourceIds);
  let retryQueueActive = false;

  console.info(`Watching ${config.sourceBskyHandle} (${sourceDid}) on Bluesky Jetstream`);

  const drainRetryQueue = async () => {
    if (retryQueueActive) return;
    retryQueueActive = true;
    try {
      await processRetryQueue(config, dest, state, seen);
    } catch (error) {
      console.error(error instanceof Error ? error.message : error);
    } finally {
      retryQueueActive = false;
    }
  };

  await drainRetryQueue();
  setInterval(() => {
    void drainRetryQueue();
  }, RETRY_QUEUE_INTERVAL_MS);

  let reconnectDelayMs = 1000;
  let cursor: number | undefined;
  while (true) {
    try {
      await readJetstream(config, sourceDid, cursor, async (event) => {
        if (event.time_us) cursor = event.time_us - 5_000_000;
        const status = statusFromJetstreamEvent(config, event);
        if (!status || seen.has(status.id)) return;

        const handled = await handleSourceStatus(config, dest, state, seen, status, { queueOnUnresolved: true });
        if (handled > 0) {
          state.lastCheckedAt = new Date().toISOString();
          saveState(config.stateFile, state);
        }
        await drainRetryQueue();
      });
    } catch (error) {
      console.error(error instanceof Error ? error.message : error);
    }

    console.warn(`Stream disconnected; reconnecting in ${Math.round(reconnectDelayMs / 1000)}s`);
    await Bun.sleep(reconnectDelayMs);
    reconnectDelayMs = Math.min(reconnectDelayMs * 2, 30000);
  }
}

async function resolveBskyHandle(config: Config): Promise<string> {
  if (!config.sourceBskyHandle) {
    throw new ReposterError("SOURCE_BSKY_HANDLE or --source-bsky-handle is required for watch mode.");
  }

  const url = new URL(`${config.bskyResolver.replace(/\/+$/, "")}/xrpc/com.atproto.identity.resolveHandle`);
  url.searchParams.set("handle", config.sourceBskyHandle);
  const response = await fetch(url, { headers: { "User-Agent": "auto-reposter/0.1" } });
  if (!response.ok) {
    throw new ReposterError(`GET ${url.toString()} failed: ${response.status} ${await response.text()}`);
  }

  const identity = (await response.json()) as BskyIdentity;
  if (!identity.did) throw new ReposterError(`Could not resolve Bluesky handle: ${config.sourceBskyHandle}`);
  return identity.did;
}

function jetstreamUrl(config: Config, sourceDid: string, cursor?: number): string {
  const url = new URL(config.jetstreamInstance);
  url.searchParams.append("wantedCollections", "app.bsky.feed.post");
  url.searchParams.append("wantedDids", sourceDid);
  if (cursor !== undefined) url.searchParams.set("cursor", String(cursor));
  return url.toString();
}

function statusFromJetstreamEvent(config: Config, event: JetstreamEvent): Status | null {
  const commit = event.commit;
  if (
    event.kind !== "commit" ||
    !event.did ||
    commit?.operation !== "create" ||
    commit.collection !== "app.bsky.feed.post" ||
    !commit.rkey
  ) {
    return null;
  }

  const atUri = `at://${event.did}/app.bsky.feed.post/${commit.rkey}`;
  const sourceUrl = `${config.bridgyBskyInstance.replace(/\/+$/, "")}/convert/ap/${atUri}`;
  return {
    id: atUri,
    uri: sourceUrl,
    url: sourceUrl,
    content: commit.record?.text ?? "",
    visibility: "public",
    in_reply_to_id: commit.record?.reply ? atUri : null,
  };
}

async function readJetstream(
  config: Config,
  sourceDid: string,
  cursor: number | undefined,
  onEvent: (event: JetstreamEvent) => Promise<void>,
): Promise<void> {
  const url = jetstreamUrl(config, sourceDid, cursor);
  console.info(`Streaming from ${url}`);

  await new Promise<void>((resolve, reject) => {
    const socket = new WebSocket(url);
    let settled = false;
    let pending = Promise.resolve();

    const finish = (error?: unknown) => {
      if (settled) return;
      settled = true;
      if (error) reject(error);
      else resolve();
    };

    socket.addEventListener("open", () => {
      console.info("Jetstream connected.");
    });
    socket.addEventListener("message", (message) => {
      pending = pending
        .then(async () => {
          if (typeof message.data !== "string") return;
          await onEvent(JSON.parse(message.data) as JetstreamEvent);
        })
        .catch(finish);
    });
    socket.addEventListener("error", () => finish(new ReposterError("Jetstream websocket error")));
    socket.addEventListener("close", () => {
      pending.then(() => finish()).catch(finish);
    });
  });
}

async function main(): Promise<number> {
  const config = parseArgs(Bun.argv.slice(2));

  if (config.command === "create-oauth-app") {
    await createOAuthApp(config);
    return 0;
  }
  if (config.command === "print-oauth-url") {
    console.info(authorizationUrl(config));
    return 0;
  }
  if (config.command === "exchange-oauth-code") {
    await exchangeOAuthCode(config);
    return 0;
  }
  if (config.command === "watch") {
    await watchSourceStream(config);
    return 0;
  }

  const repostedCount = await repostOnce(config);
  console.info(`Done. Reposted ${repostedCount} new status(es).`);
  return 0;
}

process.exitCode = await main();
