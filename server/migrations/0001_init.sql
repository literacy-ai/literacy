-- Literacy schema for PostgreSQL 16+.
--
-- Conventions: ids are short random strings (TEXT); times are milliseconds since the epoch
-- (BIGINT); flags are BOOLEAN; JSON documents are JSONB; Yjs document states are BYTEA.
-- Every email column holds the address in lower case (CHECK), so comparing a lower-cased
-- input finds it whatever case someone typed.

CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE EXTENSION IF NOT EXISTS unaccent;

-- Search: like the "simple" configuration (no stemming, no stop words), and also folds
-- diacritics so "cafe" finds "café".
CREATE TEXT SEARCH CONFIGURATION literacy_search (COPY = pg_catalog.simple);
ALTER TEXT SEARCH CONFIGURATION literacy_search
  ALTER MAPPING FOR word, hword, hword_part, numword, numhword, hword_numpart WITH unaccent, simple;

-- ---------------------------------------------------------------------------
-- People and sessions

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE CHECK (email = lower(email)),
  name TEXT NOT NULL,
  avatar TEXT,
  color TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  last_workspace TEXT,
  -- Set once the person picks a name or photo of their own in Settings: the name and picture
  -- their sign-in provider sends no longer replace them.
  name_custom BOOLEAN NOT NULL DEFAULT false,
  avatar_custom BOOLEAN NOT NULL DEFAULT false,
  -- The account at the OpenID Connect provider (OIDC_ISSUER) it signs in with, if any.
  oidc_sub TEXT,
  oidc_issuer TEXT,
  CHECK ((oidc_issuer IS NULL) = (oidc_sub IS NULL)),
  UNIQUE (oidc_issuer, oidc_sub)
);

-- One small image per person (resized in the browser before upload). users.avatar points at it.
CREATE TABLE user_avatars (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  mime TEXT NOT NULL,
  data BYTEA NOT NULL,
  updated_at BIGINT NOT NULL
);

-- Settings that follow a person to every device (today: the order of the sidebar sections).
CREATE TABLE user_settings (
  user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  data JSONB NOT NULL DEFAULT '{}',
  updated_at BIGINT NOT NULL
);

CREATE TABLE sessions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at BIGINT NOT NULL,
  -- The provider the session signed in with (OpenID Connect), if any.
  oidc_issuer TEXT
);
CREATE INDEX sessions_user ON sessions (user_id);
CREATE INDEX sessions_expires ON sessions (expires_at);

-- ---------------------------------------------------------------------------
-- Workspaces

CREATE TABLE workspaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  icon TEXT,
  created_by TEXT,
  created_at BIGINT NOT NULL,
  -- Starter pages were added (or the workspace had content of its own).
  seeded_at BIGINT,
  -- Owners can turn "Last viewed" off for the whole workspace.
  page_views BOOLEAN NOT NULL DEFAULT TRUE,
  -- Owners can turn publishing off for the whole workspace. Turning it off unpublishes every page.
  publishing BOOLEAN NOT NULL DEFAULT TRUE
);

CREATE TABLE workspace_members (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('owner', 'member', 'guest')),
  created_at BIGINT NOT NULL,
  -- Who let them in or set their role (an owner's invite or role change), if anyone.
  added_by TEXT,
  PRIMARY KEY (workspace_id, user_id)
);
CREATE INDEX workspace_members_user ON workspace_members (user_id);

CREATE TABLE workspace_invites (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  email TEXT NOT NULL CHECK (email = lower(email)),
  role TEXT NOT NULL CHECK (role IN ('owner', 'member', 'guest')),
  invited_by TEXT,
  created_at BIGINT NOT NULL,
  -- A cancelled or replaced invitation must not be actionable from a stale Inbox.
  id UUID NOT NULL DEFAULT gen_random_uuid() UNIQUE,
  PRIMARY KEY (workspace_id, email)
);
CREATE INDEX workspace_invites_email ON workspace_invites (email);

-- A workspace's invite link: whoever opens it (and may sign in) joins as a member. Turning the
-- link off deletes the row, so an old link never works again; turning it on makes a new token.
CREATE TABLE workspace_invite_links (
  workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  token TEXT NOT NULL UNIQUE,
  created_by TEXT,
  created_at BIGINT NOT NULL
);

CREATE TABLE workspace_removals (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  email TEXT NOT NULL CHECK (email = lower(email)),
  removed_by TEXT,
  removed_at BIGINT NOT NULL,
  PRIMARY KEY (workspace_id, email)
);
CREATE INDEX workspace_removals_email ON workspace_removals (email, removed_at);

-- ---------------------------------------------------------------------------
-- Pages, databases and content

CREATE TABLE pages (
  id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  parent_id TEXT REFERENCES pages(id) ON DELETE CASCADE,
  kind TEXT NOT NULL DEFAULT 'page' CHECK (kind IN ('page', 'database')),
  -- Database rows: the database page they belong to (also their parent, so deleting a database
  -- forever deletes its rows through parent_id). A stale database_id deletes nothing.
  database_id TEXT CONSTRAINT pages_database_id_fkey REFERENCES pages(id) ON DELETE SET NULL,
  title TEXT NOT NULL DEFAULT '',
  icon TEXT,
  cover TEXT,
  props JSONB NOT NULL DEFAULT '{}',
  is_template BOOLEAN NOT NULL DEFAULT false,
  is_private BOOLEAN NOT NULL DEFAULT false,
  full_width BOOLEAN NOT NULL DEFAULT false,
  small_text BOOLEAN NOT NULL DEFAULT false,
  locked BOOLEAN NOT NULL DEFAULT false,
  font TEXT NOT NULL DEFAULT 'default',
  position DOUBLE PRECISION NOT NULL DEFAULT 0,
  created_by TEXT,
  updated_by TEXT,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL,
  deleted_at BIGINT,
  -- Its own sharing: the page stays in the tree, but its access no longer comes from its parent
  -- (the grants were copied when it was unlinked).
  sharing_unlinked BOOLEAN NOT NULL DEFAULT FALSE
);
-- Children in order (sidebar, sub-pages, move), and the next position under a parent.
CREATE INDEX pages_parent ON pages (parent_id, position);
-- Top-level pages of a workspace in order.
CREATE INDEX pages_workspace_top ON pages (workspace_id, position) WHERE parent_id IS NULL;
-- Rows of a database in order.
CREATE INDEX pages_database ON pages (database_id, position);
-- Everything of a workspace (sidebar tree, access), its trash and templates.
CREATE INDEX pages_workspace ON pages (workspace_id, deleted_at);
-- Recently edited pages of a workspace.
CREATE INDEX pages_workspace_updated ON pages (workspace_id, updated_at DESC) WHERE deleted_at IS NULL;
-- Title search as you type (ILIKE '%text%').
CREATE INDEX pages_title_trgm ON pages USING gin (title gin_trgm_ops);
-- Trash retention: pages trashed before a cutoff, across all workspaces.
CREATE INDEX pages_trashed ON pages (deleted_at) WHERE deleted_at IS NOT NULL;

-- Whom each page's access comes from: its parent, unless it has sharing of its own.
CREATE VIEW page_access_parents AS
SELECT id, workspace_id, CASE WHEN sharing_unlinked THEN NULL ELSE parent_id END AS parent_id
FROM pages;

-- Ids of permanently deleted pages. Clients choose row ids for optimistic edits: a new row must
-- not take over a deleted page's document or files. Only the id is kept.
CREATE TABLE retired_page_ids (id TEXT PRIMARY KEY);

CREATE FUNCTION retire_page_ids() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO retired_page_ids SELECT id FROM gone ON CONFLICT DO NOTHING;
  RETURN NULL;
END;
$$;
CREATE TRIGGER retire_page_ids AFTER DELETE ON pages
  REFERENCING OLD TABLE AS gone FOR EACH STATEMENT EXECUTE FUNCTION retire_page_ids();

CREATE TABLE databases (
  page_id TEXT PRIMARY KEY REFERENCES pages(id) ON DELETE CASCADE,
  properties JSONB NOT NULL,
  views JSONB NOT NULL,
  -- Task databases (shared/tasks.ts): which Person, Status/Checkbox and Date properties say who a
  -- task is assigned to, whether it is done and when it is due. NULL: never set up.
  tasks JSONB
);

-- Deleted properties, kept for a while so they can be restored with their values. Permanent
-- deletion of a database or row also removes its archived data.
CREATE TABLE property_archives (
  id TEXT PRIMARY KEY,
  database_id TEXT NOT NULL REFERENCES databases(page_id) ON DELETE CASCADE,
  definition JSONB NOT NULL,
  position INTEGER NOT NULL,
  created_at BIGINT NOT NULL,
  deleted BOOLEAN NOT NULL
);
CREATE INDEX property_archives_database ON property_archives(database_id, created_at DESC);
CREATE INDEX property_archives_expiry ON property_archives(created_at);
CREATE TABLE property_archive_values (
  archive_id TEXT NOT NULL REFERENCES property_archives(id) ON DELETE CASCADE,
  row_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  value JSONB NOT NULL,
  PRIMARY KEY (archive_id, row_id)
);
CREATE INDEX property_archive_values_row ON property_archive_values(row_id);

-- A repeating task's done row and the next one made from it (server/features/tasks.ts). Opening
-- the done row again while the next one is untouched takes the next one back (to the trash) and
-- puts the rule back on the row: Undo, and changing one's mind later, leave one open task.
CREATE TABLE task_repeats (
  row_id TEXT PRIMARY KEY REFERENCES pages(id) ON DELETE CASCADE,
  next_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  created_at BIGINT NOT NULL
);
CREATE INDEX task_repeats_next ON task_repeats (next_id);

-- The Yjs state of each page's document.
CREATE TABLE docs (
  page_id TEXT PRIMARY KEY REFERENCES pages(id) ON DELETE CASCADE,
  state BYTEA NOT NULL
);

-- Page links and mentions (backlinks). The target may not exist (anymore).
CREATE TABLE links (
  source_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  target_id TEXT NOT NULL,
  PRIMARY KEY (source_id, target_id)
);
CREATE INDEX links_target ON links (target_id);

CREATE TABLE favorites (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  position DOUBLE PRECISION NOT NULL,
  PRIMARY KEY (user_id, page_id)
);
CREATE INDEX favorites_page ON favorites (page_id);

-- Page history: periodic snapshots of each page's document.
CREATE TABLE snapshots (
  id TEXT PRIMARY KEY,
  page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  state BYTEA NOT NULL,
  created_at BIGINT NOT NULL,
  created_by TEXT
);
CREATE INDEX snapshots_page ON snapshots (page_id, created_at DESC);

-- Uploaded files: each belongs to a workspace (and the page it was added to, if any).
CREATE TABLE uploads (
  name TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  page_id TEXT,
  created_by TEXT,
  created_at BIGINT NOT NULL,
  -- Set once the file is stored in S3. Size lets backups budget space before downloading it.
  object_key TEXT,
  byte_size BIGINT,
  -- An imported file can be embedded on several pages of the same export.
  import_pages TEXT[],
  original_name TEXT,
  content_type TEXT,
  -- Unused files are deleted after a grace period, counted from the first reference scan that
  -- found them unused.
  ever_attached BOOLEAN NOT NULL DEFAULT TRUE,
  unused_since BIGINT
);
CREATE INDEX uploads_workspace ON uploads (workspace_id);

-- Deleted files waiting for their physical delete, queued with the metadata change. A restored
-- database never deletes objects of another recovery slot.
CREATE TABLE retired_uploads (
  name TEXT PRIMARY KEY,
  object_key TEXT,
  slot TEXT NOT NULL
);

-- ---------------------------------------------------------------------------
-- Sharing: a row grants a level on a page (and its sub-pages) to a principal: a user, an
-- email without an account yet (pending invite), or the members of a workspace.

CREATE TABLE page_permissions (
  page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  principal_type TEXT NOT NULL CHECK (principal_type IN ('user', 'email', 'workspace')),
  principal_id TEXT NOT NULL,
  level TEXT NOT NULL CHECK (level IN ('full', 'edit', 'comment', 'view', 'none')),
  created_by TEXT,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (page_id, principal_type, principal_id),
  CHECK (principal_type <> 'email' OR principal_id = lower(principal_id))
);
CREATE INDEX page_permissions_principal ON page_permissions (principal_type, principal_id);

-- Someone asked for access to a page (or for a higher level). One row per person and page:
-- asking again re-opens it.
CREATE TABLE access_requests (
  id TEXT PRIMARY KEY,
  page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- The level asked for.
  level TEXT NOT NULL CHECK (level IN ('full', 'edit', 'comment', 'view')),
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'declined')),
  created_at BIGINT NOT NULL,
  resolved_at BIGINT,
  resolved_by TEXT,
  UNIQUE (page_id, user_id)
);
CREATE INDEX access_requests_user ON access_requests (user_id);

-- Every try to ask for access, also for pages that do not exist: the hourly limit counts
-- them all, so it tells nothing about which pages exist.
CREATE TABLE access_request_attempts (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  at BIGINT NOT NULL
);
CREATE INDEX access_request_attempts_user ON access_request_attempts (user_id, at);

-- Who owned a private top-level page while they are out of its workspace. A marker, never a
-- permission: they get the page back when they rejoin, by any route (trigger below).
CREATE TABLE dormant_private_owners (
  page_id TEXT PRIMARY KEY REFERENCES pages(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE
);
CREATE INDEX dormant_private_owners_user ON dormant_private_owners(user_id);

CREATE FUNCTION recover_private_ownership() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  WITH returning_pages AS (
    DELETE FROM dormant_private_owners d USING pages p
    WHERE d.user_id = NEW.user_id AND p.id = d.page_id AND p.workspace_id = NEW.workspace_id
    RETURNING p.id, p.parent_id, p.is_private
  )
  INSERT INTO page_permissions (page_id, principal_type, principal_id, level, created_by, created_at)
  SELECT r.id, 'user', NEW.user_id, 'full', NEW.user_id, (extract(epoch FROM now()) * 1000)::bigint
  FROM returning_pages r
  WHERE r.parent_id IS NULL AND r.is_private
    AND NOT EXISTS (SELECT 1 FROM page_permissions pp WHERE pp.page_id = r.id AND pp.level = 'full' AND pp.principal_type <> 'email')
  ON CONFLICT DO NOTHING;
  RETURN NULL;
END;
$$;
CREATE TRIGGER recover_private_ownership AFTER INSERT OR UPDATE OF role ON workspace_members
  FOR EACH ROW WHEN (NEW.role IN ('member','owner')) EXECUTE FUNCTION recover_private_ownership();

-- Publish to web: a page and its sub-pages, readable by anyone at its usual address without
-- signing in (server/features/publishing.ts). Sub-pages are worked out when a visitor asks, from
-- the page tree and the sharing chain, never stored, so a page moved out of the tree is not public.
CREATE TABLE publications (
  page_id TEXT PRIMARY KEY REFERENCES pages(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  published_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  published_at BIGINT NOT NULL
);
CREATE INDEX publications_workspace ON publications (workspace_id);

-- ---------------------------------------------------------------------------
-- Search and recent pages

-- Text as search sees it: ASCII punctuation separates words, so "ada@example.com",
-- "example.com/docs" and "e-mail" are found by each of their parts (the parser would otherwise
-- keep emails, URLs and file paths as single tokens). Letters of every script are kept.
CREATE FUNCTION search_words(t TEXT) RETURNS TEXT LANGUAGE sql IMMUTABLE PARALLEL SAFE
RETURN translate(t, $p$!"#$%&'()*+,-./:;<=>?@[\]^_`{|}~$p$, repeat(' ', 32));

-- One entry per live (not trashed) page. tsv is computed by the database: title words weigh
-- more than body words.
CREATE TABLE search (
  page_id TEXT PRIMARY KEY REFERENCES pages(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  tsv tsvector GENERATED ALWAYS AS (
    setweight(to_tsvector('literacy_search', search_words(title)), 'A')
      || setweight(to_tsvector('literacy_search', search_words(body)), 'B')
  ) STORED
);
CREATE INDEX search_tsv ON search USING gin (tsv);
CREATE INDEX search_workspace ON search (workspace_id);

CREATE TABLE visits (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  at BIGINT NOT NULL,
  PRIMARY KEY (user_id, page_id)
);
CREATE INDEX visits_user_at ON visits (user_id, at DESC);
CREATE INDEX visits_page ON visits (page_id);

-- "Last viewed": when each person last opened each page, shown to others who can open it.
-- Separate from visits (each person's own Recents, trimmed to their latest 500), so an old
-- view is never lost to trimming.
CREATE TABLE page_views (
  page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  at BIGINT NOT NULL,
  PRIMARY KEY (page_id, user_id)
);
CREATE INDEX page_views_user ON page_views (user_id);

-- ---------------------------------------------------------------------------
-- Inbox

CREATE TABLE notifications (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- The page's workspace (pages never change workspace): the inbox shows one at a time.
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  actor_id TEXT,
  type TEXT NOT NULL,
  page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  block_id TEXT,
  thread_id TEXT,
  comment_id TEXT,
  snippet TEXT NOT NULL DEFAULT '',
  meta JSONB NOT NULL DEFAULT '{}',
  -- Same user + same key = the same event: never stored twice.
  dedupe TEXT,
  created_at BIGINT NOT NULL,
  read_at BIGINT,
  archived_at BIGINT
);
CREATE INDEX notifications_list ON notifications (user_id, workspace_id, created_at DESC, id DESC);
-- Unread counts: per workspace (the badge) and for all of a user's workspaces (the switcher).
CREATE INDEX notifications_unread ON notifications (user_id, workspace_id, created_at DESC) WHERE read_at IS NULL AND archived_at IS NULL;
CREATE INDEX notifications_page ON notifications (page_id);
CREATE UNIQUE INDEX notifications_dedupe ON notifications (user_id, dedupe);

-- What the inbox last saw of each page (mentions and comment ids).
CREATE TABLE inbox_state (
  page_id TEXT PRIMARY KEY REFERENCES pages(id) ON DELETE CASCADE,
  mentions JSONB NOT NULL,
  comments JSONB NOT NULL
);

-- The people in each row's person properties when the inbox last looked.
CREATE TABLE inbox_rows (
  row_id TEXT PRIMARY KEY REFERENCES pages(id) ON DELETE CASCADE,
  people JSONB NOT NULL
);

CREATE TABLE inbox_follows (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  following BOOLEAN NOT NULL,
  PRIMARY KEY (user_id, page_id)
);
CREATE INDEX inbox_follows_page ON inbox_follows (page_id);

-- Page invites sent to an email before that person ever signed in.
CREATE TABLE inbox_invites (
  email TEXT NOT NULL CHECK (email = lower(email)),
  page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  actor_id TEXT,
  level TEXT,
  created_at BIGINT NOT NULL,
  PRIMARY KEY (email, page_id)
);
CREATE INDEX inbox_invites_page ON inbox_invites (page_id);

-- A database row's properties when it was created, until the inbox has a baseline for it.
-- Rows made without a "rows" event (sample content, imports, duplicates) are then compared
-- with how they started, so the first assignment on them notifies.
CREATE TABLE inbox_row_initial (
  row_id TEXT PRIMARY KEY REFERENCES pages(id) ON DELETE CASCADE,
  props JSONB NOT NULL
);

CREATE FUNCTION inbox_row_created() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO inbox_row_initial (row_id, props)
  SELECT id, props FROM new_pages WHERE database_id IS NOT NULL
  ON CONFLICT (row_id) DO NOTHING;
  RETURN NULL;
END
$$;
-- Once per statement, so a bulk insert (an import) costs one extra insert, not one per row.
CREATE TRIGGER inbox_row_created AFTER INSERT ON pages
  REFERENCING NEW TABLE AS new_pages
  FOR EACH STATEMENT EXECUTE FUNCTION inbox_row_created();

-- Browser push notifications (Web Push): a system notification when something lands in your Inbox.
-- One row per browser that turned notifications on. It belongs to the browser session that
-- subscribed: signing out (or the session expiring, or "log out of all devices") removes it, so a
-- signed-out browser never shows someone's notifications.
CREATE TABLE push_subscriptions (
  endpoint TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  created_at BIGINT NOT NULL
);
CREATE INDEX push_subscriptions_user ON push_subscriptions (user_id);
CREATE INDEX push_subscriptions_session ON push_subscriptions (session_id);

-- The server's own signing key pair (VAPID), made on first use. Browsers bind each subscription
-- to the public key, so it must stay the same: it is kept here, and in backups.
CREATE TABLE push_keys (
  id SMALLINT PRIMARY KEY CHECK (id = 1),
  public_key TEXT NOT NULL,
  private_key TEXT NOT NULL,
  created_at BIGINT NOT NULL
);

-- Reminders: an @date in a page, or a Date property of a database row, can remind people at a
-- chosen time (server/features/reminders.ts). The page's content and the row's values are the
-- record; this table is what the server worked out from them, so one query finds what is due.
--
-- One row per reminder. `ident` names it within its page (where it is, its date, offset, zone and
-- who set it): a change to any of them is a new reminder, and an unchanged one keeps `sent_at`,
-- so a reminder never goes off twice.
CREATE TABLE reminders (
  id TEXT PRIMARY KEY,
  page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  -- 'block': an @date in the page's content (source_key: the block). 'prop': a Date property of
  -- the row (source_key: the property).
  source TEXT NOT NULL CHECK (source IN ('block', 'prop')),
  source_key TEXT NOT NULL,
  ident TEXT NOT NULL,
  -- Who is reminded: who set it, and (in a page) the people @mentioned in the same block.
  users TEXT[] NOT NULL,
  -- The date as written ("2030-01-31" and "15:30" or ""), for the notification.
  date TEXT NOT NULL,
  time TEXT NOT NULL DEFAULT '',
  fire_at BIGINT NOT NULL,
  sent_at BIGINT,
  created_at BIGINT NOT NULL,
  UNIQUE (page_id, ident)
);
CREATE INDEX reminders_due ON reminders (fire_at) WHERE sent_at IS NULL;

-- ---------------------------------------------------------------------------
-- AI agents: personal access tokens and OAuth (only SHA-256 hashes of tokens are stored)

CREATE TABLE api_tokens (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  prefix TEXT NOT NULL,
  created_at BIGINT NOT NULL,
  last_used_at BIGINT
);
CREATE INDEX api_tokens_user ON api_tokens (user_id, workspace_id);

CREATE TABLE oauth_clients (
  client_id TEXT PRIMARY KEY,
  info JSONB NOT NULL,
  created_at BIGINT NOT NULL
);
CREATE INDEX oauth_clients_created ON oauth_clients (created_at);

-- kind: access | refresh | used_refresh (a rotated refresh token, kept to spot reuse).
CREATE TABLE oauth_tokens (
  token_hash TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('access', 'refresh', 'used_refresh')),
  grant_id TEXT NOT NULL,
  client_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  scopes TEXT NOT NULL DEFAULT '',
  resource TEXT,
  expires_at BIGINT NOT NULL,
  created_at BIGINT NOT NULL,
  last_used_at BIGINT
);
CREATE INDEX oauth_tokens_grant ON oauth_tokens (grant_id);
CREATE INDEX oauth_tokens_user ON oauth_tokens (user_id, client_id);
CREATE INDEX oauth_tokens_client ON oauth_tokens (client_id);
CREATE INDEX oauth_tokens_expires ON oauth_tokens (expires_at);

-- Pending consent requests (short TTL).
CREATE TABLE oauth_requests (
  id TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  params JSONB NOT NULL,
  secret TEXT NOT NULL,
  expires_at BIGINT NOT NULL
);
CREATE INDEX oauth_requests_expires ON oauth_requests (expires_at);

CREATE TABLE oauth_codes (
  code_hash TEXT PRIMARY KEY,
  client_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  redirect_uri TEXT NOT NULL,
  code_challenge TEXT NOT NULL,
  scopes TEXT NOT NULL DEFAULT '',
  resource TEXT,
  grant_id TEXT NOT NULL,
  expires_at BIGINT NOT NULL,
  used_at BIGINT
);
CREATE INDEX oauth_codes_user ON oauth_codes (user_id, client_id);
CREATE INDEX oauth_codes_grant ON oauth_codes (grant_id);
CREATE INDEX oauth_codes_expires ON oauth_codes (expires_at);

-- ---------------------------------------------------------------------------
-- The server's first workspace (AUTO_JOIN_WORKSPACE=default enrolls new accounts in it), also
-- used by the demo.
INSERT INTO workspaces (id, name, created_at) VALUES ('default', 'Literacy', (extract(epoch FROM now()) * 1000)::bigint);
