/** The tenant database: one SQLite database per customer, inside its TenantDO. Ported from the Postgres models in the
 *  original backend (backend/app/models/). Differences from Postgres:
 *  - UUIDs, timestamps (ISO 8601 UTC with `Z`, which sort as text) and JSON are TEXT; booleans are INTEGER 0/1.
 *  - Better Auth's tables keep their camelCase columns.
 *  - `row.number` comes from the `seq` table (SQLite has identity columns only as the primary key).
 *  - No backup tables: Durable Object point-in-time recovery and the nightly export to R2 replace restic backups.
 *  - `instance_setting` holds the customer's settings (the original's server settings).
 *  Migrations run in order inside the TenantDO constructor (blockConcurrencyWhile); each runs once, in one transaction.
 *  Expand, then contract: a release only adds, so the previous release's code still works on the new schema. */

export const MIGRATIONS: { version: number; name: string; sql: string }[] = [
  {
    version: 1,
    name: "baseline",
    sql: `
CREATE TABLE seq (name TEXT PRIMARY KEY, value INTEGER NOT NULL);

-- Better Auth
CREATE TABLE "user" (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, email TEXT NOT NULL UNIQUE, emailVerified INTEGER NOT NULL DEFAULT 0,
  image TEXT, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL
);
CREATE TABLE session (
  id TEXT PRIMARY KEY, expiresAt TEXT NOT NULL, token TEXT NOT NULL UNIQUE, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL,
  ipAddress TEXT, userAgent TEXT, userId TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE
);
CREATE INDEX ix_session_userId ON session(userId);
CREATE TABLE account (
  id TEXT PRIMARY KEY, accountId TEXT NOT NULL, providerId TEXT NOT NULL,
  userId TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  accessToken TEXT, refreshToken TEXT, idToken TEXT, accessTokenExpiresAt TEXT, refreshTokenExpiresAt TEXT, scope TEXT,
  password TEXT, createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL
);
CREATE INDEX ix_account_userId ON account(userId);
CREATE TABLE verification (
  id TEXT PRIMARY KEY, identifier TEXT NOT NULL, value TEXT NOT NULL, expiresAt TEXT NOT NULL,
  createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL
);
CREATE INDEX ix_verification_identifier ON verification(identifier);

-- Accounts (Plugboard)
CREATE TABLE user_setting (
  user_id TEXT PRIMARY KEY REFERENCES "user"(id) ON DELETE CASCADE,
  email_notifications TEXT NOT NULL DEFAULT '{}', inapp_notifications TEXT NOT NULL DEFAULT '{}',
  superadmin INTEGER NOT NULL DEFAULT 0, onboarded INTEGER NOT NULL DEFAULT 0, appearance TEXT NOT NULL DEFAULT '{}',
  deactivated_at TEXT, deactivated_by TEXT REFERENCES "user"(id) ON DELETE SET NULL, updated_at TEXT NOT NULL
);
CREATE TABLE api_key (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE, name TEXT NOT NULL, prefix TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL, last_used_at TEXT, revoked_at TEXT,
  read_only INTEGER NOT NULL DEFAULT 0, workspace_id TEXT REFERENCES workspace(id) ON DELETE CASCADE
);
CREATE INDEX ix_api_key_user_id ON api_key(user_id);
CREATE TABLE password_reset (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE, token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL, expires_at TEXT NOT NULL, used_at TEXT
);
CREATE INDEX ix_password_reset_user_id ON password_reset(user_id);
CREATE TABLE instance_setting (key TEXT PRIMARY KEY, value TEXT, updated_at TEXT NOT NULL);

-- Workspaces
CREATE TABLE workspace (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, image TEXT, link_previews INTEGER NOT NULL DEFAULT 0,
  created_by TEXT REFERENCES "user"(id) ON DELETE SET NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE workspace_member (
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE, role TEXT NOT NULL DEFAULT 'member',
  restricted INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, start_page_kind TEXT, start_page_id TEXT,
  UNIQUE (workspace_id, user_id)
);
CREATE INDEX ix_workspace_member_user_id ON workspace_member(user_id);
CREATE TABLE member_access (
  member_id TEXT NOT NULL REFERENCES workspace_member(id) ON DELETE CASCADE, page_type TEXT NOT NULL, page_id TEXT NOT NULL,
  view_ids TEXT, PRIMARY KEY (member_id, page_type, page_id)
);
CREATE INDEX ix_member_access_page ON member_access(page_type, page_id);
CREATE TABLE user_dashboard (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspace(id) ON DELETE CASCADE, widgets TEXT NOT NULL DEFAULT '[]',
  layout_locked INTEGER NOT NULL DEFAULT 0, tabs TEXT NOT NULL DEFAULT '[]', fill_height INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL, UNIQUE (user_id, workspace_id)
);
CREATE TABLE nav_position (
  user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE, item_id TEXT NOT NULL,
  workspace_id TEXT NOT NULL REFERENCES workspace(id) ON DELETE CASCADE, kind TEXT NOT NULL, position REAL NOT NULL,
  PRIMARY KEY (user_id, item_id)
);
CREATE INDEX ix_nav_position_workspace_id ON nav_position(workspace_id);
CREATE TABLE invite (
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspace(id) ON DELETE CASCADE, email TEXT NOT NULL,
  role TEXT NOT NULL, no_access INTEGER NOT NULL DEFAULT 0, token_hash TEXT NOT NULL UNIQUE,
  invited_by TEXT REFERENCES "user"(id) ON DELETE SET NULL, expires_at TEXT NOT NULL, accepted_at TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX ix_invite_workspace_id ON invite(workspace_id);

-- Boards
CREATE TABLE board_folder (
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspace(id) ON DELETE CASCADE, name TEXT NOT NULL,
  color TEXT, position REAL NOT NULL DEFAULT 0, visibility TEXT NOT NULL DEFAULT 'workspace',
  created_by TEXT REFERENCES "user"(id) ON DELETE SET NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX ix_board_folder_workspace_id ON board_folder(workspace_id);
CREATE TABLE board (
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspace(id) ON DELETE CASCADE, name TEXT NOT NULL,
  description TEXT, color TEXT, icon TEXT, kind TEXT NOT NULL DEFAULT 'board',
  parent_board_id TEXT UNIQUE REFERENCES board(id) ON DELETE CASCADE, position REAL NOT NULL DEFAULT 0,
  folder_id TEXT REFERENCES board_folder(id) ON DELETE SET NULL, created_by TEXT REFERENCES "user"(id) ON DELETE SET NULL,
  deleted_at TEXT, deleted_by TEXT REFERENCES "user"(id) ON DELETE SET NULL, default_view_id TEXT, summary TEXT,
  visibility TEXT NOT NULL DEFAULT 'workspace', own_visibility INTEGER NOT NULL DEFAULT 0,
  computed_version INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX ix_board_workspace_id ON board(workspace_id);
CREATE INDEX ix_board_folder_id ON board(folder_id);
CREATE TABLE field (
  id TEXT PRIMARY KEY, board_id TEXT NOT NULL REFERENCES board(id) ON DELETE CASCADE, name TEXT NOT NULL, type TEXT NOT NULL,
  config TEXT NOT NULL DEFAULT '{}', description TEXT, position REAL NOT NULL DEFAULT 0, width INTEGER NOT NULL DEFAULT 180,
  is_primary INTEGER NOT NULL DEFAULT 0, fit_width INTEGER NOT NULL DEFAULT 0, header TEXT NOT NULL DEFAULT 'both', icon TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX ix_field_board_id ON field(board_id);
CREATE TABLE field_width (
  user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE, field_id TEXT NOT NULL REFERENCES field(id) ON DELETE CASCADE,
  width INTEGER, fit_width INTEGER, PRIMARY KEY (user_id, field_id)
);
CREATE INDEX ix_field_width_field_id ON field_width(field_id);
CREATE TABLE board_group (
  id TEXT PRIMARY KEY, board_id TEXT NOT NULL REFERENCES board(id) ON DELETE CASCADE, name TEXT NOT NULL, color TEXT,
  position REAL NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX ix_board_group_board_id ON board_group(board_id);
CREATE TABLE board_view (
  id TEXT PRIMARY KEY, board_id TEXT NOT NULL REFERENCES board(id) ON DELETE CASCADE, name TEXT NOT NULL,
  type TEXT NOT NULL DEFAULT 'table', config TEXT NOT NULL DEFAULT '{}', position REAL NOT NULL DEFAULT 0,
  created_by TEXT REFERENCES "user"(id) ON DELETE SET NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX ix_board_view_board_id ON board_view(board_id);
CREATE TABLE board_preset (
  id TEXT PRIMARY KEY, board_id TEXT NOT NULL REFERENCES board(id) ON DELETE CASCADE, name TEXT NOT NULL,
  "values" TEXT NOT NULL DEFAULT '{}', subitems TEXT NOT NULL DEFAULT '[]', position REAL NOT NULL DEFAULT 0,
  created_by TEXT REFERENCES "user"(id) ON DELETE SET NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX ix_board_preset_board_id ON board_preset(board_id);

-- Items
CREATE TABLE "row" (
  id TEXT PRIMARY KEY, number INTEGER NOT NULL UNIQUE, board_id TEXT NOT NULL REFERENCES board(id) ON DELETE CASCADE,
  group_id TEXT REFERENCES board_group(id) ON DELETE SET NULL, parent_row_id TEXT REFERENCES "row"(id) ON DELETE CASCADE,
  position REAL NOT NULL DEFAULT 0, data TEXT NOT NULL DEFAULT '{}', title TEXT, computed TEXT, search_text TEXT,
  created_by TEXT REFERENCES "user"(id) ON DELETE SET NULL, updated_by TEXT REFERENCES "user"(id) ON DELETE SET NULL,
  deleted_at TEXT, deleted_by TEXT REFERENCES "user"(id) ON DELETE SET NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX ix_row_board_parent ON "row"(board_id, parent_row_id);
CREATE INDEX ix_row_live_board_order ON "row"(board_id, group_id, position, number) WHERE deleted_at IS NULL;
CREATE INDEX ix_row_trashed ON "row"(deleted_at) WHERE deleted_at IS NOT NULL;
CREATE INDEX ix_row_group_id ON "row"(group_id);
CREATE INDEX ix_row_parent_row_id ON "row"(parent_row_id);
CREATE INDEX ix_row_created_by ON "row"(created_by);
CREATE INDEX ix_row_updated_by ON "row"(updated_by);
CREATE TABLE row_link (
  id TEXT PRIMARY KEY, field_id TEXT NOT NULL REFERENCES field(id) ON DELETE CASCADE,
  source_row_id TEXT NOT NULL REFERENCES "row"(id) ON DELETE CASCADE, target_row_id TEXT NOT NULL REFERENCES "row"(id) ON DELETE CASCADE,
  position REAL NOT NULL DEFAULT 0, created_at TEXT NOT NULL, UNIQUE (field_id, source_row_id, target_row_id)
);
CREATE INDEX ix_row_link_source ON row_link(source_row_id);
CREATE INDEX ix_row_link_target ON row_link(target_row_id);
CREATE INDEX ix_row_link_field_target ON row_link(field_id, target_row_id);
CREATE TABLE row_activity (
  id INTEGER PRIMARY KEY AUTOINCREMENT, row_id TEXT NOT NULL REFERENCES "row"(id) ON DELETE CASCADE, board_id TEXT NOT NULL,
  actor_type TEXT NOT NULL, actor_id TEXT, actor_label TEXT, action TEXT NOT NULL, field_id TEXT, field_name TEXT,
  old_value TEXT, new_value TEXT, old_text TEXT, new_text TEXT, meta TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL
);
CREATE INDEX ix_row_activity_row_created ON row_activity(row_id, created_at);
CREATE INDEX ix_row_activity_created_at ON row_activity(created_at);
CREATE INDEX ix_row_activity_board_id ON row_activity(board_id);
CREATE TABLE row_comment (
  id TEXT PRIMARY KEY, row_id TEXT NOT NULL REFERENCES "row"(id) ON DELETE CASCADE,
  parent_id TEXT REFERENCES row_comment(id) ON DELETE CASCADE, author_id TEXT REFERENCES "user"(id) ON DELETE SET NULL,
  author_label TEXT, body TEXT NOT NULL, deleted_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX ix_row_comment_row_id ON row_comment(row_id);
CREATE INDEX ix_row_comment_parent_id ON row_comment(parent_id);
CREATE INDEX ix_row_comment_author_id ON row_comment(author_id);

-- Pages
CREATE TABLE notebook (
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspace(id) ON DELETE CASCADE, name TEXT NOT NULL, color TEXT,
  body TEXT NOT NULL DEFAULT '', version INTEGER NOT NULL DEFAULT 1, file_ids TEXT NOT NULL DEFAULT '[]',
  position REAL NOT NULL DEFAULT 0, folder_id TEXT REFERENCES board_folder(id) ON DELETE SET NULL,
  visibility TEXT NOT NULL DEFAULT 'workspace', own_visibility INTEGER NOT NULL DEFAULT 0,
  created_by TEXT REFERENCES "user"(id) ON DELETE SET NULL, updated_by TEXT REFERENCES "user"(id) ON DELETE SET NULL,
  deleted_at TEXT, deleted_by TEXT REFERENCES "user"(id) ON DELETE SET NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX ix_notebook_workspace_id ON notebook(workspace_id);
CREATE INDEX ix_notebook_folder_id ON notebook(folder_id);
CREATE TABLE pane (
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspace(id) ON DELETE CASCADE, name TEXT NOT NULL, color TEXT,
  widgets TEXT NOT NULL DEFAULT '[]', tabs TEXT NOT NULL DEFAULT '[]', layout_locked INTEGER NOT NULL DEFAULT 0,
  fill_height INTEGER NOT NULL DEFAULT 0, position REAL NOT NULL DEFAULT 0,
  folder_id TEXT REFERENCES board_folder(id) ON DELETE SET NULL, visibility TEXT NOT NULL DEFAULT 'workspace',
  own_visibility INTEGER NOT NULL DEFAULT 0, created_by TEXT REFERENCES "user"(id) ON DELETE SET NULL,
  updated_by TEXT REFERENCES "user"(id) ON DELETE SET NULL, deleted_at TEXT,
  deleted_by TEXT REFERENCES "user"(id) ON DELETE SET NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX ix_pane_workspace_id ON pane(workspace_id);
CREATE INDEX ix_pane_folder_id ON pane(folder_id);
CREATE TABLE public_link (
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspace(id) ON DELETE CASCADE, token TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL, board_id TEXT REFERENCES board(id) ON DELETE CASCADE, view_id TEXT REFERENCES board_view(id) ON DELETE CASCADE,
  pane_id TEXT REFERENCES pane(id) ON DELETE CASCADE, notebook_id TEXT REFERENCES notebook(id) ON DELETE CASCADE,
  label TEXT, password_hash TEXT, form TEXT, created_by TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX ix_public_link_workspace_id ON public_link(workspace_id);
CREATE INDEX ix_public_link_board_id ON public_link(board_id);
CREATE INDEX ix_public_link_view_id ON public_link(view_id);
CREATE INDEX ix_public_link_pane_id ON public_link(pane_id);
CREATE INDEX ix_public_link_notebook_id ON public_link(notebook_id);
CREATE INDEX ix_public_link_created_by ON public_link(created_by);

-- Files
CREATE TABLE stored_file (
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspace(id) ON DELETE CASCADE, storage_key TEXT NOT NULL UNIQUE,
  filename TEXT NOT NULL, content_type TEXT NOT NULL, size INTEGER NOT NULL,
  uploaded_by TEXT REFERENCES "user"(id) ON DELETE SET NULL, unreferenced_since TEXT, needs_check INTEGER NOT NULL DEFAULT 1,
  preview TEXT, remote TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX ix_stored_file_workspace_id ON stored_file(workspace_id);
CREATE INDEX ix_stored_file_uploaded_by ON stored_file(uploaded_by);
CREATE INDEX ix_stored_file_to_check ON stored_file(id) WHERE needs_check = 1 OR unreferenced_since IS NOT NULL;
CREATE INDEX ix_stored_file_to_preview ON stored_file(created_at) WHERE preview IS NULL;

-- Automations and hooks
CREATE TABLE automation (
  id TEXT PRIMARY KEY, board_id TEXT NOT NULL REFERENCES board(id) ON DELETE CASCADE, name TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1, "trigger" TEXT NOT NULL DEFAULT '{}', conditions TEXT NOT NULL DEFAULT '[]',
  actions TEXT NOT NULL DEFAULT '[]', created_by TEXT REFERENCES "user"(id) ON DELETE SET NULL,
  run_count INTEGER NOT NULL DEFAULT 0, last_run_at TEXT, next_run_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX ix_automation_board_id ON automation(board_id);
CREATE INDEX ix_automation_next_run ON automation(next_run_at) WHERE next_run_at IS NOT NULL;
CREATE TABLE automation_run (
  id INTEGER PRIMARY KEY AUTOINCREMENT, automation_id TEXT NOT NULL REFERENCES automation(id) ON DELETE CASCADE,
  event_id TEXT, row_id TEXT, event TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'running', log TEXT NOT NULL DEFAULT '[]',
  error TEXT, started_at TEXT NOT NULL, finished_at TEXT, UNIQUE (automation_id, event_id)
);
CREATE INDEX ix_automation_run_started_at ON automation_run(started_at);
CREATE TABLE webhook_subscription (
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspace(id) ON DELETE CASCADE,
  board_id TEXT REFERENCES board(id) ON DELETE CASCADE, name TEXT NOT NULL, url TEXT NOT NULL, events TEXT NOT NULL DEFAULT '[]',
  secret TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, created_by TEXT REFERENCES "user"(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX ix_webhook_subscription_workspace_board ON webhook_subscription(workspace_id, board_id);
CREATE TABLE webhook_delivery (
  id INTEGER PRIMARY KEY AUTOINCREMENT, subscription_id TEXT REFERENCES webhook_subscription(id) ON DELETE CASCADE,
  automation_id TEXT REFERENCES automation(id) ON DELETE CASCADE, event TEXT NOT NULL, url TEXT NOT NULL, request_body TEXT,
  status TEXT NOT NULL DEFAULT 'pending', response_status INTEGER, response_body TEXT, attempts INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL, delivered_at TEXT
);
CREATE INDEX ix_webhook_delivery_subscription_id ON webhook_delivery(subscription_id);
CREATE INDEX ix_webhook_delivery_automation_id ON webhook_delivery(automation_id);
CREATE INDEX ix_webhook_delivery_created_at ON webhook_delivery(created_at);
CREATE TABLE inbound_hook (
  id TEXT PRIMARY KEY, board_id TEXT NOT NULL REFERENCES board(id) ON DELETE CASCADE, name TEXT NOT NULL,
  token TEXT NOT NULL UNIQUE, mode TEXT NOT NULL DEFAULT 'create', config TEXT NOT NULL DEFAULT '{}',
  enabled INTEGER NOT NULL DEFAULT 1, created_by TEXT REFERENCES "user"(id) ON DELETE SET NULL, last_used_at TEXT,
  created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX ix_inbound_hook_board_id ON inbound_hook(board_id);

-- Notifications
CREATE TABLE notification (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  workspace_id TEXT NOT NULL REFERENCES workspace(id) ON DELETE CASCADE, row_id TEXT REFERENCES "row"(id) ON DELETE CASCADE,
  notebook_id TEXT REFERENCES notebook(id) ON DELETE CASCADE, comment_id TEXT REFERENCES row_comment(id) ON DELETE SET NULL,
  kind TEXT NOT NULL, actor_id TEXT REFERENCES "user"(id) ON DELETE SET NULL, actor_label TEXT, excerpt TEXT,
  created_at TEXT NOT NULL, read_at TEXT
);
CREATE INDEX ix_notification_user_created ON notification(user_id, created_at DESC);
CREATE INDEX ix_notification_unread ON notification(user_id) WHERE read_at IS NULL;
CREATE INDEX ix_notification_workspace_id ON notification(workspace_id);
CREATE INDEX ix_notification_row_id ON notification(row_id);
CREATE INDEX ix_notification_notebook_id ON notification(notebook_id);

-- Integrations
CREATE TABLE integration_connection (
  id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspace(id) ON DELETE CASCADE, provider TEXT NOT NULL,
  name TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', credentials TEXT NOT NULL DEFAULT '', tokens TEXT NOT NULL DEFAULT '',
  account_id TEXT, account_name TEXT, settings TEXT NOT NULL DEFAULT '{}', cursor TEXT NOT NULL DEFAULT '{}', oauth_nonce TEXT,
  webhook_token TEXT NOT NULL UNIQUE, last_sync_at TEXT, next_sync_at TEXT, last_error TEXT,
  created_by TEXT REFERENCES "user"(id) ON DELETE SET NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX ix_integration_connection_workspace_id ON integration_connection(workspace_id);
CREATE INDEX ix_integration_connection_due ON integration_connection(next_sync_at) WHERE status = 'connected';
CREATE TABLE external_record (
  id INTEGER PRIMARY KEY AUTOINCREMENT, connection_id TEXT NOT NULL REFERENCES integration_connection(id) ON DELETE CASCADE,
  entity TEXT NOT NULL, external_id TEXT NOT NULL, display TEXT NOT NULL DEFAULT '', status TEXT, fields TEXT NOT NULL DEFAULT '{}',
  version TEXT, deleted INTEGER NOT NULL DEFAULT 0, fetched_at TEXT NOT NULL,
  CONSTRAINT uq_external_record_key UNIQUE (connection_id, entity, external_id)
);
CREATE INDEX ix_external_record_fetched_at ON external_record(fetched_at);

-- System
CREATE TABLE job (
  id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, payload TEXT NOT NULL DEFAULT '{}', row_id TEXT, ref TEXT,
  status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL DEFAULT 5,
  run_at TEXT NOT NULL, locked_at TEXT, last_error TEXT, created_at TEXT NOT NULL, finished_at TEXT
);
CREATE INDEX ix_job_pending ON job(run_at, id) WHERE status = 'pending';
CREATE INDEX ix_job_running ON job(locked_at) WHERE status = 'running';
CREATE INDEX ix_job_row_unfinished ON job(row_id, id) WHERE kind = 'run_automations' AND status IN ('pending', 'running');
CREATE INDEX ix_job_ref_unfinished ON job(kind, ref) WHERE ref IS NOT NULL AND status IN ('pending', 'running');
CREATE INDEX ix_job_finished ON job(finished_at) WHERE finished_at IS NOT NULL;
`,
  },
  {
    // Files uploaded while the Worker had no Images binding were all marked "none". Draw again those it can now draw
    // (previews/index.ts `resizable`): pictures and Office files, in the bucket, up to 20 MB.
    version: 2,
    name: "redraw_previews",
    sql: `
UPDATE stored_file SET preview = NULL
 WHERE preview = 'none' AND remote IS NULL AND size <= 20971520 AND (lower(filename) LIKE '%.png' OR lower(filename) LIKE '%.jpg' OR lower(filename) LIKE '%.jpeg' OR lower(filename) LIKE '%.gif' OR lower(filename) LIKE '%.webp' OR lower(filename) LIKE '%.avif' OR lower(filename) LIKE '%.heic' OR lower(filename) LIKE '%.heif' OR lower(filename) LIKE '%.tif' OR lower(filename) LIKE '%.tiff' OR lower(filename) LIKE '%.docx' OR lower(filename) LIKE '%.xlsx' OR lower(filename) LIKE '%.xlsm' OR lower(filename) LIKE '%.pptx' OR lower(filename) LIKE '%.odt' OR lower(filename) LIKE '%.ods' OR lower(filename) LIKE '%.odp' OR lower(filename) LIKE '%.pages' OR lower(filename) LIKE '%.numbers' OR lower(filename) LIKE '%.key');
INSERT INTO job (kind, payload, status, max_attempts, run_at, created_at)
SELECT 'draw_previews', '{}', 'pending', 1, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
 WHERE EXISTS (SELECT 1 FROM stored_file WHERE preview IS NULL)
   AND NOT EXISTS (SELECT 1 FROM job WHERE kind = 'draw_previews' AND status = 'pending');
`,
  },
  {
    // PDFs' first pages are drawn by the browser that first shows them (previews/index.ts `browserDrawn`): those marked
    // "none" before that wait for one now.
    version: 3,
    name: "browser_pdf_previews",
    sql: `
UPDATE stored_file SET preview = 'client'
 WHERE preview = 'none' AND remote IS NULL AND size <= 52428800
   AND (lower(filename) LIKE '%.pdf' OR content_type = 'application/pdf');
`,
  },
  {
    // Values rows keep for SQL row queries (services/computed.ts): `computed` holds computed columns' values and counts
    // only when `computed_cv` is its board's `computed_version`; `search_text` holds every column's text. Triggers note
    // what each write touches, whatever wrote it: rows whose values may have changed (`row_dirty`, recomputed with
    // what shows them after the request) and boards whose columns changed (`board_dirty`, recomputed in the background).
    version: 4,
    name: "kept_row_values",
    sql: `
ALTER TABLE "row" ADD COLUMN computed_cv INTEGER;
CREATE TABLE row_dirty (row_id TEXT PRIMARY KEY);
CREATE TABLE board_dirty (board_id TEXT PRIMARY KEY);
CREATE TRIGGER tr_row_dirty_insert AFTER INSERT ON "row"
  WHEN (SELECT 1 FROM _meta WHERE key = 'kept_values_quiet') IS NULL BEGIN
  INSERT OR IGNORE INTO row_dirty (row_id) VALUES (NEW.id);
END;
CREATE TRIGGER tr_row_dirty_update AFTER UPDATE OF data, title, group_id, parent_row_id, board_id, deleted_at ON "row"
  WHEN (SELECT 1 FROM _meta WHERE key = 'kept_values_quiet') IS NULL BEGIN
  INSERT OR IGNORE INTO row_dirty (row_id) VALUES (NEW.id);
  INSERT OR IGNORE INTO row_dirty (row_id) SELECT OLD.parent_row_id WHERE OLD.parent_row_id IS NOT NULL AND OLD.parent_row_id IS NOT NEW.parent_row_id;
END;
CREATE TRIGGER tr_row_dirty_delete AFTER DELETE ON "row"
  WHEN (SELECT 1 FROM _meta WHERE key = 'kept_values_quiet') IS NULL BEGIN
  INSERT OR IGNORE INTO row_dirty (row_id) SELECT OLD.parent_row_id WHERE OLD.parent_row_id IS NOT NULL;
END;
CREATE TRIGGER tr_link_dirty_insert AFTER INSERT ON row_link
  WHEN (SELECT 1 FROM _meta WHERE key = 'kept_values_quiet') IS NULL BEGIN
  INSERT OR IGNORE INTO row_dirty (row_id) VALUES (NEW.source_row_id), (NEW.target_row_id);
END;
CREATE TRIGGER tr_link_dirty_update AFTER UPDATE ON row_link
  WHEN (SELECT 1 FROM _meta WHERE key = 'kept_values_quiet') IS NULL BEGIN
  INSERT OR IGNORE INTO row_dirty (row_id) VALUES (OLD.source_row_id), (OLD.target_row_id), (NEW.source_row_id), (NEW.target_row_id);
END;
CREATE TRIGGER tr_link_dirty_delete AFTER DELETE ON row_link
  WHEN (SELECT 1 FROM _meta WHERE key = 'kept_values_quiet') IS NULL BEGIN
  INSERT OR IGNORE INTO row_dirty (row_id) VALUES (OLD.source_row_id), (OLD.target_row_id);
END;
CREATE TRIGGER tr_field_dirty_insert AFTER INSERT ON field
  WHEN (SELECT 1 FROM _meta WHERE key = 'kept_values_quiet') IS NULL BEGIN
  INSERT OR IGNORE INTO board_dirty (board_id) VALUES (NEW.board_id);
END;
CREATE TRIGGER tr_field_dirty_update AFTER UPDATE OF type, config, is_primary, board_id ON field
  WHEN (SELECT 1 FROM _meta WHERE key = 'kept_values_quiet') IS NULL BEGIN
  INSERT OR IGNORE INTO board_dirty (board_id) VALUES (OLD.board_id), (NEW.board_id);
END;
CREATE TRIGGER tr_field_dirty_delete AFTER DELETE ON field
  WHEN (SELECT 1 FROM _meta WHERE key = 'kept_values_quiet') IS NULL BEGIN
  INSERT OR IGNORE INTO board_dirty (board_id) VALUES (OLD.board_id);
END;
`,
  },
  {
    // Indexes for three statements that read every row of a board. Indexes only: no table, no trigger, no data change.
    // - ix_row_live_board_cv: "does the board hold a live row of another version?" (services/computed.ts `ready` and
    //   `backfill`) seeks the versions below and above the board's, and the count of a board's live rows
    //   (services/rows.ts `ensureRoom`) reads these short entries and not the rows.
    // - ix_row_board_parent_position: the last position among a board's items or a parent's subitems
    //   (services/positions.ts `nextPosition`) is one seek.
    version: 5,
    name: "row_indexes",
    sql: `
CREATE INDEX ix_row_live_board_cv ON "row"(board_id, computed_cv) WHERE deleted_at IS NULL;
CREATE INDEX ix_row_board_parent_position ON "row"(board_id, parent_row_id, position);
`,
  },
  {
    // - audit_event: what people and the system did to accounts, workspaces, pages, integrations and settings
    //   (services/audit.ts). Item edits are in row_activity. No foreign key: a deleted workspace or user keeps its
    //   history, and a channel move loads the table as it is.
    // - The stored retention limits held every limit, also those nobody set (the settings were stored merged with the
    //   defaults). The trash and the unattached files now follow the plan while they have no limit of their own
    //   (services/instance.ts `effectiveRetention`), so their old default, 30 days, is taken out of the stored limits.
    version: 6,
    name: "audit_and_plan_retention",
    sql: `
CREATE TABLE audit_event (
  id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL,
  actor_type TEXT NOT NULL, actor_id TEXT, actor_label TEXT,
  workspace_id TEXT, action TEXT NOT NULL,
  target_kind TEXT, target_id TEXT, target_label TEXT,
  detail TEXT NOT NULL DEFAULT '{}'
);
CREATE INDEX ix_audit_event_at ON audit_event(at);
CREATE INDEX ix_audit_event_workspace ON audit_event(workspace_id, id);
UPDATE instance_setting SET value = json_remove(value, '$.trash')
  WHERE key = 'retention' AND json_valid(value) AND json_extract(value, '$.trash.days') = 30;
UPDATE instance_setting SET value = json_remove(value, '$.orphaned_files')
  WHERE key = 'retention' AND json_valid(value) AND json_extract(value, '$.orphaned_files.days') = 30;
`,
  },
  {
    // Indexes that cost a billed row write on every insert and that no query needs. Indexes only: no data change.
    // - ix_row_activity_board_id: no statement reads row history by board.
    // - ix_row_board_parent: ix_row_board_parent_position starts with the same two columns.
    // - ix_row_created_by, ix_row_updated_by: only the deletion of a user reads them (services/accounts.ts), and that
    //   already scans the table for `deleted_by`.
    version: 7,
    name: "drop_unused_indexes",
    sql: `
DROP INDEX IF EXISTS ix_row_activity_board_id;
DROP INDEX IF EXISTS ix_row_board_parent;
DROP INDEX IF EXISTS ix_row_created_by;
DROP INDEX IF EXISTS ix_row_updated_by;
`,
  },
  {
    // What the sync still owes a cached record (integrations/records.ts): bit 1, the change feed has not reported it
    // yet (a picker, a step or a related read cached it first); bit 2, its name changed outside the feed.
    version: 8,
    name: "external_record_pending",
    sql: `
ALTER TABLE external_record ADD COLUMN pending INTEGER NOT NULL DEFAULT 0;
`,
  },
  {
    // The board cache (src/boardCache/): a copy of a big board's rows in R2 or S3, and the rows that changed after it.
    // - board_cache: one row per board with a copy. `object_key` is NULL while the first copy is made: the row is there
    //   from the start of the build, so the triggers log every change from then on. `seq`: the board's change number
    //   when the copy read the rows. `computed_version` and `shape` (the columns): the board's version and columns then.
    //   `build_id`: the build that runs now, which may store its copy only while the row still names it. `queued_at`:
    //   when a build was last queued (at most one in `limits.rebuildGapMs`).
    // - board_change: each row of such a board that changed after its copy, with the latest change number of the board.
    //   The next number of a board is one more than both its highest entry and its copy's `seq`: it only grows, also
    //   after a build deletes the old entries, and it needs no counter row (one billed row write less per change).
    // - Triggers write board_change only for a board that has a board_cache row (`FROM board_cache c WHERE c.board_id =
    //   …`), so a board without a copy pays one index lookup per write. They log what a row's answer in `rows/query`
    //   shows: the row's own columns, its kept values (settle rewrites `computed` after a link or a linked row changes),
    //   its comment count and its subitem count. Updates of `computed_cv` or `search_text` alone log nothing. A group
    //   deleted logs its rows before the foreign key empties their group (also where foreign keys are off).
    version: 9,
    name: "board_cache",
    sql: `
CREATE TABLE board_cache (
  board_id TEXT PRIMARY KEY REFERENCES board(id) ON DELETE CASCADE,
  object_key TEXT,
  seq INTEGER NOT NULL DEFAULT 0,
  computed_version INTEGER,
  shape TEXT,
  row_count INTEGER NOT NULL DEFAULT 0,
  built_at TEXT,
  build_id TEXT,
  queued_at TEXT
);
CREATE TABLE board_change (
  board_id TEXT NOT NULL,
  row_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  PRIMARY KEY (board_id, row_id)
);
CREATE INDEX ix_board_change_seq ON board_change(board_id, seq);
CREATE TRIGGER tr_board_change_row_insert AFTER INSERT ON "row" BEGIN
  INSERT INTO board_change (board_id, row_id, seq)
    SELECT c.board_id, NEW.id, max(c.seq, coalesce((SELECT max(x.seq) FROM board_change x WHERE x.board_id = c.board_id), 0)) + 1
    FROM board_cache c WHERE c.board_id = NEW.board_id
    ON CONFLICT (board_id, row_id) DO UPDATE SET seq = excluded.seq;
  INSERT INTO board_change (board_id, row_id, seq)
    SELECT c.board_id, NEW.parent_row_id, max(c.seq, coalesce((SELECT max(x.seq) FROM board_change x WHERE x.board_id = c.board_id), 0)) + 1
    FROM board_cache c WHERE c.board_id = (SELECT p.board_id FROM "row" p WHERE p.id = NEW.parent_row_id)
    ON CONFLICT (board_id, row_id) DO UPDATE SET seq = excluded.seq;
END;
CREATE TRIGGER tr_board_change_row_update AFTER UPDATE OF number, board_id, group_id, parent_row_id, position, data, computed,
  created_at, updated_at, created_by, updated_by, deleted_at ON "row" BEGIN
  INSERT INTO board_change (board_id, row_id, seq)
    SELECT c.board_id, NEW.id, max(c.seq, coalesce((SELECT max(x.seq) FROM board_change x WHERE x.board_id = c.board_id), 0)) + 1
    FROM board_cache c WHERE c.board_id = NEW.board_id
    ON CONFLICT (board_id, row_id) DO UPDATE SET seq = excluded.seq;
  INSERT INTO board_change (board_id, row_id, seq)
    SELECT c.board_id, OLD.id, max(c.seq, coalesce((SELECT max(x.seq) FROM board_change x WHERE x.board_id = c.board_id), 0)) + 1
    FROM board_cache c WHERE c.board_id = OLD.board_id AND OLD.board_id IS NOT NEW.board_id
    ON CONFLICT (board_id, row_id) DO UPDATE SET seq = excluded.seq;
  INSERT INTO board_change (board_id, row_id, seq)
    SELECT c.board_id, NEW.parent_row_id, max(c.seq, coalesce((SELECT max(x.seq) FROM board_change x WHERE x.board_id = c.board_id), 0)) + 1
    FROM board_cache c WHERE c.board_id = (SELECT p.board_id FROM "row" p WHERE p.id = NEW.parent_row_id)
      AND (OLD.parent_row_id IS NOT NEW.parent_row_id OR OLD.deleted_at IS NOT NEW.deleted_at OR OLD.board_id IS NOT NEW.board_id)
    ON CONFLICT (board_id, row_id) DO UPDATE SET seq = excluded.seq;
  INSERT INTO board_change (board_id, row_id, seq)
    SELECT c.board_id, OLD.parent_row_id, max(c.seq, coalesce((SELECT max(x.seq) FROM board_change x WHERE x.board_id = c.board_id), 0)) + 1
    FROM board_cache c WHERE c.board_id = (SELECT p.board_id FROM "row" p WHERE p.id = OLD.parent_row_id)
      AND (OLD.parent_row_id IS NOT NEW.parent_row_id OR OLD.board_id IS NOT NEW.board_id)
    ON CONFLICT (board_id, row_id) DO UPDATE SET seq = excluded.seq;
END;
CREATE TRIGGER tr_board_change_row_delete AFTER DELETE ON "row" BEGIN
  INSERT INTO board_change (board_id, row_id, seq)
    SELECT c.board_id, OLD.id, max(c.seq, coalesce((SELECT max(x.seq) FROM board_change x WHERE x.board_id = c.board_id), 0)) + 1
    FROM board_cache c WHERE c.board_id = OLD.board_id
    ON CONFLICT (board_id, row_id) DO UPDATE SET seq = excluded.seq;
  INSERT INTO board_change (board_id, row_id, seq)
    SELECT c.board_id, OLD.parent_row_id, max(c.seq, coalesce((SELECT max(x.seq) FROM board_change x WHERE x.board_id = c.board_id), 0)) + 1
    FROM board_cache c WHERE c.board_id = (SELECT p.board_id FROM "row" p WHERE p.id = OLD.parent_row_id)
    ON CONFLICT (board_id, row_id) DO UPDATE SET seq = excluded.seq;
END;
CREATE TRIGGER tr_board_change_group_delete BEFORE DELETE ON board_group BEGIN
  INSERT INTO board_change (board_id, row_id, seq)
    SELECT c.board_id, r.id, max(c.seq, coalesce((SELECT max(x.seq) FROM board_change x WHERE x.board_id = c.board_id), 0)) + 1
    FROM board_cache c JOIN "row" r ON r.board_id = c.board_id AND r.group_id = OLD.id WHERE c.board_id = OLD.board_id
    ON CONFLICT (board_id, row_id) DO UPDATE SET seq = excluded.seq;
END;
CREATE TRIGGER tr_board_change_comment_insert AFTER INSERT ON row_comment BEGIN
  INSERT INTO board_change (board_id, row_id, seq)
    SELECT c.board_id, NEW.row_id, max(c.seq, coalesce((SELECT max(x.seq) FROM board_change x WHERE x.board_id = c.board_id), 0)) + 1
    FROM board_cache c WHERE c.board_id = (SELECT r.board_id FROM "row" r WHERE r.id = NEW.row_id)
    ON CONFLICT (board_id, row_id) DO UPDATE SET seq = excluded.seq;
END;
CREATE TRIGGER tr_board_change_comment_update AFTER UPDATE OF row_id, deleted_at ON row_comment BEGIN
  INSERT INTO board_change (board_id, row_id, seq)
    SELECT c.board_id, NEW.row_id, max(c.seq, coalesce((SELECT max(x.seq) FROM board_change x WHERE x.board_id = c.board_id), 0)) + 1
    FROM board_cache c WHERE c.board_id = (SELECT r.board_id FROM "row" r WHERE r.id = NEW.row_id)
    ON CONFLICT (board_id, row_id) DO UPDATE SET seq = excluded.seq;
  INSERT INTO board_change (board_id, row_id, seq)
    SELECT c.board_id, OLD.row_id, max(c.seq, coalesce((SELECT max(x.seq) FROM board_change x WHERE x.board_id = c.board_id), 0)) + 1
    FROM board_cache c WHERE c.board_id = (SELECT r.board_id FROM "row" r WHERE r.id = OLD.row_id) AND OLD.row_id IS NOT NEW.row_id
    ON CONFLICT (board_id, row_id) DO UPDATE SET seq = excluded.seq;
END;
CREATE TRIGGER tr_board_change_comment_delete AFTER DELETE ON row_comment BEGIN
  INSERT INTO board_change (board_id, row_id, seq)
    SELECT c.board_id, OLD.row_id, max(c.seq, coalesce((SELECT max(x.seq) FROM board_change x WHERE x.board_id = c.board_id), 0)) + 1
    FROM board_cache c WHERE c.board_id = (SELECT r.board_id FROM "row" r WHERE r.id = OLD.row_id)
    ON CONFLICT (board_id, row_id) DO UPDATE SET seq = excluded.seq;
END;
`,
  },
  {
    // Version numbers for data that two objects of one customer hold (the hosted edition, src/saas/cells/): the owner
    // of the data counts its changes, and the object with the copy reads the copy again when the number is new.
    // - `v:account` counts changes of accounts and settings (user, user_setting, instance_setting).
    // - `v:members` counts changes of a workspace's own row, its members and their access.
    // Triggers only: no table and no data change. A trigger adds 1 to a `_meta` row that exists. An object without
    // the row (every self-hosted server, and every customer with one object) writes nothing.
    version: 10,
    name: "copy_versions",
    sql: versionTriggers("v:account", ["user", "user_setting", "instance_setting"]) +
      versionTriggers("v:members", ["workspace_member", "member_access"]) +
      `CREATE TRIGGER tr_version_workspace_update AFTER UPDATE OF name, image, link_previews ON workspace BEGIN
  ${bump("v:members")}
END;
`,
  },
  {
    // Two-step verification and passkeys (Better Auth's twoFactor and passkey plugins, src/auth/auth.ts). The tables
    // and columns keep the plugins' camelCase names, as the other Better Auth tables do.
    // - user.twoFactorEnabled: the person turned on an authenticator app (TOTP). Not a secret: a cell's copy of the
    //   accounts holds it too.
    // - twoFactor: the person's TOTP secret and backup codes, both encrypted with the customer's secret, and the count
    //   of failed codes. Only the object that holds the sessions has rows (a customer's home, src/saas/cells/account.ts).
    // - passkey: the person's passkeys (WebAuthn public keys). Bound to the address of the organization (the relying
    //   party id is its host name).
    // Both reference "user", an earlier table, so a channel move loads them after it. Deleting a person deletes both.
    version: 11,
    name: "two_step_and_passkeys",
    sql: `
ALTER TABLE "user" ADD COLUMN twoFactorEnabled INTEGER DEFAULT 0;
CREATE TABLE twoFactor (
  id TEXT PRIMARY KEY, secret TEXT NOT NULL, backupCodes TEXT NOT NULL,
  userId TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  verified INTEGER DEFAULT 1, failedVerificationCount INTEGER DEFAULT 0, lockedUntil TEXT
);
CREATE INDEX ix_twoFactor_userId ON twoFactor(userId);
CREATE TABLE passkey (
  id TEXT PRIMARY KEY, name TEXT, publicKey TEXT NOT NULL,
  userId TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  credentialID TEXT NOT NULL, counter INTEGER NOT NULL, deviceType TEXT NOT NULL, backedUp INTEGER NOT NULL,
  transports TEXT, createdAt TEXT, aaguid TEXT
);
CREATE INDEX ix_passkey_userId ON passkey(userId);
CREATE UNIQUE INDEX ix_passkey_credentialID ON passkey(credentialID);
`,
  },
  {
    // People linked to their account in a service (github-integration-plan.md, section 4.12): a person proved once that
    // a GitHub account is theirs, so steps can assign them. No token is kept: the link holds only the account's id and
    // login. One link per person and service, and one person per account of a service.
    // - `external_id`: the account's id in the service (GitHub's user id, as text). `login`: its name there, when known.
    // It references "user", an earlier table, so a channel move loads it after it. Deleting a person deletes the link.
    // The home of a customer with cells owns it and copies it to each cell with the accounts (src/saas/cells/account.ts),
    // so it counts as account data: its writes add 1 to `v:account`.
    version: 12,
    name: "integration_identity",
    sql: `
CREATE TABLE integration_identity (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  external_id TEXT NOT NULL,
  login TEXT,
  linked_at TEXT NOT NULL
);
CREATE UNIQUE INDEX ux_integration_identity_account ON integration_identity(provider, external_id);
CREATE UNIQUE INDEX ux_integration_identity_user ON integration_identity(user_id, provider);
` + versionTriggers("v:account", ["integration_identity"]) +
      // A sign-in account of GitHub (Better Auth's "account" row) counts as a link too: a cell gets it with the accounts.
      `CREATE TRIGGER tr_version_account_github_insert AFTER INSERT ON account WHEN NEW.providerId = 'github' BEGIN
  ${bump("v:account")}
END;
CREATE TRIGGER tr_version_account_github_delete AFTER DELETE ON account WHEN OLD.providerId = 'github' BEGIN
  ${bump("v:account")}
END;
`,
  },
  {
    // A move of a row (a drag) writes only `position`, `updated_at` and `updated_by`, so `tr_row_dirty_update` does not
    // note it. A formula or a Reference that reads "Modified by" then kept the person before the move. This trigger
    // notes the row when the person changes. "Last modified" is volatile and needs no note.
    version: 13,
    name: "row_dirty_updated_by",
    sql: `
CREATE TRIGGER tr_row_dirty_updated_by AFTER UPDATE OF updated_by ON "row"
  WHEN OLD.updated_by IS NOT NEW.updated_by AND (SELECT 1 FROM _meta WHERE key = 'kept_values_quiet') IS NULL BEGIN
  INSERT OR IGNORE INTO row_dirty (row_id) VALUES (NEW.id);
END;
`,
  },
  {
    // The alarm after each write asks for an enabled schedule without a time (src/automations/schedule.ts `nextDue`).
    // Without this index that question reads and parses the trigger of every automation. Every automation that is not a
    // schedule has no time, so the index holds only enabled automations without a time, by their trigger type. The
    // query must use the same expression text.
    version: 14,
    name: "automation_unscheduled_index",
    sql: `
CREATE INDEX ix_automation_unscheduled ON automation(json_extract("trigger", '$.type')) WHERE enabled = 1 AND next_run_at IS NULL;
`,
  },
  {
    // The bytes of this object's files, kept in `_meta` (`usage:storage`), so a storage check reads one row and does not
    // sum every file row (services/entitlements.ts `storageBytes`). The triggers change the counter only when its row
    // exists: a load (a channel move, a server restore) deletes `_meta` first and brings the source's counter with it.
    // `storageBytes` counts again when the row is missing, and the daily usage report corrects it.
    version: 15,
    name: "storage_counter",
    sql: `
INSERT INTO _meta (key, value) SELECT 'usage:storage', CAST(coalesce(sum(size), 0) AS TEXT) FROM stored_file
  WHERE true ON CONFLICT(key) DO UPDATE SET value = excluded.value;
CREATE TRIGGER tr_storage_insert AFTER INSERT ON stored_file BEGIN
  ${addTo("usage:storage", "NEW.size")}
END;
CREATE TRIGGER tr_storage_delete AFTER DELETE ON stored_file BEGIN
  ${addTo("usage:storage", "-OLD.size")}
END;
CREATE TRIGGER tr_storage_update AFTER UPDATE OF size ON stored_file WHEN OLD.size IS NOT NEW.size BEGIN
  ${addTo("usage:storage", "NEW.size - OLD.size")}
END;
`,
  },
  {
    // The orphan sweep of files (services/retention.ts) checks the files of a big workspace in slices. A file in such a
    // check has `needs_check = 2`. This index finds them: the slices read them by workspace, and the next pass flags
    // again those of a sweep that stopped.
    version: 16,
    name: "file_sweep_in_check",
    sql: `
CREATE INDEX ix_stored_file_in_check ON stored_file(workspace_id) WHERE needs_check = 2;
`,
  },
  {
    // Integration syncs: `last_hook_at` is the time of the last verified webhook of a connection (src/integrations/hooks.ts,
    // the platform's `requestIntegrationSync`): while webhooks arrive, polls are rarer (`Provider.webhooksLive`).
    // `integration_usage` counts a connection's requests, rate-limited answers, syncs and webhooks per UTC day
    // (src/integrations/usage.ts), for the connection's settings. The shortest poll interval is now 10 minutes and the
    // default 15: a stored 5 (the old default) becomes 15, another value under 10 becomes 10.
    version: 17,
    name: "integration_usage",
    sql: `
ALTER TABLE integration_connection ADD COLUMN last_hook_at TEXT;
CREATE TABLE integration_usage (
  connection_id TEXT NOT NULL REFERENCES integration_connection(id) ON DELETE CASCADE, day TEXT NOT NULL,
  requests INTEGER NOT NULL DEFAULT 0, limited INTEGER NOT NULL DEFAULT 0, syncs INTEGER NOT NULL DEFAULT 0,
  failed INTEGER NOT NULL DEFAULT 0, hooks INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (connection_id, day)
);
UPDATE integration_connection SET settings = json_set(settings, '$.poll_minutes',
    CASE WHEN json_extract(settings, '$.poll_minutes') = 5 THEN 15 ELSE 10 END)
  WHERE json_extract(settings, '$.poll_minutes') < 10;
`,
  },
  {
    // Product updates in the bell (src/services/updates.ts): one row for each person and entry of the server's
    // changelog. It belongs to no workspace, so it is not a `notification` row (that one needs a workspace). The unique
    // pair makes a second delivery of the same entry do nothing.
    version: 18,
    name: "update_notice",
    sql: `
CREATE TABLE update_notice (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES "user"(id) ON DELETE CASCADE, entry_id TEXT NOT NULL,
  title TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, read_at TEXT,
  UNIQUE (user_id, entry_id)
);
CREATE INDEX ix_update_notice_user_created ON update_notice(user_id, created_at DESC);
`,
  },
];

function addTo(key: string, amount: string): string {
  return `UPDATE _meta SET value = CAST(CAST(value AS INTEGER) + (${amount}) AS TEXT) WHERE key = '${key}';`;
}

function bump(key: string): string {
  return `UPDATE _meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = '${key}';`;
}

/** One trigger for each kind of write to each table. Each adds 1 to the `_meta` counter `key`, if that row exists. */
function versionTriggers(key: string, tables: string[]): string {
  return tables.flatMap((t) => ["INSERT", "UPDATE", "DELETE"].map((op) =>
    `CREATE TRIGGER tr_version_${t}_${op.toLowerCase()} AFTER ${op} ON "${t}" BEGIN\n  ${bump(key)}\nEND;\n`)).join("");
}

/** Columns that hold JSON text, per table: `decode` parses them and `encode` serializes them. */
export const JSON_COLUMNS: Record<string, readonly string[]> = {
  user_setting: ["email_notifications", "inapp_notifications", "appearance"],
  instance_setting: ["value"],
  member_access: ["view_ids"],
  user_dashboard: ["widgets", "tabs"],
  board: ["summary"],
  field: ["config"],
  board_view: ["config"],
  board_preset: ["values", "subitems"],
  row: ["data", "computed"],
  row_activity: ["old_value", "new_value", "meta"],
  audit_event: ["detail"],
  notebook: ["file_ids"],
  pane: ["widgets", "tabs"],
  public_link: ["form"],
  stored_file: ["remote"],
  automation: ["trigger", "conditions", "actions"],
  automation_run: ["log"],
  webhook_subscription: ["events"],
  inbound_hook: ["config"],
  integration_connection: ["settings", "cursor"],
  external_record: ["fields"],
  job: ["payload"],
};

/** Columns that hold booleans (INTEGER 0/1), per table. */
export const BOOL_COLUMNS: Record<string, readonly string[]> = {
  user: ["emailVerified", "twoFactorEnabled"],
  twoFactor: ["verified"],
  passkey: ["backedUp"],
  user_setting: ["superadmin", "onboarded"],
  api_key: ["read_only"],
  workspace: ["link_previews"],
  workspace_member: ["restricted"],
  user_dashboard: ["layout_locked", "fill_height"],
  invite: ["no_access"],
  board: ["own_visibility"],
  field: ["is_primary", "fit_width"],
  field_width: ["fit_width"],
  notebook: ["own_visibility"],
  pane: ["layout_locked", "fill_height", "own_visibility"],
  stored_file: ["needs_check"],
  automation: ["enabled"],
  webhook_subscription: ["enabled"],
  inbound_hook: ["enabled"],
  external_record: ["deleted"],
};
