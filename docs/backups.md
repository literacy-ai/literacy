# Encrypted backups and recovery

**A backup covers the entire server.** It includes all workspaces, accounts, private pages, permissions, history and registered attachments. Restoring one rolls back every workspace together. Use a [portable export](#portable-export-limits) to move a single workspace between servers.

**A new installation starts hourly backups as soon as you configure the recovery key.** Without a key, Literacy creates no backups. An existing saved setting to disable automatic backups stays in effect. A lost computer or failed disk can take both local copies. Use a separate drive, a private backup bucket or regular encrypted downloads to a different device.

## Set up a personal computer

Use a dedicated Compose project and data directory, separate from development, tests and demo data. These instructions assume the repository's current Compose setup with PostgreSQL 17. Use a new directory for a new instance. For an existing one, retain its database volume, project name, data directory and database credentials.

1. In the project root, set `LITERACY_BIND=127.0.0.1` in your private `.env`. Leave `PUBLIC_URL` unset to use the local address (default `http://localhost:18370`). Automatic sign-in lets anyone who can reach the app open your account. Keep this port local. Leave demo mode off.
2. Generate a long random password in a password manager or with `openssl rand -hex 32`. Save it in the manager and set `LITERACY_BACKUP_PASSWORD` to that value in `.env`. Use a separate secret from PostgreSQL. Keep the file private and outside source control. Losing the key makes recovery impossible. Editing the variable will not rotate a repository's key.
3. Build and start the local app with `docker compose up -d --build`. The image includes Restic, tar and the PostgreSQL 17 client. After an environment change, recreate the app container. A simple restart does not reload .env.
4. Use the [command line](#command-line-and-disaster-recovery) to run `test` and then `status` once the first snapshot finishes. Check the page and file counts. Store an encrypted copy off the machine, separately from the key.

The default destination is `./data/backups` on the host (`/data/backups` in Compose). For an external disk, mount a dedicated empty directory into the app container, e.g. `/Volumes/Backup/Literacy:/backup`, and set `LITERACY_BACKUP_DIR=/backup`. A path inside a container must be mounted to persist. Never share this repository with other projects or put it inside uploads. For a direct Node install, point `LITERACY_BACKUP_DIR` at the local directory, set `DATABASE_URL` explicitly and install Restic 0.18.1, tar and PostgreSQL client tools compatible with your server. The database role must be able to connect to the maintenance database `postgres`, create databases, and restore Literacy's extensions. Use one app and a dedicated cluster.

## Operator settings

Manage backups on the host through the CLI and environment. No Literacy account or agent token grants access. Leave `LITERACY_BACKUP_PASSWORD` unset on a demo server.

Set only the values you want to override. Recreate the app after changing its environment. Unset or blank variables use the saved policy in `DATA_DIR/backup-control/status.json`, falling back to the defaults below on a new installation. Overrides never replace that saved policy. Invalid values stop scheduled work and log an error.

| Variable | Values | Default |
| --- | --- | --- |
| `LITERACY_BACKUP_ENABLED` | `true` or `false` (manual only) | true |
| `LITERACY_BACKUP_INTERVAL_HOURS` | 1, 6, 12 or 24 | 1 |
| `LITERACY_BACKUP_TEST_DAYS` | 1, 7 or 30 | 7 |
| `LITERACY_BACKUP_RESERVE_GIB` | 1 to 1024 | 5 |
| `LITERACY_BACKUP_KEEP_HOURLY` | 1 to 365 | 24 |
| `LITERACY_BACKUP_KEEP_DAILY` | 1 to 365 | 30 |
| `LITERACY_BACKUP_KEEP_WEEKLY` | 1 to 365 | 12 |
| `LITERACY_BACKUP_KEEP_MONTHLY` | 1 to 365 | 12 |

Check `status` for effective settings, last backup and test times (Unix milliseconds), disk space, errors and pending recovery. Run `list` to query the repository directly. Watch server logs for `[backup]` failures and `[monitor]` alerts.

## Optional private S3 storage

The two sets of variables in [.env.example](../.env.example) are independent. For each, set `BUCKET`, `ACCESS_KEY_ID` and `SECRET_ACCESS_KEY` with the corresponding prefix. Set `REGION` for your bucket (default `us-east-1`). For non-AWS providers set `ENDPOINT` to the HTTPS origin alone, such as `https://storage.example.org`. Add `SESSION_TOKEN` for temporary credentials and replace them before expiry. The server must trust the provider's certificate.

- **`LITERACY_BACKUP_S3_`** sends encrypted Restic snapshots directly to the bucket under `literacy-v1/`. Use this to keep backups off the app disk while leaving live uploads local. It takes precedence over `LITERACY_BACKUP_DIR`. There is no second automatic copy. Use an empty, dedicated bucket and a credential limited to listing the bucket and reading, writing and deleting repository objects. Avoid lifecycle rules that expire repository files. Monitor cost, old object versions and space at the provider.
- **`LITERACY_UPLOAD_S3_`** puts new attachments under `uploads/` in a different private bucket. Use a path-style provider, allow read, write and delete for this prefix only, and enable bucket encryption. The web app serves files after checking access. Files linked to pages follow page permissions. Files not linked to a page are available to workspace members and owners. The backup key only encrypts snapshots. Keep the upload credentials and original bucket available for as long as the database references them.

Changing a destination does not move existing files. Retain the old storage. A fresh installation that finds existing snapshots pauses so you can check the destination. Use the CLI command `refresh` only to adopt the intended repository, or follow the recovery procedure below. Test a new backup and a restore before retiring an old repository.

The app still needs persistent `DATA_DIR` for the active recovery selection, settings, local uploads and restore copies. Backups read every registered file, including remote files, into private temporary storage. Allow for transfer time and charges. An activated restore stores those files locally, so it can run without the original upload bucket. New uploads follow the current server settings.

## What runs

- The scheduler checks for overdue work every minute, catches up after downtime and retries failed jobs after 15 minutes. Errors appear in server logs. There are no email alerts.
- Each backup uses a PostgreSQL transaction snapshot for both the custom-format dump and the registered file list. If a required upload disappears, the job fails. The snapshot covers committed data only. Allow edits to finish syncing before a manual backup.
- Restic stores encrypted, deduplicated snapshots. The default schedule is hourly. A weekly check reads all repository data, restores the latest snapshot to a randomly named scratch database and temporary folder, checks schema versions and row counts, decodes all Yjs documents and verifies SHA-256 hashes of attachments. Test runs discard the temporary database and files. They do not launch a second web server.
- After a scheduled restore test passes, the default policy keeps the newest snapshot and the last one in each of 24 hourly, 30 daily, 12 weekly and 12 monthly periods. Allow space for a week of additional hourly snapshots between weekly tests. Failed tests and manual-only mode skip cleanup.
- By default, the server reserves **5 GiB of free disk space**. It estimates temporary files and local writes, adding them together on a shared device. A job that would dip into the reserve stops, keeps existing backups and reports the error. Free space or move the repository before retrying. Never delete individual repository files. The reported free space is the lower of the readings for temporary storage and the local repository.
- The check cannot predict concurrent writes, database storage on another server, pruning overhead or storage shared behind container mounts. For a hard limit, put backups on a separate volume with a quota. Monitor PostgreSQL and temporary storage independently.
- Allow room for a plaintext temporary dump, uploads, a scratch database and, for downloads, a second encrypted repository and tar. Protect the server and temporary disk. Normal cleanup runs on errors too. A hard kill can leave a temporary directory or database behind. Check the active selection and prior recovery copies before manual cleanup.
- The repository does not include the server environment, password, database roles, container images or backup schedule. Keep a private record of your deployment settings, version and secrets. The selection and schedule live in `DATA_DIR/backup-control`. Do not replace this folder when copying snapshots.

## Restore without overwriting the working copy

1. Pause edits across all workspaces and let them sync. If possible, take a fresh backup. Test the snapshot you plan to restore before preparing it.
2. Literacy validates a separate PostgreSQL database and a matching folder under `DATA_DIR/recoveries`. Until restart, writes still go to the old copy. To cancel before restart, select the original active slot with the CLI. The prepared copy stays on disk.
3. Close all clients and run `docker compose restart literacy`. Verify sign-in, private pages, attachments and history. Recovery clears sessions, API and OAuth tokens, pending OAuth requests and invite links. Reconnect agents and reissue links as needed.
4. Review sign-in restrictions, membership, permissions and pending email invitations before sharing the server. The restored account and workspace records reflect the snapshot date.

For rollback, record the previous slot shown by `status` or printed by the CLI. The initial slot is `original`. Later slots start with `literacy_restore_`. Stop the app before using [the CLI to switch copies](#command-line-and-disaster-recovery). Switching preserves both copies without merging later edits. The previous database retains its original sessions, tokens and invitations. Review access before opening it to users. Snapshot retention does not remove recovery databases or folders.

## Command line and disaster recovery

The CLI runs independently of the web app. For a direct Node installation, use `npm run backup --` followed by the subcommand. In Compose, run these from the project root. Use a full snapshot ID from **list**.

```sh
docker compose run --rm literacy node --import tsx server/backups/cli.ts status
docker compose run --rm literacy node --import tsx server/backups/cli.ts backup
docker compose run --rm literacy node --import tsx server/backups/cli.ts list
docker compose run --rm literacy node --import tsx server/backups/cli.ts test
```

To recover on a clean machine, use a compatible checkout and a fresh Compose project with the saved recovery key and an empty `data` directory. Start only the database with `docker compose up -d db`. For S3, use the original backup bucket settings. For local recovery, unset the backup bucket variables and copy the encrypted repository to `./data/backups`. For a downloaded `.tar`, extract your trusted archive into an empty directory and use its **backup** directory as `./data/backups`. Verify that `./data/backups/config` exists. Do not merge two repositories. A standalone download has its own snapshot ID, so list it again. Restore only trusted repositories.

```sh
docker compose stop literacy
docker compose run --rm literacy node --import tsx server/backups/cli.ts list
# Replace SNAPSHOT_ID with the full ID printed above.
docker compose run --rm literacy node --import tsx server/backups/cli.ts test SNAPSHOT_ID
docker compose run --rm literacy node --import tsx server/backups/cli.ts restore SNAPSHOT_ID --confirm
docker compose up -d literacy
```

On a new installation, check the automatic schedule and disk reserve again. To roll back to an existing previous pair on the same machine, replace `original` with the previous slot if needed.

```sh
docker compose stop literacy
docker compose run --rm literacy node --import tsx server/backups/cli.ts select original --confirm
docker compose up -d literacy
```

For a standalone encrypted download from the CLI use `download SNAPSHOT_ID /data/recovery.tar`. Use a new filename. Copy it to separate storage. Only give the password to trusted recovery tools.

## Portable export limits

Use a [`.literacy` workspace file](workspace-files.md) to copy the pages you can access. Keep it private. It is unencrypted and can include private pages, comments, available history, Trash and attachments. Accounts and sharing grants stay on the source server.

- Each server process prepares one export at a time. Leave temporary space for the contents and the finished file.
- A workspace file can hold up to 20,000 pages including database rows, 20,000 uploads, 60,000 ZIP entries, 256 MiB of JSON and 512 MiB of attachments.
- The manifest can be up to 16 MiB. Each document or history entry can be up to 8 MiB. The overall upload limit is 1 GiB. A reverse proxy may have a smaller limit.

## Verify the implementation

Run `npm run test:backups` for local tests with simulated storage. The command below uses real Restic and two disposable PostgreSQL 17 clusters. The upload bucket is simulated. It uses a separate Compose project, no published ports, a private network and synthetic data. It checks CLI status, encryption, missing attachments, restoring an encrypted download on a fresh cluster, clearing credentials, startup selection and rollback. The timed check starts with a local copy of the archive and verifies the restored editor text, memberships, private page permissions and attachments across two workspaces. It excludes transfer time. Repeat the drill with your own off-site copy before relying on a recovery time.

```sh
npm run test:recovery
docker compose -p literacy-recovery-fixture -f tests/backups/compose.yml down -v
```
