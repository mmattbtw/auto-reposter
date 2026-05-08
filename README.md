# auto-reposter

Small CLI app that reposts posts from `@matt.evil.gay@bsky.brid.gy` to
`@matt@mmatt.net`.

By default it boosts the original bridged status from the destination account, which keeps
attribution and avoids creating duplicate text posts. If the destination instance cannot resolve a
source status, you can opt into publishing a link post with `--fallback-post-link`.

## Setup

Bun is required.

```sh
bun install
```

Create an OAuth application and access token for `@matt@mmatt.net` on
`https://fediverse.mmatt.net`. The token needs:

- `read:search`, to resolve source statuses on the destination instance
- `write:statuses`, to boost statuses or publish fallback link posts

You can create the OAuth client from the CLI:

```sh
bun run start -- create-oauth-app
```

Add the printed `OAUTH_CLIENT_ID`, `OAUTH_CLIENT_SECRET`, `OAUTH_REDIRECT_URI`, and
`OAUTH_SCOPES` values to `.env`, then open the printed authorization URL in your browser while
signed in to `@matt@mmatt.net`.

After approval, exchange the returned authorization code for a destination token:

```sh
bun run start -- exchange-oauth-code --oauth-code CODE_FROM_BROWSER
```

Add the printed `DEST_TOKEN` to `.env`. GoToSocial also lets you create a managed application from
Settings -> Applications; use the same scopes and the out-of-band redirect URI
`urn:ietf:wg:oauth:2.0:oob`, or include your instance's settings callback URL if you prefer getting
the token through the GoToSocial settings panel.

To configure the app:

```sh
cp .env.example .env
$EDITOR .env
```

The app loads `.env` automatically.

## Run once

```sh
bun run start
```

## Dry run

```sh
bun run start -- --dry-run
```

## Start From Now

Before the first real run, mark the currently visible source posts as already handled. That avoids
boosting a batch of older posts.

```sh
bun run start -- --mark-seen
```

## Watch continuously

Subscribe to Bluesky Jetstream for the configured source handle and repost matching source account
posts as they arrive. The watcher does not connect to `mastodon.social`; it listens for the original
Bluesky post, converts its `at://` URI through Bridgy Fed, and asks the destination instance to
resolve that ActivityPub URL. If the destination cannot resolve a newly seen post yet, the watcher
stores it in the state file and retries automatically with backoff.

```sh
bun run watch
```

Equivalent explicit command:

```sh
bun run start -- watch
```

Watch-mode source settings:

```sh
SOURCE_BSKY_HANDLE=matt.evil.gay
JETSTREAM_INSTANCE=wss://jetstream2.us-east.bsky.network/subscribe
BRIDGY_BSKY_INSTANCE=https://bsky.brid.gy
```

## Include replies

Replies are skipped by default. To repost source-account replies too:

```sh
bun run start -- --include-replies
```

The app also skips posts whose visible text starts with `@` by default, because bridged replies can
look like normal statuses in the API. To include those too:

```sh
bun run start -- --include-mention-starts
```

## Fallback link posts

If `fediverse.mmatt.net` cannot resolve a status URL for boosting, this command publishes the text
and source URL instead:

```sh
bun run start -- --fallback-post-link
```

## State

The app records reposted source status IDs and queued retry posts in `.auto-reposter-state.json`.
Keep that file if you want reruns to avoid reposting old statuses and continue retrying posts that
were seen before Bridgy Fed had finished bridging them.
