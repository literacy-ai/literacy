# Deploying Literacy

Literacy is one Node process (web app, API, real-time sync), one PostgreSQL database (16 or newer) and persistent storage for uploaded files.

| Where | Good for | Database | Uploaded files |
|---|---|---|---|
| [Docker Compose](#docker-compose-self-hosting) | Your own server or laptop | PostgreSQL 17 in a container, kept in a Docker volume | `./data` on local disk |
| [Any Docker host](#any-docker-host) | A VM, a NAS, a PaaS that runs containers | Your own PostgreSQL or a managed one | A volume |

**Run one app instance per database.** Live editing runs in one process, including when uploads use private S3 storage. Serve uploads through Literacy. Page attachments follow page permissions. Files without a page are available to workspace members and owners. Keep the bucket and `DATA_DIR` private.

## The image

- **Port:** 18370 (change with `PORT`).
- **Database:** set `DATABASE_URL` (required). See [The database](#the-database).
- **Data:** Mount persistent storage at `/data` for uploads, backup settings and recovery copies. New uploads and encrypted backups can independently use [private S3 storage](backups.md#optional-private-s3-storage). Live editing still requires a single app process.
- **User:** runs as `node` (uid 1000). `/data` must be writable by uid 1000.
- **Health:** Docker checks [`GET /readyz`](#monitoring).
- **Build locally** with `docker build -t literacy .`.

Deploy the complete `dist` directory from a clean build, including `.static.json` and the Brotli and gzip files. The Dockerfile does this automatically. Copying new assets into an old image leaves previous builds on disk and can mix incompatible files. The server reads the file list at startup and streams each requested file from disk.

### Configuration

For a new install, copy [`.env.example`](../.env.example) to `.env` and keep it private. For an existing install, edit the current file. Run `docker compose up -d` to apply changes. For a standalone container, pass the settings as environment variables.

**Personal use needs no sign-in configuration.** Open the local address to create one owner and a workspace. Future visits reopen that account, even after a session expires. You can edit your name and photo in Settings and create more workspaces. Anyone who can reach the server can open your notes. Keep it on a trusted computer and never forward this port through a proxy or tunnel.

For a shared server, [configure HTTPS, sign-in and access](#shared-sign-in) first. Sign-in applies to all workspaces on the server. Incomplete credentials or no usable sign-in method stop startup. Provider discovery runs on first sign-in. Verify a real login before sharing the URL.

| Variable | Purpose |
|---|---|
| `LITERACY_BIND`, `LITERACY_PORT` | Compose publishes the app on `127.0.0.1:18370` by default. Changing the bind address disables local sign-in. |
| `PORT` | Port for direct Node or standalone Docker, default `18370`. The Vite proxy follows this port in development. |
| `PUBLIC_URL` | The exact URL people use, for example `https://notes.example.org`. Needed for OpenID Connect, secure cookies and AI agent (MCP) links. Defaults to localhost on the configured port. |
| `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` | Exact issuer URL and credentials for one confidential OpenID Connect client. Register `<PUBLIC_URL>/auth/oidc/callback`. |
| `OIDC_PROVIDER_NAME` | Optional name on the sign-in button, such as `Company ID`. |
| `ALLOWED_EMAILS` | Comma-separated sign-in addresses. With a list, only those accounts can sign in or receive invitations by default. |
| `DEV_LOGIN` | Leave unset for personal use. Set `false` to disable local access. Set `true` only for manual name or email entry on a trusted local development server. Cannot override a configured provider or the loopback restriction. |
| `ALLOW_OPEN_SIGNUP` | Set `true` to accept any verified provider account when there is no list. Off by default outside localhost. |
| `ALLOW_EXTERNAL_INVITES` | Optional. Set `true` to allow invited or existing members outside the list. Leave unset to restrict the entire server. |
| `AUTO_JOIN_WORKSPACE` | Optional workspace ID for [shared onboarding](#workspaces-and-access). |
| `POSTGRES_PASSWORD` | Compose database password. Set it before first start using letters and digits only. The default is `literacy`. |
| `DATABASE_URL` | Required for production outside Compose, for example `postgres://literacy:<password>@db.example.com:5432/literacy`. For a managed database use `?sslmode=require` or `?sslmode=verify-full` and a trusted server certificate. Compose supplies its own URL. |
| `DATABASE_POOL_MAX` | Database connections per app server. Default 10. |
| `DATABASE_STATEMENT_TIMEOUT_MS` | The longest one query may run, in milliseconds. Default 30000. |
| `DATA_DIR` | Persistent uploads, backup settings, local snapshots and recovery copies. Defaults to `./data` with Node. Compose mounts `./data` at `/data`. |
| `LITERACY_BACKUP_PASSWORD`, `LITERACY_BACKUP_DIR` | Recovery key and optional snapshot directory, default `DATA_DIR/backups`. Read [backups and recovery](backups.md) before setting the key. |
| `LITERACY_UPLOAD_S3_*`, `LITERACY_BACKUP_S3_*` | Configure [private S3 storage](backups.md#optional-private-s3-storage) separately for uploads and backups. |
| `TRASH_RETENTION_DAYS` | Days before permanent deletion, default 30. Set `0` to turn off automatic deletion. |
| `SAMPLE_CONTENT` | `basic` creates a welcome page, an example trip to Japan and a meeting notes template. Set `full` before first sign-in for a sample wiki and databases. Later workspaces start empty. Only the demo adds sample accounts. |
| `TRUST_PROXY` | Number of reverse proxies in front of the app, usually `1`. Lets rate limits see the real client IP. Leave unset when nothing sits in front. |
| `AGENT_RATE_LIMIT` | Requests per IP per minute for MCP, `/api/agent/*` and other API calls with a Bearer token, default 1,200. Set `0` to disable the limit. |
| `PUBLISHING` | Set `false` to turn off [publishing to the web](#publishing-to-the-web) on the whole server. Default `true`, `false` in the demo. |
| `UPLOADS` | Set `false` to turn off file uploads, imports and profile photos. Default `true`, `false` in the demo. |
| `INVITES` | Set `false` to turn off invitations into workspaces (by email or invite link) and onto pages. Pages can then be shared only with people already in the workspace. Default `true`, `false` in the demo. |
| `MAX_WORKSPACES_PER_USER` | Workspaces one person can own. Default 50, 1 in the demo. Set `0` for no limit. |
| `MAX_PAGES_PER_WORKSPACE` | Pages in one workspace, database rows included. Default `0` (no limit), 100 in the demo. |
| `DEMO_MODE` | `true` runs a [public demo](#public-demo). Each visitor gets a private sandbox that is deleted later. Only guest sign-in works. Also changes the defaults of the five settings above. |
| `DEMO_HOURS`, `DEMO_MAX_SANDBOXES`, `DEMO_SANDBOXES_PER_IP_HOUR` | Demo only. How long a sandbox lasts (default 12 hours), how many can exist at once (default 2000) and how many one IP address can start per hour (default 20). |
| `DEMO_MAX_SANDBOX_MB`, `DEMO_MAX_DATABASE_MB` | Demo only. A sandbox larger than this is ended early (default 50). No new sandboxes while the database is larger than this (default 5000). |

### Monitoring

- Poll `GET /readyz` from outside the host every 30 seconds. Alert on repeated failures or timeouts. It returns 200 when ready and 503 during startup, after a failed check or when results are 60 seconds old. It exposes no diagnostic details.
- Every 30 seconds the process checks that PostgreSQL answers in read-write mode and the uploads directory is accessible with free space. With S3 configured, it also checks one existing remote attachment using HEAD. An empty installation skips HEAD. Test an actual upload and download when setting up storage or rotating credentials.
- Forward container logs to your alerting service. Match `[monitor] alert` and resolve the same label on `[monitor] cleared`. These report transitions, so retain logs across restarts. No notifications are sent automatically.
- `database_unavailable` and `uploads_unavailable` affect readiness. Check PostgreSQL, mounts and bucket access. Avoid automatic restarts on dependency failure. A restart can discard edits waiting for a database retry.
- `failed_saves` means live edits are waiting for a retry at check time. Restore database access and wait for the alert to clear before stopping the app. `uploads_disk_low` means less than 1 GiB available. Monitor database storage separately.
- When the built-in backup key is configured, check server logs for `backup_disabled`, `backup_failed`, `backup_status_unavailable`, `backup_disk_low` (reserve plus 1 GiB), `backup_overdue` (interval plus 30 minutes) or `restore_test_overdue` (test interval plus one hour). Without a previous success the timer starts at process startup. Verify the first backup and restore test directly. Warnings leave the workspace available.

### The database

- **Version:** PostgreSQL 16 or newer. Docker Compose, development and the tests use 17.
- **An empty database** for Literacy. Simplest: the app's user owns it.
- **Tables are created and updated by the app** when it starts. The changes are numbered SQL files in `server/migrations/`, run in a transaction and recorded in a `schema_migrations` table. A lock in the database keeps two servers that start at once from running them twice. There is nothing to run by hand, also after an update.
- **Extensions:** the first migration creates `pg_trgm` and `unaccent` (for search). On PostgreSQL 13 and newer the database owner may create both. Check your database provider allows both extensions.
- **Connections:** each app server opens up to `DATABASE_POOL_MAX` (10).

## Workspaces and access

- A new account normally starts in a personal workspace. Open the workspace menu to create another one. Once you join a second workspace the same menu lets you switch. Each browser tab can show a different workspace.
- Each workspace has its own owners, members and guests. A person can hold different roles in different workspaces. Guests see only pages shared with them.
- Owners invite people by address in **Settings → People**. Choose **Copy server URL** and send it yourself. Literacy does not send email. Recipients sign in with the invited address and choose **Accept** or **Decline** in **Inbox**. The invitation grants no access until accepted. Pending workspace invitations appear in every workspace. Page notifications stay in their own workspace.
- Select **Workspace owner** and confirm the addresses to invite co-owners. They can remove other owners and delete the workspace. Pending owner invitations are canceled if the sender loses ownership.
- A workspace invitation leaves normal personal workspace setup intact. Outside collaborators who cannot create a workspace can respond on the sign-in landing screen. A separate **invite link** lets eligible users join as members after confirming. To share just one page, use **Share** and **Copy page link**. Page shares do not require acceptance.
- Pages, search, uploads, live edits, API tokens and [agent connections](agents.md) stay within a workspace. Pages cannot move between workspaces. Removing a person revokes their access, tokens and connections there. Their account, shared contributions and other workspaces remain.
- To start a shared team, set `AUTO_JOIN_WORKSPACE=default` before first sign-in. The first member owns it. You can also specify an existing workspace ID. New accounts eligible to create workspaces join as members unless they already have a role or a pending invitation there. Existing accounts are never enrolled again automatically. Remove the setting before deleting that workspace.
- In the [public demo](#public-demo), each visitor owns one sandbox workspace and cannot create another or invite anyone.

### Shared sign-in

Choose **one** provider per server. Personal installations need neither a provider nor an extra container.

Desktop users sign in through the system browser. The app uses the same provider, callback URL and access rules as the web app. The browser returns a single-use code to a temporary listener on `127.0.0.1`. The desktop app has one minute to redeem it with its private verifier. Browser and desktop sessions stay separate.

Route `/auth/desktop/start`, `/auth/oidc/callback` and `/auth/desktop/exchange` to the same server process. Pending codes live in memory. A restart during sign-in requires another attempt.

Every provider uses the same redirect URI, `<PUBLIC_URL>/auth/oidc/callback`. Register the exact URL, including the port if you use one.

For a private server with [Google sign-in](https://developers.google.com/identity/openid-connect/openid-connect), create a web application client. For the example below, register `https://notes.example.org/auth/oidc/callback`. Replace the host, approved addresses and credentials with your own. Keep these settings in your private environment.

```dotenv
PUBLIC_URL=https://notes.example.org
DEV_LOGIN=false
ALLOWED_EMAILS=sam@example.org,lee@example.org
OIDC_ISSUER=https://accounts.google.com
OIDC_CLIENT_ID=replace-with-your-client-id
OIDC_CLIENT_SECRET=replace-with-your-client-secret
```

- Literacy shows the Google name and icon automatically for this issuer.
- For [Keycloak](https://www.keycloak.org/securing-apps/oidc-layers), enable client authentication and Standard Flow. Use your realm URL (such as `https://id.example.org/realms/notes`) and its client credentials. An internal provider can run entirely on a private network.
- Use the exact issuer from the provider's discovery document. Leave off `/.well-known/openid-configuration`. Both the server and browsers must reach the provider and trust its TLS certificate. Plain HTTP is allowed only for local testing with both sites on loopback.
- The provider must support discovery, the authorization code flow with S256 PKCE, and signed ID tokens with a stable `sub`, `email` and boolean `email_verified=true`. Literacy requests `openid profile email`. Use RS256 and client authentication by secret in the request body or HTTP Basic.
- For an offline realm, have the administrator verify addresses through the organization's own process. Prevent users from claiming another person's verified address. Literacy uses it for invitations and the access list.
- The issuer and subject (`sub`) identify each person. Literacy never links accounts by email. If an address already belongs to a local account or a different identity, sign-in is refused. Keep the same issuer URL when restoring a server. Signing out ends the Literacy session only.

### Private registration

1. Use a dedicated installation. Set an HTTPS `PUBLIC_URL`, the [provider credentials](#shared-sign-in), `DEV_LOGIN=false` and `ALLOWED_EMAILS` to a list such as `sam@example.org,lee@example.org`. Leave open signup, external invitations and automatic enrollment unset. Give each person the server URL for web or desktop.
2. Confirm that both users see separate workspaces and an unlisted account cannot sign in. Allowlisted users can invite each other into additional workspaces. To block an account across the server, remove its address and recreate the app with the updated list. This blocks existing sessions and agent credentials while the restriction is in effect. Remove unwanted memberships and grants as well before allowing the account back.
3. [Configure and test recovery](backups.md) before storing important data. The server operator controls the database and backups, including private pages.

For a server that accepts outside collaborators, `ALLOW_EXTERNAL_INVITES=true` allows existing members and recipients of page or workspace email invitations to sign in even when unlisted. Only listed addresses can create workspaces when a list is set. For open registration, omit the list and explicitly set `ALLOW_OPEN_SIGNUP=true`. Avoid automatic enrollment with open registration because everyone who signs up can then read team pages.

### Publishing to the web

Publishing lets members share a page and its sub-pages with anyone, read only and without signing in, at the page's usual address (`<PUBLIC_URL>/p/<id>`). It needs no setup and is on unless `PUBLISHING=false`, as in the demo. A published page is a deliberate exception to `ALLOWED_EMAILS`.

- People who can open the page in the app see the app as always. Everyone else (signed out, or signed in without access) sees a static copy with no scripts: no editing, comments, API or uploads beyond the files the page shows.
- Only members with full access to a page can publish it. Sub-pages with their own sharing, trashed pages and templates stay private. Comments, history, people's details, person properties and links to unpublished pages are left out.
- Workspace owners can turn publishing off in workspace settings, which unpublishes every page in the workspace.
- Public pages ask search engines not to list them. Each visitor IP (IPv6 by /64) can load 120 pages and 600 files a minute (`PUBLISH_PAGES_PER_MINUTE`, `PUBLISH_FILES_PER_MINUTE`). Behind a reverse proxy, set `TRUST_PROXY` so the limit sees visitors' addresses, not the proxy's.
- The server keeps rendered pages for 30 seconds (`PUBLISH_CACHE_MS`), so edits can take that long to show. Browsers and CDNs are told to check again on every visit, so unpublishing, trashing and sharing changes take effect at once.

## Docker Compose (self-hosting)

For a prebuilt installation, use `compose.yaml` from a [GitHub server release](https://github.com/literacy-ai/literacy/releases) tagged `vMAJOR.MINOR.PATCH`. Save it in a new directory with a writable `data` folder and configure `.env` as below. Skip the Git checkout.

The file follows the current server release on each pull. To stay on a specific version, replace `ghcr.io/literacy-ai/literacy:latest` with the pinned image from the release notes. Existing installations should keep their current Compose project and settings.

Compose runs Literacy and PostgreSQL 17. Only the app publishes a port, on `127.0.0.1` by default. Automatic access requires that binding, a local `PUBLIC_URL`, no provider and the default personal settings.

Before forwarding the port or changing `LITERACY_BIND`, configure [shared sign-in](#shared-sign-in), set the HTTPS `PUBLIC_URL` and restrict `ALLOWED_EMAILS`. Check `/auth/config` for the selected provider in `oidc`, `"autoLogin":false` and `"devLogin":false` before sharing the URL.

1. Get the code and settings:

   ```bash
   git clone https://github.com/literacy-ai/literacy.git && cd literacy
   cp .env.example .env    # For a shared server, configure sign-in before starting.
   mkdir -p data
   ```

   Set `POSTGRES_PASSWORD` before the first start. Use letters and digits only (it goes into a URL), for example the output of `openssl rand -hex 24`. Without it the password is `literacy`. The database is not published on the host, but change it anyway.

2. Start it:

   ```bash
   docker compose up -d
   ```

   The app waits until the database is ready, then creates its tables.

3. Open http://localhost:18370 for personal use or the configured HTTPS `PUBLIC_URL` for shared sign-in.

Notes:

- **Persistent data** includes the PostgreSQL volume `db-data` (usually `literacy_db-data`) and `./data` with uploads, recovery selection, settings and local backups.
- **Linux permissions:** the app runs as uid 1000. If `./data` was created by root (or Docker), run `sudo chown -R 1000:1000 data`. Otherwise the container exits with `EACCES: permission denied, mkdir '/data/uploads'`.
- **Host port** defaults to 18370. Set `LITERACY_PORT` in `.env` to change it. `PUBLIC_URL` follows the host port unless you set it explicitly. Update any proxy target and provider redirect URI to match your setup.
- **Compose sets `DATA_DIR`, `PORT` and `DATABASE_URL`** inside the container and ignores these three values in `.env`.
- **Database shell:** `docker compose exec db psql -U literacy`.
- **Changing the database password later:** the database keeps the password it was created with. Run `docker compose exec db psql -U literacy -c "ALTER USER literacy PASSWORD '<new>'"`, set the same value as `POSTGRES_PASSWORD` in `.env`, then `docker compose up -d`.
- **A newer PostgreSQL major version** (18 and up) cannot open the 17 volume. Back up (below), change the `db` image, start on a new, empty volume and restore.

### Upgrades and rollback

Deploy the whole web build together, including compressed files. Keep `/version.json` uncached and let browsers revalidate the HTML. The build ID comes from the web files, so changing just the API does not prompt a reload. All replicas should serve the same web build. During a rollout, keep the previous build’s hashed assets available for people who still have pages open.

Web and desktop users can check **Settings → About** or wait for a green update button. Updates never automatically reload an open workspace. The [desktop installer and native updates](../desktop/README.md#updates) have a separate release process.

The browser’s `/download` page links directly to GitHub Releases. Servers supply the connected web interface and API. Official desktop apps update independently from GitHub.

1. Pause edits, record the current image digest or commit, and take a [backup](#backups). Test recovery and keep a copy off the host. Save the deployment settings and recovery key separately.
2. Keep the same Compose project name, PostgreSQL major version, database volume, `./data` directory and credentials. Never run `docker compose down -v` on the installation. For a source build, update the checkout and run `docker compose up -d --build`. For a release, update any pin, run `docker compose pull literacy`, then `docker compose up -d --no-deps --wait literacy`.
3. Check `docker compose logs literacy`, sign in and open a private page and attachment. Startup applies pending migrations once and refuses unknown versions.
4. For rollback after a migration, stop the app and recover the pre-upgrade backup in a separate directory and Compose project with the previous compatible image. Verify it before switching traffic. Keep the upgraded data intact. Changes since the backup will need to be reconciled separately.

To rebuild the search text of every page, run `docker compose exec literacy npm run search:reindex`. It works one page at a time without editing documents or history. Edits and imports keep search text, including attachment names, up to date on their own.

### Recovering work

- A connected editor keeps changes pending until the server confirms a database save. If saving stalls, keep the tab open. A reload can recover its temporary draft when the same account still has write access. Closing the tab, clearing browser storage or losing the device before the save can lose pending work.
- In a database, use **View settings → Restore properties** to recover a deleted or converted column for 30 days. New values remain intact. If a row has moved, return it first. Permanent deletion of a row or database also removes its archived values.
- A removed member loses access immediately. Returning as a member or owner with the same account restores eligible private roots they alone managed. Guest access, an email match or an unrelated share cannot restore ownership.

### Upload retention

- Literacy checks registered uploads hourly, even when automatic Trash deletion is off. It never searches the disk or bucket for unknown objects to delete.
- A new upload without a destination page is eligible after one hour if no saved reference has been seen. Page uploads, imports and files seen in use get at least 24 hours from the first scan that finds no reference. A saved reference seen again resets the timer.
- Pages in Trash, saved versions, comments, database content and workspace icons count. Restore from a backup starts a fresh grace period. Keep files you need in saved content. An unsynced device or an external copy of a link cannot protect a file.
- Cleanup skips incomplete scans and retries storage failures. Existing backup snapshots follow their own retention policy.
- Uploads and imports check local free space against `LITERACY_BACKUP_RESERVE_GIB` (5 GiB by default), even without scheduled backups. HTTP 507 means you need to free space. This check cannot reserve space against other processes or detect remote bucket quotas.

### Backups

Set `LITERACY_BACKUP_PASSWORD` to start hourly encrypted snapshots of the entire server and weekly recovery tests. See [operator settings](backups.md#operator-settings) for scheduling and retention, and [backups and recovery](backups.md) for setup, space planning and restores. The manual commands below only cover the original database and local uploads. **After selecting a recovery copy or using an upload bucket**, use the backup CLI. A copy of the original paths alone will be incomplete.

#### Manual backup of the original instance

Pause edits and stop the app with `docker compose stop literacy` so the dump and files stay consistent. Keep the database running. Start the app again with `docker compose start literacy` after copying both.

```bash
docker compose exec -T db pg_dump -U literacy -Fc literacy > literacy-$(date +%F).dump
tar -czf uploads-$(date +%F).tar.gz data/uploads
```

Copy both files off the machine, for example on a daily schedule.

To restore (this replaces everything in the database):

```bash
docker compose stop literacy
docker compose exec -T db sh -c 'dropdb -U literacy literacy && createdb -U literacy literacy'
docker compose exec -T db pg_restore -U literacy -d literacy --no-owner < literacy-2026-12-15.dump
tar -xzf uploads-2026-12-15.tar.gz    # back into data/uploads
docker compose start literacy
```

On Linux, run `sudo chown -R 1000:1000 data` after unpacking if the files are not owned by uid 1000.

## Public demo

With `DEMO_MODE=true`, anyone can try Literacy without an account.

- Opening the site signs the visitor in as a temporary guest. Guest sign-in is the only sign-in method. OpenID Connect and name-only sign-in are off.
- Each guest gets a private sandbox: their own workspace with the sample pages and three sample teammates.
- The sandbox is deleted, with the guest and the teammates, `DEMO_HOURS` (12) after it started, or soon after the guest signs out. Their agent tokens and connections end with it.
- At most `DEMO_MAX_SANDBOXES` (2000) exist at once, and none are added while the database is larger than `DEMO_MAX_DATABASE_MB` (5000). Further visitors are asked to try again in a few minutes.
- One IP address (for IPv6, one /64 network) can start `DEMO_SANDBOXES_PER_IP_HOUR` (20) per hour. Behind a reverse proxy, set `TRUST_PROXY` to the number of proxies so this limit sees visitors' addresses.
- A sandbox whose pages and page history grow past `DEMO_MAX_SANDBOX_MB` (50) is ended early, within about ten minutes.
- Publishing, uploads, imports, profile photos and invitations are off, each guest can own one workspace and a workspace holds up to 100 pages (27 are the samples). Set the [server settings](#configuration) to change any of these.
- Guests can export their sandbox, leave or delete it and delete their account.
- The demo refuses to start with `ALLOWED_EMAILS`, `AUTO_JOIN_WORKSPACE` or `LITERACY_BACKUP_PASSWORD` set, or on a database that has regular accounts.

Run the demo on its own database, separate from real workspaces. On a host shared with a regular server, also limit the demo's CPU, memory and disk (for example a database volume of a fixed size), so heavy demo use can't slow down or fill up the regular one. From outside any existing checkout, use a fresh clone and a unique Compose project so the demo gets its own database volume and data folder. Use a free local port, such as 18371, to keep it separate from the regular app.

```bash
git clone https://github.com/literacy-ai/literacy.git literacy-demo &&
  cd literacy-demo && mkdir data &&
  printf 'DEMO_MODE=true\nLITERACY_PORT=18371\n' > .env &&
  demo_project="literacy-demo-$(date +%s)" &&
  docker compose -p "$demo_project" up -d --build
```

Open [localhost:18371](http://localhost:18371) in a private window to keep the demo session separate. Stop the demo from the same shell with `docker compose -p "$demo_project" stop`.

For direct Node deployments, set `DATABASE_URL` explicitly to a database used only by the demo.

## Any Docker host

Use your own or a managed [PostgreSQL database](#the-database). The standalone image has no automatic local access. Export `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` and `ALLOWED_EMAILS` as described in [Shared sign-in](#shared-sign-in) before running this example behind a local HTTPS proxy.

```bash
docker volume create literacy-uploads
docker run -d --name literacy --restart unless-stopped \
  -p 127.0.0.1:18370:18370 \
  -v literacy-uploads:/data \
  -e DATABASE_URL='postgres://literacy:<password>@db.example.com:5432/literacy?sslmode=require' \
  -e PUBLIC_URL=https://notes.example.org \
  -e OIDC_ISSUER -e OIDC_CLIENT_ID -e OIDC_CLIENT_SECRET -e ALLOWED_EMAILS \
  -e TRUST_PROXY=1 \
  literacy:latest
```

- For HTTPS, put a reverse proxy in front (Caddy, nginx, Traefik, or the platform's own). It must pass WebSocket upgrades on `/collab` and `/events`. A minimal Caddyfile is `notes.example.org { reverse_proxy localhost:18370 }`.
- Each app process accepts two imports at a time. A third receives HTTP 429 and can retry after 30 seconds. Check the proxy's request size limit and timeout against the [import limits](notion-import.md#import-limits). For outgoing archives, see [portable export limits](backups.md#portable-export-limits).
- Run a single app instance and persist the entire `/data` volume.
- Use the [backup CLI](backups.md#command-line-and-disaster-recovery) for a selected recovery copy or S3 uploads. For the original database with local uploads, pause writes before copying both.
  - A managed database backs itself up. Use its point-in-time restore when needed.
  - Any database: run `pg_dump` with a client at least as new as the server. With Docker, no local install is needed:

    ```bash
    docker run --rm postgres:17 pg_dump "$DATABASE_URL" -Fc > literacy-$(date +%F).dump
    ```

    To restore into a new, empty database: `docker run --rm -i postgres:17 pg_restore --no-owner -d "<URL of the empty database>" < literacy-<date>.dump`.
  - Uploads: `docker cp literacy:/data/uploads ./uploads-$(date +%F)`.

## Check capacity

Run `npm run test:load` on a test host with Docker Compose. It creates an isolated app and temporary PostgreSQL cluster, with no host ports or production data. It times reads, searches, loading a database and concurrent editor synchronization. Test backup recovery separately with `npm run test:recovery`. It fails on incorrect results and reports sample counts, median, 95th percentile and maximum times in milliseconds. The default run uses 1,000 pages, 1,000 rows, 10 readers, 5 editors and 10 rounds per reader.

```sh
PAGES=10000 ROWS=5000 READERS=20 EDITORS=5 ROUNDS=25 npm run test:load
docker compose -p literacy-bench -f tests/load/compose.yml down -v
```

Compare runs on the same hardware. Each run measures one database load and one editing round. Repeat before drawing conclusions about capacity.

## Before updating a team installation

1. Build the image and run the smoke and recovery tests.
2. Run the full browser suite and investigate any failures.
3. Test the exact image in isolation. Check sign-in, guest access, revoked access,
   file downloads and a collaborative edit after a restart. Use synthetic accounts
   and separate storage. Keep demo mode off.
4. Check the external readiness monitor and backup alerts. Restore an off-host
   backup into an empty installation and record elapsed time and the newest edit
   recovered. Compare with your downtime and data loss limits.
5. Follow [Upgrades and rollback](#upgrades-and-rollback). Pin the tested image
   digest and retain the previous digest until you have verified the update.
