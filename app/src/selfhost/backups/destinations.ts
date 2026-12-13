/** Where a self-hosted server keeps its snapshots: storage the admin adds on the Backups page (backups/destinations.py of
 *  the original, without restic): S3-compatible storage (s3.ts) or a folder over SFTP (sftp.ts), with the snapshots
 *  encrypted when the owner gives a passphrase (encrypt.ts). Destinations are a list in `_meta` (`backup_destinations`); their secret fields are
 *  sealed with SECRETS_KEY (integrations/crypto.ts). Sealing is async: do it outside `ctx.db.tx`.
 *
 *  A destination holds archives in three folders, by what made them: `nightly/`, `manual/`, `restore/`. */
import { type ObjectStore, type SnapshotSource, storeSource } from "../../backups/sources";
import type { Ctx } from "../../ctx";
import { nowIso, uuid } from "../../db/sql";
import { seal, unseal } from "../../integrations/crypto";
import { Conflict, Invalid, NotFound } from "../../services/errors";
import { encryptedStore } from "./encrypt";
import { type WritableStore, s3Store } from "./s3";
import { sftpStore } from "./sftp";

interface FieldSpec {
  key: string;
  label: string;
  secret: boolean;
  required: boolean;
  placeholder: string;
  help: string;
  type: "text" | "number" | "textarea";
}

const f = (key: string, label: string, o: Partial<FieldSpec> = {}): FieldSpec => ({ key, label, secret: false, required: true, placeholder: "", help: "", type: "text", ...o });

const PASSPHRASE = f("passphrase", "Encryption passphrase", { secret: true, required: false,
  help: "Optional. Snapshots are encrypted with it before they leave this server. Keep it somewhere safe: without it the snapshots cannot be read, and it cannot be changed later." });

/** The kinds of destination, and the form the page builds for each. */
export const KINDS: { key: string; label: string; help: string; fields: FieldSpec[] }[] = [
  { key: "s3", label: "S3-compatible storage",
    help: "Amazon S3, Cloudflare R2, Backblaze B2, Wasabi, MinIO and others that speak the S3 API. Use a bucket that holds nothing else, away from this server.",
    fields: [
      f("endpoint", "Endpoint", { placeholder: "https://s3.eu-central-1.amazonaws.com", help: "The service's address, without the bucket." }),
      f("bucket", "Bucket"),
      f("path", "Folder", { required: false, placeholder: "plugboard", help: "Optional: a folder inside the bucket." }),
      f("region", "Region", { required: false, placeholder: "auto", help: "Needed by Amazon S3; most others accept “auto”." }),
      f("access_key_id", "Access key ID", { secret: true }),
      f("secret_access_key", "Secret access key", { secret: true }),
      PASSPHRASE,
    ] },
  { key: "sftp", label: "SFTP (a host you reach over SSH)",
    help: "A folder on another machine, written over SFTP. Give a password or a private key. The host's key is remembered the first time Plugboard reaches it.",
    fields: [
      f("host", "Host", { placeholder: "backup.example.com" }),
      f("port", "Port", { required: false, placeholder: "22" }),
      f("username", "User name"),
      f("path", "Folder", { required: false, placeholder: "plugboard-backups", help: "Absolute, or under the account's home folder." }),
      f("host_key", "Host key fingerprint", { required: false, placeholder: "SHA256:…", help: "Filled in at the first connection. Clear it when the host was rebuilt." }),
      f("password", "Password", { secret: true, required: false }),
      f("private_key", "Private key", { secret: true, required: false, type: "textarea", help: "The whole file (OpenSSH or PEM), in place of a password." }),
      f("key_passphrase", "Private key's passphrase", { secret: true, required: false }),
      PASSPHRASE,
    ] },
];

export const TAGS = ["nightly", "manual", "restore"] as const;
export type Tag = (typeof TAGS)[number];

export interface Destination {
  id: string;
  name: string;
  kind: string;
  config: Record<string, string>;
  /** The secret fields, sealed. */
  secrets: string;
  secrets_set: string[];
  enabled: boolean;
  last_ok_at: string | null;
  last_error: string | null;
  /** How many snapshots it held when it was last listed. */
  snapshots: number;
  /** The text of the destination's key file (encrypt.ts `KEY_FILE`), when it encrypts: written again when it is missing
   *  there. It holds a salt and a check value, no secret. */
  key_file?: string | null;
  created_at: string;
}

export function destinations(ctx: Ctx): Destination[] {
  return ctx.db.meta<Destination[]>("backup_destinations") ?? [];
}

function save(ctx: Ctx, list: Destination[]): void {
  ctx.db.setMeta("backup_destinations", list);
}

export function destination(ctx: Ctx, id: string): Destination {
  const d = destinations(ctx).find((x) => x.id === id);
  if (!d) throw new NotFound("Destination not found");
  return d;
}

export function patchDestination(ctx: Ctx, id: string, patch: Partial<Destination>): void {
  const list = destinations(ctx);
  const d = list.find((x) => x.id === id);
  if (!d) return;
  Object.assign(d, patch);
  save(ctx, list);
}

/** The kind's fields from what the form sent: text, trimmed; required ones present. `existing`: a change, where a blank
 *  secret keeps the stored one. */
function clean(kind: string, config: Record<string, unknown>, secrets: Record<string, unknown>, existing = false): { config: Record<string, string>; secrets: Record<string, string> } {
  const spec = KINDS.find((k) => k.key === kind);
  if (!spec) throw new Invalid("Unknown kind of destination");
  const out = { config: {} as Record<string, string>, secrets: {} as Record<string, string> };
  const errors: Record<string, string> = {};
  for (const field of spec.fields) {
    const value = String((field.secret ? secrets : config)[field.key] ?? "").trim();
    if (!value) {
      if (field.required && !(field.secret && existing)) errors[field.key] = `${field.label} is required`;
      continue;
    }
    (field.secret ? out.secrets : out.config)[field.key] = value;
  }
  if (out.config.endpoint) {
    let url: URL | null = null;
    try {
      url = new URL(out.config.endpoint);
    } catch {
      url = null;
    }
    if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password || url.search) errors.endpoint = "Give an address such as https://s3.example.com";
  }
  if (kind === "sftp" && !existing && !out.secrets.password && !out.secrets.private_key) errors.password = "Enter a password or a private key";
  if (out.secrets.passphrase && out.secrets.passphrase.length < 12) errors.passphrase = "Use at least 12 characters";
  if (Object.keys(errors).length) throw new Invalid(Object.values(errors)[0], { details: { fields: errors } });
  return out;
}

export async function createDestination(ctx: Ctx, input: { name: string; kind: string; config: Record<string, unknown>; secrets: Record<string, unknown> }): Promise<Destination> {
  const name = (input.name || "").trim();
  if (!name) throw new Invalid("Give the destination a name", { details: { fields: { name: "Give it a name" } } });
  const c = clean(input.kind, input.config ?? {}, input.secrets ?? {});
  const sealed = await seal(ctx, c.secrets);
  const d: Destination = { id: uuid(), name: name.slice(0, 200), kind: input.kind, config: c.config, secrets: sealed, secrets_set: Object.keys(c.secrets), enabled: true,
    last_ok_at: null, last_error: null, snapshots: 0, created_at: nowIso() };
  ctx.db.tx(() => save(ctx, [...destinations(ctx), d]));
  return d;
}

export async function updateDestination(ctx: Ctx, id: string, input: { name?: string | null; enabled?: boolean | null; config?: Record<string, unknown> | null; secrets?: Record<string, unknown> | null }): Promise<Destination> {
  const current = destination(ctx, id);
  const patch: Partial<Destination> = {};
  if (typeof input.name === "string" && input.name.trim()) patch.name = input.name.trim().slice(0, 200);
  if (typeof input.enabled === "boolean") patch.enabled = input.enabled;
  if (input.config || input.secrets) {
    const old = await unseal(ctx, current.secrets);
    const c = clean(current.kind, { ...current.config, ...(input.config ?? {}) }, input.secrets ?? {}, true);
    // The snapshots there are sealed with the first passphrase, or with none.
    if (c.secrets.passphrase && c.secrets.passphrase !== old.passphrase) throw new Invalid("The encryption passphrase cannot be changed. Add another destination with the new one", { details: { fields: { passphrase: "It cannot be changed" } } });
    const secrets = { ...old, ...c.secrets };
    patch.config = c.config;
    patch.secrets = await seal(ctx, secrets);
    patch.secrets_set = Object.keys(secrets);
    patch.last_error = null;
    // Another place can hold another key file: the copy is read again from there.
    if (JSON.stringify(c.config) !== JSON.stringify(current.config)) patch.key_file = null;
  }
  ctx.db.tx(() => patchDestination(ctx, id, patch));
  return destination(ctx, id);
}

/** Plugboard stops using it. What it holds stays where it is. */
export function removeDestination(ctx: Ctx, id: string, busy: boolean): void {
  destination(ctx, id);
  if (busy) throw new Conflict("A backup to this destination is running: wait for it to end");
  save(ctx, destinations(ctx).filter((d) => d.id !== id));
}

export async function storeOf(ctx: Ctx, d: Destination): Promise<WritableStore> {
  const secrets = await unseal(ctx, d.secrets);
  let base: WritableStore;
  if (d.kind === "s3") base = s3Store(d.config as never, secrets as never);
  else if (d.kind === "sftp") {
    // The host's key, pinned at the first connection.
    base = sftpStore(d.config as never, secrets as never, (seen) => patchDestination(ctx, d.id, { config: { ...destination(ctx, d.id).config, host_key: seen } }));
  } else throw new Invalid("Unknown kind of destination");
  return secrets.passphrase
    ? encryptedStore(base, String(secrets.passphrase), { text: d.key_file ?? null, save: (text) => patchDestination(ctx, d.id, { key_file: text }) })
    : base;
}

/** Write a small object, read it back and delete it. The result is kept on the destination. */
export async function testDestination(ctx: Ctx, id: string): Promise<{ ok: boolean; error: string | null }> {
  const d = destination(ctx, id);
  const key = `plugboard-test-${uuid().slice(0, 8)}.txt`;
  let error: string | null = null;
  try {
    const store = await storeOf(ctx, d);
    await store.put(key, "Plugboard can write here.", "text/plain");
    const back = new TextDecoder().decode(await store.range(key, 0, 9));
    if (back !== "Plugboard") error = "What was written did not read back the same";
    await store.delete([key]);
    await store.close?.();
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  }
  ctx.db.tx(() => patchDestination(ctx, id, error ? { last_error: error } : { last_ok_at: nowIso(), last_error: null }));
  return { ok: !error, error };
}

/** The `BackupDestination` shape of shared-cases/openapi.json. */
export function destinationOut(d: Destination): Record<string, unknown> {
  const c = d.config;
  return { id: d.id, name: d.name, kind: d.kind, config: d.config, enabled: d.enabled, secrets_set: d.secrets_set, encrypted: d.secrets_set.includes("passphrase"),
    repository: d.kind === "s3" ? `${c.endpoint?.replace(/\/+$/, "")}/${c.bucket}${c.path ? `/${c.path.replace(/^\/+|\/+$/g, "")}` : ""}`
      : `sftp://${c.username}@${c.host}${c.port && c.port !== "22" ? `:${c.port}` : ""}/${c.path || "plugboard-backups"}`,
    initialized: d.last_ok_at !== null, existing: false, public_key: null, host_key_fingerprints: [], last_ok_at: d.last_ok_at, last_error: d.last_error,
    created_at: d.created_at, snapshots: d.snapshots };
}

/** A store that opens the destination when it is first used: the edition's hook is synchronous, unsealing is not. */
function lazy(ctx: Ctx, d: Destination): ObjectStore {
  let opened: Promise<WritableStore> | null = null;
  const store = () => (opened ??= storeOf(ctx, d));
  return {
    list: async (prefix) => (await store()).list(prefix),
    range: async (key, offset, length) => (await store()).range(key, offset, length),
    json: async <T>(key: string) => (await store()).json<T>(key),
  };
}

export const sourceName = (d: Destination, tag: Tag) => `${d.id.slice(0, 8)}-${tag}`;

/** The snapshot sources of the enabled destinations (or of one, enabled or not): one per folder. */
export function destinationSources(ctx: Ctx, only?: Destination): SnapshotSource[] {
  const list = only ? [only] : destinations(ctx).filter((d) => d.enabled);
  return list.flatMap((d) => {
    const store = lazy(ctx, d);
    return TAGS.map((tag) => storeSource(sourceName(d, tag), store, `${tag}/`, [tag]));
  });
}
