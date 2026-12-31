# Contributing to Literacy

## Local development

Use Node.js 22.12 or newer and PostgreSQL 16 or newer. Keep development data separate from your personal or team workspace. From a fresh clone, start a local PostgreSQL 17 container and install the dependencies.

```bash
docker run -d --name literacy-pg -e POSTGRES_USER=literacy -e POSTGRES_PASSWORD=literacy \
  -e POSTGRES_DB=literacy -p 127.0.0.1:54329:5432 postgres:17 -c max_connections=600
npm ci
npm run dev
```

Open [localhost:5173](http://localhost:5173). Vite forwards API and live editing requests to port 18370. If that port is in use, set `PORT` in `.env` before starting development. The server finds the development database on port 54329 and applies migrations at startup.

- To reuse the stopped container, run `docker start literacy-pg`.
- To use a different development database, set `DATABASE_URL` in a local `.env`. See [configuration](docs/deploy.md#configuration).
- For more sample pages and databases, set `SAMPLE_CONTENT=full` before the first sign-in. For temporary guest sandboxes, see [the public demo](docs/deploy.md#public-demo).

## How it works

- The React editor uses [BlockNote](https://www.blocknotejs.org) and ProseMirror. Each page is a [Yjs](https://yjs.dev) document synchronized over [Hocuspocus](https://tiptap.dev/hocuspocus) WebSockets.
- PostgreSQL stores page content, databases, users, search indexes and history. The server checks access before serving attachments from disk or [private object storage](docs/backups.md#optional-private-s3-storage).
- In production, one Node process serves the web app, Express API and live editing. With [production settings](docs/deploy.md#configuration) including `DATABASE_URL` in place, run `npm run build && npm start`.

## Checks

Run `npm run typecheck`, `npm run build` and `npm run test:unit`. For browser tests, install Chromium once with `npx playwright install chromium`.

Pushes run quick checks, including Chromium smoke tests. When a pull request is open, its checks cover that branch. Run **Actions → CI** for the full browser suite on demand. [Releases](.github/RELEASING.md) run it again on the selected commit.

**Playwright creates and drops databases.** It uses the local test container above by default. For a separate disposable PostgreSQL server, set `E2E_DATABASE_URL` in your shell to a connection with permission to create and drop databases. Never use a live server.

| Command | Coverage |
|---|---|
| `npm run test:smoke` | Core flows tagged `@smoke` |
| `npm run test:e2e` | Full browser suite |

Tag a test `@browsers` if it depends on how a browser behaves, such as typing, selecting, pasting or layout. Firefox and WebKit run only those. Test what could really break for people, not looks or wording.

Use `npx playwright show-report e2e-runs/3100/report` to review the results.

- Test files run in parallel on half your processor cores, up to eight. Set `E2E_WORKERS` to change that, not `--workers`. Each worker has its own app, demo and databases.
- Eight workers need more than PostgreSQL’s default of 100 connections. The container above allows 600.
- Each worker uses 20 ports, starting at 3100. For several runs at once, set a different `E2E_PORT` for each, at least 160 apart, and use that number in the report path.
- While you work, run only the files you touched, such as `npx playwright test search.spec.ts`.

## Pull requests

1. Reproduce the problem with sample data.
2. Describe the expected behavior and add a regression test for the change.
3. Run the checks above and the smoke suite.
4. Explain what changed, how you tested it and any migration or recovery steps.

Check keyboard access, mobile layout and right-to-left text for UI changes. For access changes, test members and guests across two workspaces.

Use [private reporting](SECURITY.md) for security problems.
