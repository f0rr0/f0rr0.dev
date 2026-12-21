# Tokens setup

The portfolio reads sanitized Codex usage snapshots from Supabase. A scheduled
Supabase cron calls a protected Vercel route every 15 minutes.

## Environment

Use a Supabase database with Vault, `pg_cron`, and `pg_net` support. Configure
these in `.env.local` for local administration and in Vercel for the deployment:

- `DATABASE_URL`: runtime transaction-pooler connection (port `6543`).
- `DATABASE_URL_UNPOOLED`: required direct or session-pooler connection (port
  `5432`) for migrations, account registration, and cron setup.
- `CRON_SECRET`: a random secret of at least 32 characters, shared by the route
  and scheduled requests.
- `VERCEL_PROJECT_PRODUCTION_URL`: production hostname, supplied by Vercel when
  system environment variables are exposed. Set it explicitly when configuring
  cron locally.

## Setup

1. Apply the database migration with `bun run db:migrate`.
2. Create one dedicated `CODEX_HOME` per account, set
   `cli_auth_credentials_store = "file"` in each `config.toml`, and run
   `CODEX_HOME=/private/path codex login --device-auth` for each. Do not reuse an
   actively used Codex home: the remote sync maintains its own refreshed copy.
3. Store each login:

   ```sh
   bun run codex:account account-one /private/path
   bun run codex:account account-two /private/other-path
   ```

4. Deploy using the Build Command in [site setup](site-setup.md), which runs
   migrations, builds the site, and configures Supabase cron. For an existing
   deployment, run `bun run supabase:cron` after registering the first account.
   The job is scheduled only when at least one account is enabled.

## Verify and maintain

The job calls `POST /api/cron/codex-stats` at minutes 7, 22, 37, and 52 each hour,
using `Authorization: Bearer <CRON_SECRET>`. Check the job in Supabase Cron and
`codex_accounts.snapshot_at` after it runs. Changes to the displayed totals or chart queue Home
for the next five-minute refresh. Changes to the detail views queue Tokens
on the same schedule. The Tokens digest includes the visible tool rankings,
their totals and distinct counts, chart history, highlights and limits.
Changes confined to undisplayed rankings or provider metadata keep the
current HTML. A backfill that only changes history leaves Home alone.
A successful poll still records the latest source timestamps. Timestamp-only
changes to daily analytics preserve the public revision. A value correction,
account change, backfill or new UTC day still triggers a publication check.
The cache combines closed history once per account, UTC day and history revision.
The two most recent days are read alongside the current accounts on a cache miss.
Timed regeneration remains available hourly for recovery. Pages already open
update when reloaded.

A 401 response means the route's bearer secret is missing or incorrect. A 503
means sync failed; inspect the server's `codex_stats` error and check the database
connection and registered login. If login credentials expire or are revoked,
repeat the dedicated login and registration with the same account ID. Registration
replaces the Vault secret and clears the old snapshot until the next sync.

To stop including an account, set its `codex_accounts.enabled` value to `false`.
Rerun cron configuration after disabling every account to remove the scheduled
Codex job.

## Backfill

With the production database environment loaded, run:

```sh
bun run codex:backfill 2020-01-01
```

Choose a date before your earliest usage. This requests every enabled account's
activity, models, token components, tools, skills, and delegation history in
batches of at most 365 days, using the stored credentials. It prints each batch's
row counts and earliest returned dates. Empty periods are valid; unavailable
upstream records cannot be reconstructed. Profile history is refreshed too.

Each successful batch is saved. Rerunning replaces matching records without
adding counts twice; missing dates and token fields retain their saved values.
Failures exit nonzero and can be retried with the same command. Historical
allowance records with changed units are archived rather than mixed together.
The regular sync also preserves older history. No additional migration is needed;
the command uses the existing snapshot column. Public caches expire within
15 minutes; the development preview uses a separate fixture and does not verify
production coverage.

## Stored data

Account credentials stay encrypted in Supabase Vault; the table stores only
internal account IDs, timestamps, and allowlisted display fields. Prompts, emails,
ChatGPT account IDs, raw API responses, and auth tokens are never copied into
public snapshots.

The sync refreshes account credentials automatically and combines account usage
for display. Unique skills and percentage metrics use ranges where exact totals
cannot be calculated. Plan limits and allowance shares stay separate per account.

## Detailed usage page

`/tokens` uses the existing credentials, snapshot storage, and sync schedule.
Breakdowns become available after the next successful sync. Register each
underlying ChatGPT account only once; duplicate identities cause sync to fail.

Configure public presentation in `src/content/tokens.ts`:

- `enabled`: controls the route, navigation, sitemap entry, homepage preview,
  and additional analytics requests.
- `homepagePreview`: shows token totals and the calendar on the homepage.
- `title`, `introduction`, and `workLink`: customize the copy and optional work link.
- `sections`: controls activity, models, composition, tools, delegation, and limits.
- `historyDays`: displayed analytics window (30–365 days); the first successful sync
  fetches this window, then subsequent syncs refresh recent dates. Older stored rows are retained.
- `rankingLimit`: number of ranked tools and skills displayed.
- `accountLabels`: optional public labels keyed by registered account ID; defaults
  to numbered accounts. Credentials and upstream account identities stay private.
- `excludedTools`: exact plugin/skill names to exclude from public data,
  including older snapshots. Stored data is not deleted.

Navigation labels and order are configured in `src/content/resume.ts`.

### Data limitations

The detailed breakdowns use internal Codex endpoints. History means available
records within `historyDays`, not complete lifetime coverage. Changing the window
triggers a fresh backfill. Requests fetch up to 100 named tools/skills; upstream may
group additional entries. These sources may lag behind profile totals. Failed
requests retain previous data; empty sections are hidden. Display reset timestamps
in the visitor's timezone and keep provider dates for daily totals.

Token and invocation counts sum across accounts. Cache hit rate is weighted by
input tokens from rows with all components reported; missing components are not
zero. Model counts include reported background turns. Allowance shares are not
token shares. Missing history stays unknown unless daily counts reconcile with
lifetime usage. The longest-turn metric measures a single turn, not a whole chat.
