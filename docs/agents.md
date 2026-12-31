# Connect AI agents to Literacy

Open **Settings → AI agents** in the workspace you want to use. Literacy shows instructions for ChatGPT, Claude, OpenCode and other clients, with your server's URLs and commands ready to copy.

## Server requirements

- Set `PUBLIC_URL` to the address clients use. Literacy builds its MCP, OAuth and OpenAPI URLs from it.
- Hosted connectors need a publicly reachable HTTPS address. Configure sign-in and restrict access before exposing a server. See [hosting behind a proxy](#hosting-behind-a-proxy).
- Local clients can use `http://localhost:18370/mcp`. In development, use the API port even when the editor runs on Vite.

| Interface | Endpoint | Access |
|---|---|---|
| MCP | `<PUBLIC_URL>/mcp` | Stateless Streamable HTTP. POST only, JSON responses. Use OAuth discovery or a personal access token. |
| REST | `<PUBLIC_URL>/api` | Send `Authorization: Bearer <token>` with a personal or OAuth access token. |
| OpenAPI | `<PUBLIC_URL>/api/openapi.json` | The public schema describes a subset of the authenticated REST API for GPT Actions and other clients. |

## Tools

- For full access to the tools below, connect without a client-side tool filter. If a client only offers reads, check its enabled tools and start a fresh conversation after changing them.
- Manage account security and workspaces in the app. Backups require host access.

- Tools act with the user's permissions in each approved workspace. Viewers can read, commenters can also comment, and editors can change content and rows. Moving, trashing or locking a page requires Full access.
- Trashed pages are read-only. A locked page rejects changes to content, title, icon, cover and properties. With Full access, use `update_page` with `locked: false` to unlock it. A locked database protects properties and views but still allows row edits.
- Uploads are refused when the server sets `UPLOADS=false`, as in the demo. In the demo, a guest's tokens and connections end when their sandbox is deleted.

| Area | Tools |
|---|---|
| Identity | `whoami`, `list_users` |
| Find | `search`, `fetch`, `recent_pages`, `list_pages` (sidebar tree), `get_page` |
| Pages | `create_page` (also rows and from templates), `update_page` (title, icon, cover, settings, template flag, lock, row properties), `move_page`, `trash_page`, `restore_page`, `delete_page_permanently`, `list_trash`, `set_favorite` (also reorder with `before_id` or `after_id`), `list_favorites`, `bulk_pages` (duplicate, move, trash, restore or favorite a selection, or duplicate one row with `database_id`) |
| Content | `insert_blocks` (at the end by default), `update_block`, `move_blocks`, `delete_blocks`, `edit_page` (several of these at once), `replace_page_content` |
| Databases | `convert_page_to_database` (your own blank page), `create_database`, `get_database`, `query_database`, `create_database_rows`, `update_database_row`, `delete_database_rows`, `add_database_property`, `update_database_property`, `delete_database_property`, `add_database_view`, `update_database_view`, `delete_database_view` |
| Comments | `list_comments`, `add_comment` (on exact text, a block, or the page), `reply_to_comment`, `resolve_comment`, `manage_comment` (edit, react, remove reactions, delete a comment or a whole thread) |
| Inbox | `list_notifications` (the user's notifications: mentions, replies, comments on followed pages, assignments, invites), `mark_notifications_read`, `archive_notifications`, `follow_page` |
| Sharing | `get_page_sharing` (your level, general access, and people with their level and where it is inherited from), `share_page` (people by name, email or user id; other emails get a pending invite), `update_page_access` (change a level, or `none` to remove), `set_general_access` (the workspace's level, or `none` for private), `publish_page` (publish a page and its sub-pages to the web), `unpublish_page` |
| Templates | `list_templates` (create with `create_page` + `template_id`; mark with `update_page` + `is_template`) |
| History | `list_page_history` (pass `version_id` to inspect saved blocks), `restore_page_version` |
| Files | `upload_file`, `download_file` |

### Find and edit content

- `search` accepts text or filters alone. Use `title_only`, `parent_ids` (include descendants), and `created_by` (user IDs). `from` includes the start and `to` excludes the end. Use UTC dates or timestamps with a time zone. Either creation or last edit can match. Sort within each workspace by `best`, `created_asc`, `created_desc`, `edited_asc` or `edited_desc`.
- `get_page` reads the full body by default. Try `{"page_id":"…","limit":20,"content_format":"blocks"}`. Follow `nextOffset` with `offset` until null. Each top-level block includes its children. Partial reads return `blockIds` in order.
- Set `section_id` to a top-level heading block ID to read from that heading up to the next heading of equal or higher rank. Offsets start at zero within the section.
- Pass the returned `revision` as `if_revision` when replacing, inserting, moving, updating or deleting blocks, or attaching a file to a page. This checks the whole live body, even for partial reads. If it changes, read again and reconcile your edit. Adding a comment also changes it. Restart pagination if the revision changes between reads.
- Every change to a page body returns `{"revision":"…","blockIds":["…"]}`. Use that `revision` for the next edit without reading the page again. If someone typed in between, the next edit is refused.
- `edit_page` makes up to 200 changes in one call. All are applied, or none if any fails. They run in order, with the same fields as the single tools, and `results` lists the `blockIds` of each. To refer to a block inserted earlier in the call, give it your own unique `id`.

  ```json
  {
    "page_id": "…",
    "if_revision": "…",
    "operations": [
      { "action": "update", "block_id": "a", "markdown": "New text" },
      { "action": "insert", "after_block_id": "a", "markdown": "## New section" },
      { "action": "move", "block_ids": ["b"], "at": "end" },
      { "action": "delete", "block_ids": ["c", "d"] }
    ]
  }
  ```
- `move_blocks` keeps IDs, children and comments. Give `page_id`, ordered `block_ids` and either `before_block_id`, `after_block_id` or `parent_block_id`. Use `at` (`start` or `end`, default end) for placement within the page or parent.
- `update_database_row` accepts one row or `{"rows":[{"row_id":"…","properties":{"Points":3}},{"row_id":"…","title":"Review"}]}`. Up to 50 updates run in order with individual access checks. Check each entry in `results` for `ok` or `error`. Earlier successes stand if another row fails.

### Transfer files

1. Use the exact `attachments[].file_id` from `get_page` or `file_id` from `upload_file` with `download_file`. Keep the same `workspace_id`. Pass `page_id` and the attachment’s `block_id` to use the name shown in that block. A file ID alone uses the name on its source page when unambiguous, otherwise the upload name. The three tools return an object in MCP `structuredContent` and a single equivalent JSON text item. Parse the text only when your client has not already decoded it.
2. Read `download_url`, `filename`, `content_type` and `size` (bytes, or null when unknown). No file bytes are included. Treat filenames as display labels, never as trusted local paths.
3. Save the file immediately. For example, use `curl -q -fsS --output sample.bin "$download_url"` in a fresh private directory. No browser session, authorization header, workspace header or additional login is needed. Never send your MCP token to a download URL.
4. Anyone with the signed URL can use it for up to 300 seconds. Keep the URL private. Avoid logging it, passing it to other services or including it in replies. Literacy checks the original agent credential, workspace membership and file permissions again on every request.
5. Request another URL after expiration or a server restart. If access was revoked, the original link stops working and the agent cannot issue another one without access.

`upload_file` also accepts a public URL or Base64 input from a client. To upload local data, encode it outside the model and supply `filename`, `content_type` and the destination `page_id`. Keep private download URLs out of URL-based uploads.

For operators, use HTTPS outside localhost. Exclude download query strings from proxy logs and tracing. Links are issued by a single server process. Route downloads back to that process if using multiple replicas.

### Page references

Use `insert_blocks` to place a reference to an existing page in the same workspace.
For a new inline database, first call `create_database` with the host page as `parent_id`.
Use the returned database ID as `pageId`. Optionally choose a saved view ID from `get_database`.

```json
{ "type": "page", "props": { "pageId": "<database id>", "display": "embedded", "viewId": "<saved view id>" } }
```

- Use `link` (default) or `preview` for any page. Only databases support `embedded`.
- Use `get_page` with `content_format: "blocks"` and pass the block ID to `update_block` with `props: {"display":"preview"}` to switch in place.
- Each reader needs access to the source. Edit rows on the source database. Removing the block leaves the source intact.

### How content works

- `get_page` returns Markdown by default. With `content_format: "blocks"` (or `"both"`) it also returns [BlockNote](https://www.blocknotejs.org) blocks with their ids. Default settings are left out to keep it short, and a plain table cell is just its content. You can send blocks back in the same form.
- For small edits, use block ids: `insert_blocks` (after, before, inside a block, or at the start or end), `update_block` and `delete_blocks`, or `edit_page` for several changes. Changing only a block's props (for example checking a to-do) keeps its text and comments.
- Comments stay attached when an edit keeps the commented words. In a block that keeps its ID they follow the closest match. After a full rewrite with new blocks they reattach only if the words appear once before and once after. Otherwise the comment stays in the page's list without a place in the text.
- Every agent edit is saved to the page's history, as the version of the person the agent acts for. Text that an agent replaces or deletes is saved first, unless the latest version already has it. Edits by the same agent within two minutes, with nobody else writing between, update one version, as long as they only change what the agent wrote into it.
- Content can be written as Markdown or as BlockNote blocks. Block types: `paragraph`, `heading`, `quote`, `bulletListItem`, `numberedListItem`, `checkListItem`, `toggleListItem`, `codeBlock`, `table`, `image`, `video`, `audio`, `file`, `divider`, `callout`, `page` (page reference), and inline `pageMention` and `mention` (a person: `{"type":"mention","props":{"user":"<user id>"}}`, shown as `@Name` in Markdown).
- Links to other pages appear in Markdown as `[Title](<PUBLIC_URL>/p/<id>)`. Writing a link like that (or `/p/<id>`) with the page's exact title creates a page mention, which follows renames. Any other text is kept as a normal link. Both count as backlinks. A line holding only a mention of a child page becomes a standalone page link. Use blocks to set a preview or embed a database.
- Every write goes through the live collaborative document, so editors that have the page open update instantly and keep their own edits.

### Notifications (Inbox)

The server sends notifications for agent actions.

- **@mention** a person in a page with an inline `mention` item (block JSON, see above). They are notified once, when the mention is new; rewriting a page that already mentions them does not notify again.
- **Comments** (`add_comment`, `reply_to_comment`) notify the people who wrote earlier in the thread, the page's followers (its creator and everyone who commented on it), and anyone named in the text as `@Full Name`. `list_comments` returns mentions as `@Name`.
- Comment text is plain text. A link to a page in the same workspace (`https://…/p/<id>` on its own, or `[exact page title](link)`) becomes a page mention, which follows renames. Other web addresses, and links with other text, become clickable links. Links to pages the writer can't see stay links.
- **Person properties**: adding someone to a person property of a row (`update_database_row`, `create_database_rows`) notifies them.
- Nobody is notified about their own actions, or about pages they cannot see.

`list_notifications` reads the signed-in user's own Inbox (`view`: `inbox`, `unread`, `archived`, `all`). Each item has a sentence such as "Maya Chen mentioned you in Launch plan", the page, a snippet, and the block or comment thread it points to. `mark_notifications_read` and `archive_notifications` take ids or `all: true`. `follow_page` turns comment notifications for a page on or off.

### Sharing

- Levels: `full` (Full access), `edit` (Can edit), `comment` (Can comment), `view` (Can view). Access to a page also applies to its sub-pages.
- `share_page`, `update_page_access` and `set_general_access` need Full access on the page. A change that would leave nobody with Full access is refused.
- Changing an inherited permission copies the current access list to this page. Later changes on the parent no longer apply here. Adding a new person keeps inheritance.
- `set_general_access` with `none` stops workspace access and keeps individual invitations.
- Moving a page to Private removes everyone else's access and pending invitations on that page. Separate grants on its children remain.
- People who are shared with get an Inbox invite.

### Databases

- Page creation saves the initial content with the page. Each `create_database_rows` batch commits together, including select options and template copies. A rejected batch leaves no partial rows. If the connection drops before you get a response, check the destination before retrying.
- Property and view writes check the schema read by the server. If the database changed, read it again and reassess the edit. Deleted properties and previous values from conversions can be recovered in **View settings → Restore properties** for 30 days.

- Property values are read and written **by property name** with plain values: option names for select and status (unknown options are created), lists for multi-select, `YYYY-MM-DD` for dates (or `{ "start", "end" }`), user names or emails for people, page ids (or exact row titles) for relations, `true`/`false` for checkboxes, `null` to clear.
- `add_database_view` and `update_database_view` accept `calcs` (for example `{"Points":"sum"}`), `freeze_to`, `wrap`, `wrap_all`, `vertical_lines`, `show_icon`, `card_preview`, `card_size`, `fit_image`, `color_columns`, `hide_empty_groups`, `calendar_mode`, `show_weekends` and `week_starts_monday`. REST and tool results use camelCase. Omit settings to keep them. Use `{}` to clear calculations, `[]` to clear wrapped columns and `null` to reset a scalar setting.

#### Querying and saving filters

Use the same fields for `query_database`, `add_database_view`, `update_database_view` and their REST endpoints. Each row must match all `filters`, the `advanced` group and any saved `view` selected for a query. Omit a field to keep it on update. Use `filters: []` to remove simple rules or `advanced: null` to remove the group.

| Property | Operators | Values |
|---|---|---|
| Text, title, URL, email, phone | `is`, `is_not`, `contains`, `does_not_contain`, `starts_with`, `ends_with` | Text |
| Number | `is`, `is_not`, `gt`, `gte`, `lt`, `lte` | Number |
| Select, status | `is`, `is_not` | Option names or IDs. Status also accepts `group:todo`, `group:in_progress`, `group:complete` |
| Multi-select, people, created by, last edited by, relation | `contains`, `does_not_contain` | Option names, people (name, email, ID or `me`) or related page IDs |
| Checkbox | `is`, `is_not` | Boolean. Also accepts `is_checked`, `is_not_checked` without a value |
| Date, created time, last edited time | `is`, `before`, `after`, `on_or_before`, `on_or_after`, `between`, `relative` | Day, inclusive `{"start":"today","end":"tomorrow"}` range or relative period |

- `is_empty` and `is_not_empty` take no value. They apply to all but checkbox and automatic timestamps.
- Option, people and relation filters accept a single value or an array. Positive rules match any selected value. Negative rules match none. Saved `me` resolves to each viewer.
- Days accept `YYYY-MM-DD`, `today`, `tomorrow`, `yesterday`, `one_week_ago`, `one_week_from_now`, `one_month_ago` or `one_month_from_now`. For `relative`, combine `past`, `next` or `this` with a count and `day`, `week`, `month` or `year`. For example, `past:7:day` includes today and the previous seven days. `this:1:week` follows the view's week start or the user's preference. Dates use the user's saved time zone or the server's local time.
- Groups contain 1 to 50 entries and nest up to three levels deep. The following query finds tasks due this week that are assigned to me or are both unassigned and high priority.

```json
{
  "filters": [{ "property": "Due", "op": "relative", "value": "this:1:week" }],
  "advanced": {
    "op": "or",
    "items": [
      { "property": "Owner", "op": "contains", "value": "me" },
      { "op": "and", "items": [
        { "property": "Owner", "op": "is_empty" },
        { "property": "Priority", "op": "is", "value": ["High", "Urgent"] }
      ] }
    ]
  }
}
```

## REST endpoints for agents

The following endpoints accept bearer tokens. Token management, account settings and workspace administration require a browser session. Server backups are managed via the host CLI.

| Method | Path | What it does |
|---|---|---|
| GET | `/api/agent/me` | Who the token acts as, and the workspace it works in |
| GET | `/api/agent/tree?parentId=&depth=` | Page tree |
| GET | `/api/agent/pages/:id?format=markdown\|blocks\|both\|none` | Page with breadcrumbs, row properties and content |
| POST | `/api/agent/pages` | Create a page or row with Markdown or blocks |
| GET/PUT | `/api/agent/pages/:id/content` | Read or replace content |
| POST | `/api/agent/pages/:id/blocks` | Insert blocks (`after`, `before`, `parent`, `at`) |
| PATCH/DELETE | `/api/agent/pages/:id/blocks/:blockId` | Update or delete one block |
| POST | `/api/agent/pages/:id/blocks/move` | Move blocks (`ids`, same placement as insert) |
| POST | `/api/agent/pages/:id/blocks/delete` | Delete several blocks (`{ ids }`) |
| POST | `/api/agent/pages/:id/edit` | Several changes at once: `{ operations: [{ action, … }] }` with `insert` (`markdown` or `blocks`, and a place), `update` (`id` and the fields of PATCH), `delete` (`ids`) or `move` (`ids` and a place) |
| GET/POST | `/api/agent/pages/:id/comments` | List or start comment threads |
| POST | `/api/agent/pages/:id/comments/:threadId/replies` | Reply |
| PUT | `/api/agent/pages/:id/comments/:threadId/comments/:commentId` | Replace the text of your comment (`{ text }`) |
| POST | `/api/agent/pages/:id/comments/:threadId/resolve` | Resolve or reopen (`{ resolved }`) |
| POST | `/api/agent/databases` | Create a database with properties |
| GET | `/api/agent/databases/:id` | Schema and views by name |
| POST | `/api/agent/databases/:id/query` | Filter, sort and page rows |
| POST | `/api/agent/databases/:id/rows` | Add rows |
| PATCH | `/api/agent/rows/:id` | Update a row by property name |
| POST/PATCH/DELETE | `/api/agent/databases/:id/properties[/:prop]` | Manage properties and options |
| POST/PATCH/DELETE | `/api/agent/databases/:id/views[/:view]` | Manage views |
| GET | `/api/agent/uploads?fileId=…` | Use an agent bearer token to get metadata and a signed download URL |
| GET | `/api/agent/downloads/:name?ticket=…` | Stream the file using only the signed URL |
| POST | `/api/agent/uploads` | Upload from `url` or `base64`, optionally into a page |
| GET/POST | `/api/agent/pages/:id/sharing` | Who has access; share with `{ people: [name, email or user id], level }` |
| PATCH | `/api/agent/pages/:id/sharing/people` | `{ person, level }`: change someone's level, `none` to remove |
| PUT | `/api/agent/pages/:id/sharing/general` | `{ level }`: general access, `none` for private |
| PUT/DELETE | `/api/agent/pages/:id/publish` | Publish to the web or unpublish. Not when `PUBLISHING` is off, as in the demo |
| GET | `/api/inbox?view=inbox\|unread\|archived\|all&mentions=1&limit=&cursor=` | Notifications, newest first, with `nextCursor` and the `unread` count |
| GET | `/api/inbox/count` | Unread count |
| POST | `/api/inbox/mark` | `{ ids: [...] \| "all", read?, archived?, onlyRead? }`: mark read/unread, archive/unarchive |
| PATCH | `/api/inbox/:id` | One notification: `{ read?, archived? }` |
| GET/PUT | `/api/inbox/follow/:pageId` | Whether you follow a page; `{ following }` to change it |
| GET | `/api/inbox/mentionable/:pageId` | People who can be @-mentioned on a page (everyone who can see it) |

Example:

```bash
curl -H "Authorization: Bearer $LITERACY_TOKEN" \
  -H "content-type: application/json" \
  -d '{"title":"Weekly notes","markdown":"## Wins\n\n- Shipped agents"}' \
  https://your-literacy.example.com/api/agent/pages
```

## Authentication

OAuth connections cover **all current and future workspaces**, including guest memberships. Literacy checks membership and page permissions on every request. Leaving or being removed ends access to that workspace. Rejoining grants access again while the connection remains active. Disconnect in **Settings → AI agents** in any workspace to end the account-wide connection everywhere.

Personal tokens stay in one workspace.

- Call `list_workspaces` to get the approved IDs, names and roles. Use `workspace_id` to scope a tool call. Every write needs an explicit destination, even if only one workspace remains.
- `search` interleaves labeled matches across workspaces under one limit. `list_pages` groups the trees by workspace. `get_page` and `fetch` also accept a page link without a workspace ID. Scope these reads when asked about just one workspace.
- For REST, send the workspace ID in `X-Workspace`. You can omit it for reads with only one authorized workspace.

### Personal access tokens

- Literacy stores only a hash of each `lit_pat_…` token. Revocation takes effect immediately.
- Personal tokens work with MCP and the REST endpoints above. To check the user and workspace for a token, call `GET /api/agent/me`.

### OAuth 2.1 (for connectors)

Literacy is its own authorization server.

- Discovery: `/.well-known/oauth-protected-resource/mcp` (RFC 9728) and `/.well-known/oauth-authorization-server` (RFC 8414). An unauthenticated call to `/mcp` answers `401` with a `WWW-Authenticate` header pointing to the resource metadata.
- Dynamic client registration at `/oauth/register` (public clients and `client_secret_post` / `client_secret_basic`). Redirect URIs must be `https`, or `http` on `localhost` / `127.0.0.1` / `[::1]` (any port, RFC 8252); at most 10, no fragments or credentials. Client secrets are stored only as hashes.
- Authorization code flow with PKCE (S256 only) at `/oauth/authorize`. Redirect URIs must match a registered one exactly (loopback URIs may use any port). A `resource` parameter, if sent, must point at this server. The consent page uses your normal Literacy sign-in; if you are signed out it asks you to sign in first and then returns to the consent page.
- Tokens at `/oauth/token`: access tokens last 1 hour, refresh tokens 90 days and rotate on every use. Revocation at `/oauth/revoke`.
- Codes work once and expire after 10 minutes. Replaying a used code, or a refresh token that was already rotated, revokes every token of that connection (the app has to connect again).
- A connection inherits the user's permissions in each authorized workspace. Literacy does not grant or echo individual OAuth scopes.
- Pending sign-ins (15 minutes) and codes are kept in the database, so a server restart in the middle of connecting does not break it.

## Hosting behind a proxy

On a server behind a reverse proxy, HTTPS ends at the proxy and Literacy sees plain HTTP. Set:

| Variable | Value | Why |
|---|---|---|
| `PUBLIC_URL` | `https://your-literacy.example.com` | The only source of absolute URLs (MCP URL, OAuth issuer and endpoints, OpenAPI server, links in Markdown, OIDC redirect). `Host` and `X-Forwarded-Host` / `-Proto` are never used for them. An `https` URL also makes cookies `Secure`. |
| `TRUST_PROXY` | `1` | Number of proxies in front of the app (Express `trust proxy`). With it, `req.ip` is the real client from `X-Forwarded-For`, so per-IP limits work. Use `1` for one proxy hop. Some platforms put a CDN in front of their proxy (Render may); set it to the number of proxies that append to `X-Forwarded-For`, as your platform documents. You can also give addresses or subnets, e.g. `loopback, 10.0.0.0/8`. Unset means no proxy: `X-Forwarded-For` is ignored. Avoid `true`: it trusts any client-supplied address. |
| `AGENT_RATE_LIMIT` | default `1200` | Requests per minute per client IP for `/mcp`, `/api/agent/*` and other `/api` calls with a Bearer token. `0` turns it off. Tool calls' internal hops are not counted. claude.ai and ChatGPT call from their own servers, so all their users share those IPs. |

Other per-IP limits: OAuth registration (60 per 15 minutes), authorization (300), token (600) and revocation (300); new demo sandboxes (`DEMO_SANDBOXES_PER_IP_HOUR`, default 20 per hour). Addresses sent as `ip:port` count as the same client.

If `TRUST_PROXY` is missing behind a proxy, every client looks like the proxy and shares one limit; the server logs `ERR_ERL_UNEXPECTED_X_FORWARDED_FOR` when it sees `X-Forwarded-For` it does not trust.

## Limits and safety

- A page supports 32 levels of blocks, counting the top level as one. The encoded document, including comments and editing metadata, can be up to 16 MiB. Attachments are stored separately. If a write returns HTTP 413, flatten deeply nested blocks or split the page.
- Save the returned file reference in the page promptly. Unattached uploads without a destination can expire after an hour. A destination alone does not keep a file forever. See [upload retention](deploy.md#upload-retention).
- `upload_file` accepts up to 50 MB. URL downloads only reach public addresses: the host is resolved once per request, every address is checked (private, loopback, link-local and cloud metadata ranges, IPv4-mapped and NAT64 forms included), and the connection is pinned to the checked address, so DNS rebinding cannot redirect it. Redirects (at most 5) are checked the same way at every hop. Downloads time out after 30 seconds. Set `AGENT_ALLOW_PRIVATE_URLS=true` to allow private addresses on a trusted network.
- `delete_page_permanently` cannot be undone; agents are told to prefer `trash_page`.
- Agents see exactly what their user sees: titles of private pages never show up in mentions, relations or search for anyone else.
- Unexpected server errors reach agents as a generic message; details go to the server log only.
