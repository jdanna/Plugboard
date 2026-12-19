/** Row types of the tenant database (db/schema.ts), as `Db.decode` returns them: JSON columns parsed, booleans as
 *  booleans, timestamps as ISO strings. Names and meanings follow the original's SQLAlchemy models. */
export type Json = unknown;
export type JsonObject = Record<string, any>;

export interface User {
  id: string;
  name: string;
  email: string;
  emailVerified: boolean;
  image: string | null;
  createdAt: string;
  updatedAt: string;
  /** Two-step verification with an authenticator app is on (migration 11). Null in rows written before it. */
  twoFactorEnabled?: boolean | null;
}

export interface UserSetting {
  user_id: string;
  email_notifications: JsonObject;
  inapp_notifications: JsonObject;
  superadmin: boolean;
  onboarded: boolean;
  appearance: JsonObject;
  deactivated_at: string | null;
  deactivated_by: string | null;
  updated_at: string;
}

export interface ApiKey {
  id: string;
  user_id: string;
  name: string;
  prefix: string;
  key_hash: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
  read_only: boolean;
  workspace_id: string | null;
}

export interface Workspace {
  id: string;
  name: string;
  image: string | null;
  link_previews: boolean;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface WorkspaceMember {
  id: string;
  workspace_id: string;
  user_id: string;
  role: string;
  restricted: boolean;
  created_at: string;
  start_page_kind: string | null;
  start_page_id: string | null;
  /** Loaded with the member (the original's joined `grant_rows`). */
  grant_rows: MemberAccess[];
}

export interface MemberAccess {
  member_id: string;
  page_type: string;
  page_id: string;
  view_ids: string[] | null;
}

export interface Dashboard {
  id: string;
  user_id: string;
  workspace_id: string;
  widgets: JsonObject[];
  layout_locked: boolean;
  tabs: JsonObject[];
  fill_height: boolean;
  updated_at: string;
}

export interface Invite {
  id: string;
  workspace_id: string;
  email: string;
  role: string;
  no_access: boolean;
  token_hash: string;
  invited_by: string | null;
  expires_at: string;
  accepted_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface Folder {
  id: string;
  workspace_id: string;
  name: string;
  color: string | null;
  position: number;
  visibility: string;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface Board {
  id: string;
  workspace_id: string;
  name: string;
  description: string | null;
  color: string | null;
  icon: string | null;
  kind: string;
  parent_board_id: string | null;
  position: number;
  folder_id: string | null;
  created_by: string | null;
  deleted_at: string | null;
  deleted_by: string | null;
  default_view_id: string | null;
  summary: JsonObject | null;
  visibility: string;
  own_visibility: boolean;
  computed_version: number;
  created_at: string;
  updated_at: string;
}

export interface Field {
  id: string;
  board_id: string;
  name: string;
  type: string;
  config: JsonObject;
  description: string | null;
  position: number;
  width: number;
  is_primary: boolean;
  fit_width: boolean;
  header: string;
  icon: string | null;
  created_at: string;
  updated_at: string;
}

export interface Group {
  id: string;
  board_id: string;
  name: string;
  color: string | null;
  position: number;
  created_at: string;
  updated_at: string;
}

export interface View {
  id: string;
  board_id: string;
  name: string;
  type: string;
  config: JsonObject;
  position: number;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface BoardPreset {
  id: string;
  board_id: string;
  name: string;
  values: JsonObject;
  subitems: JsonObject[];
  position: number;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface Row {
  id: string;
  number: number;
  board_id: string;
  group_id: string | null;
  parent_row_id: string | null;
  position: number;
  data: JsonObject;
  title: string | null;
  computed?: JsonObject | null;
  search_text?: string | null;
  /** The board `computed_version` that `computed` was computed for (services/computed.ts). */
  computed_cv?: number | null;
  created_by: string | null;
  updated_by: string | null;
  deleted_at: string | null;
  deleted_by: string | null;
  created_at: string;
  updated_at: string;
}

/** Row columns but the derived ones (models/row.py READ_COLUMNS). */
export const ROW_COLUMNS =
  'id, number, board_id, group_id, parent_row_id, position, data, title, created_at, updated_at, created_by, updated_by, deleted_at, deleted_by';

export interface RowLink {
  id: string;
  field_id: string;
  source_row_id: string;
  target_row_id: string;
  position: number;
  created_at: string;
}

export interface Activity {
  id: number;
  row_id: string;
  board_id: string;
  actor_type: string;
  actor_id: string | null;
  actor_label: string | null;
  action: string;
  field_id: string | null;
  field_name: string | null;
  old_value: Json;
  new_value: Json;
  old_text: string | null;
  new_text: string | null;
  meta: JsonObject;
  created_at: string;
}

export interface Comment {
  id: string;
  row_id: string;
  parent_id: string | null;
  author_id: string | null;
  author_label: string | null;
  body: string;
  deleted_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface Notebook {
  id: string;
  workspace_id: string;
  name: string;
  color: string | null;
  body: string;
  version: number;
  file_ids: string[];
  position: number;
  folder_id: string | null;
  visibility: string;
  own_visibility: boolean;
  created_by: string | null;
  updated_by: string | null;
  deleted_at: string | null;
  deleted_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface Pane {
  id: string;
  workspace_id: string;
  name: string;
  color: string | null;
  widgets: JsonObject[];
  tabs: JsonObject[];
  layout_locked: boolean;
  fill_height: boolean;
  position: number;
  folder_id: string | null;
  visibility: string;
  own_visibility: boolean;
  created_by: string | null;
  updated_by: string | null;
  deleted_at: string | null;
  deleted_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface PublicLink {
  id: string;
  workspace_id: string;
  token: string;
  kind: string;
  board_id: string | null;
  view_id: string | null;
  pane_id: string | null;
  notebook_id: string | null;
  label: string | null;
  password_hash: string | null;
  form: JsonObject | null;
  created_by: string;
  created_at: string;
  updated_at: string;
}

export interface StoredFile {
  id: string;
  workspace_id: string;
  storage_key: string;
  filename: string;
  content_type: string;
  size: number;
  uploaded_by: string | null;
  unreferenced_since: string | null;
  needs_check: boolean;
  preview: string | null;
  remote: JsonObject | null;
  created_at: string;
  updated_at: string;
}

export interface Automation {
  id: string;
  board_id: string;
  name: string;
  enabled: boolean;
  trigger: JsonObject;
  conditions: JsonObject[];
  actions: JsonObject[];
  created_by: string | null;
  run_count: number;
  last_run_at: string | null;
  next_run_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface AutomationRun {
  id: number;
  automation_id: string;
  event_id: string | null;
  row_id: string | null;
  event: string;
  status: string;
  log: JsonObject[];
  error: string | null;
  started_at: string;
  finished_at: string | null;
}

export interface WebhookSubscription {
  id: string;
  workspace_id: string;
  board_id: string | null;
  name: string;
  url: string;
  events: string[];
  secret: string;
  enabled: boolean;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface WebhookDelivery {
  id: number;
  subscription_id: string | null;
  automation_id: string | null;
  event: string;
  url: string;
  request_body: string | null;
  status: string;
  response_status: number | null;
  response_body: string | null;
  attempts: number;
  created_at: string;
  delivered_at: string | null;
}

export interface InboundHook {
  id: string;
  board_id: string;
  name: string;
  token: string;
  mode: string;
  config: JsonObject;
  enabled: boolean;
  created_by: string | null;
  last_used_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface Notification {
  id: string;
  user_id: string;
  workspace_id: string;
  row_id: string | null;
  notebook_id: string | null;
  comment_id: string | null;
  kind: string;
  actor_id: string | null;
  actor_label: string | null;
  excerpt: string | null;
  created_at: string;
  read_at: string | null;
}

/** A product update in a person's bell (migration 18, src/services/updates.ts): one entry of the server's changelog. */
export interface UpdateNotice {
  id: string;
  user_id: string;
  /** The changelog entry's id. One row for each person and entry. */
  entry_id: string;
  title: string;
  body: string;
  /** When the entry was released on this customer's channel. */
  created_at: string;
  read_at: string | null;
}

export interface IntegrationConnection {
  id: string;
  workspace_id: string;
  provider: string;
  name: string;
  status: string;
  credentials: string;
  tokens: string;
  account_id: string | null;
  account_name: string | null;
  settings: JsonObject;
  cursor: JsonObject;
  oauth_nonce: string | null;
  webhook_token: string;
  last_sync_at: string | null;
  next_sync_at: string | null;
  last_error: string | null;
  /** The last verified webhook (migration 17). */
  last_hook_at: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

/** A connection's counts of one UTC day (migration 17; integrations/usage.ts). */
export interface IntegrationUsage {
  connection_id: string;
  day: string;
  requests: number;
  limited: number;
  syncs: number;
  failed: number;
  hooks: number;
}

/** A person's account in a service, which they proved is theirs (migration 12; services/identities.ts). */
export interface IntegrationIdentity {
  id: string;
  user_id: string;
  provider: string;
  /** The account's id in the service (GitHub's user id, as text). */
  external_id: string;
  login: string | null;
  linked_at: string;
}

export interface ExternalRecord {
  id: number;
  connection_id: string;
  entity: string;
  external_id: string;
  display: string;
  status: string | null;
  fields: JsonObject;
  version: string | null;
  deleted: boolean;
  fetched_at: string;
  /** Bits of integrations/records.ts: `NEW_TO_FEED`, `RENAMED`. */
  pending: number;
}

export interface Job {
  id: number;
  kind: string;
  payload: JsonObject;
  row_id: string | null;
  ref: string | null;
  status: string;
  attempts: number;
  max_attempts: number;
  run_at: string;
  locked_at: string | null;
  last_error: string | null;
  created_at: string;
  finished_at: string | null;
}

export const SHARED = "workspace";
export const PRIVATE = "private";
export function isPrivate(obj: { visibility?: string | null } | string | null | undefined): boolean {
  return (typeof obj === "string" ? obj : obj?.visibility) === PRIVATE;
}
