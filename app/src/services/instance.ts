/** Installation settings (the original's server settings) and who may manage them. In SaaS an installation is one
 *  customer; its superadmins are the customer's owners. */
import type { Ctx } from "../ctx";
import { nowIso } from "../db/sql";
import { retentionMaxDays } from "./entitlements";
import { Forbidden, Invalid } from "./errors";

export const ROLES = ["admin", "member", "viewer"] as const;
export type Role = (typeof ROLES)[number];
export const ROLE_RANK: Record<string, number> = { viewer: 0, member: 1, admin: 2 };

type Limits = { days?: number | null; count?: number | null };
export const RETENTION_DEFAULTS: Record<string, Limits> = {
  // The last edits of each item, whole: nothing in them is cut. A count, not an age: a quiet item keeps its history.
  row_activity: { days: null, count: 10 },
  // The inbox of each person: the newest 100, which is also the most.
  notifications: { days: 90, count: 100 },
  automation_runs: { days: 30, count: 10 },
  webhook_deliveries: { days: 30, count: 10 },
  failed_jobs: { days: 30, count: 10_000 },
  finished_jobs: { days: 7, count: null },
  // As long as Durable Object point-in-time recovery reaches back (30 days): a restore finds its files still there.
  orphaned_files: { days: 30 },
  trash: { days: 30 },
  audit_events: { days: 365, count: 500_000 },
};
export const RETENTION_MAX: Record<string, number> = { days: 36500, count: 1_000_000 };
/** Lower maximums of some kinds, each equal to its default: owners can only lower them. Item history keeps whole
 *  values, so its count bounds its size: at most 10 edits an item. Notifications: at most 100 a person. A stored count
 *  over a maximum (set before it) counts as the maximum. */
export const RETENTION_KIND_MAX: Record<string, Partial<Record<"days" | "count", number>>> = { row_activity: { count: 10 }, notifications: { count: 100 } };
const maxOf = (kind: string, k: string) => RETENTION_KIND_MAX[kind]?.[k as "days" | "count"] ?? RETENTION_MAX[k];

/** The settings a superadmin can change. */
export function defaults(ctx: Pick<Ctx, "env">): Record<string, unknown> {
  return {
    retention: RETENTION_DEFAULTS,
    // Self-hosted only: "Allow webhooks to private addresses" (services/webhooks.ts `outbound`).
    ...(ctx.env.MODE === "selfhost" ? { webhooks_private: false } : {}),
  };
}

export function isSuperadmin(ctx: Ctx, userId: string | null | undefined): boolean {
  if (!userId) return false;
  return ctx.db.value("SELECT superadmin FROM user_setting WHERE user_id = ?", userId) === 1;
}

/** `active`: only those not deactivated (who can still sign in). */
export function superadminIds(ctx: Ctx, opts: { active?: boolean } = {}): Set<string> {
  const q = "SELECT user_id FROM user_setting WHERE superadmin = 1" + (opts.active ? " AND deactivated_at IS NULL" : "");
  return new Set(ctx.db.raw<{ user_id: string }>(q).map((r) => r.user_id));
}

/** Make sure a user_setting row exists, with these values when new. `onboarded: true` is also set on a row that exists:
 *  the insert does nothing then, and the first-run placement (services/workspaces.ts) must not run again. */
export function ensureUserSetting(ctx: Ctx, userId: string, values: Record<string, unknown> = {}): void {
  ctx.db.run(
    `INSERT INTO user_setting (user_id, email_notifications, inapp_notifications, appearance, superadmin, onboarded, updated_at)
     VALUES (?, '{}', '{}', '{}', ?, ?, ?) ON CONFLICT(user_id) DO NOTHING`,
    userId, values.superadmin ? 1 : 0, values.onboarded ? 1 : 0, nowIso(),
  );
  if (values.onboarded) ctx.db.run("UPDATE user_setting SET onboarded = 1, updated_at = ? WHERE user_id = ? AND onboarded = 0", nowIso(), userId);
}

export function setSuperadmin(ctx: Ctx, userId: string, on: boolean): void {
  const row = ctx.db.one<{ superadmin: boolean; deactivated_at: string | null }>("user_setting", "SELECT superadmin, deactivated_at FROM user_setting WHERE user_id = ?", userId);
  if (!on && row?.superadmin && row.deactivated_at === null && superadminIds(ctx, { active: true }).size <= 1) {
    throw new Invalid("The server needs at least one superadmin");
  }
  ensureUserSetting(ctx, userId);
  ctx.db.run("UPDATE user_setting SET superadmin = ?, updated_at = ? WHERE user_id = ?", on, nowIso(), userId);
}

/** The retention limits a superadmin set, and only those: a limit that is not here follows the default, and for the
 *  kinds in PLAN_CAPPED the plan. */
function storedRetention(ctx: Pick<Ctx, "db">): Record<string, Limits> {
  const v = ctx.db.one<{ value: unknown }>("instance_setting", "SELECT value FROM instance_setting WHERE key = 'retention'")?.value;
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, Limits>) : {};
}

/** The kinds whose days the plan limits (`Entitlements.retention_days`): what is deleted for good, and costs storage
 *  while it waits. */
export const PLAN_CAPPED = ["trash", "orphaned_files"] as const;

/** The limits the retention pass uses. Defaults, then the stored limits. Then, where a plan sets a maximum
 *  (`retention_days`; never on a self-hosted server), the days of the trash and of unattached files: the maximum when
 *  nothing is stored (they follow the plan, so an upgrade raises them), else the stored days or "no limit" cut to it. */
export function effectiveRetention(ctx: Pick<Ctx, "db">, stored = storedRetention(ctx)): Record<string, Limits> {
  const out = mergeRetention(stored);
  for (const [kind, maxes] of Object.entries(RETENTION_KIND_MAX)) {
    for (const [k, max] of Object.entries(maxes)) {
      const v = (out[kind] as Record<string, number | null | undefined>)[k];
      if (v === null || v === undefined || v > max!) (out[kind] as Record<string, number | null | undefined>)[k] = max;
    }
  }
  const max = retentionMaxDays(ctx.db);
  if (max === null) return out;
  for (const kind of PLAN_CAPPED) {
    const own = stored[kind] && "days" in stored[kind] ? stored[kind].days : undefined;
    out[kind] = { ...out[kind], days: own === undefined || own === null ? max : Math.min(own, max) };
  }
  return out;
}

export function getSettingsDict(ctx: Ctx): Record<string, unknown> {
  const out: Record<string, unknown> = { ...defaults(ctx) };
  for (const s of ctx.db.all<{ key: string; value: unknown }>("instance_setting", "SELECT key, value FROM instance_setting")) {
    if (s.key in out) out[s.key] = s.value;
  }
  const stored = storedRetention(ctx);
  out.retention = effectiveRetention(ctx, stored);
  // What the plan says about the capped kinds: the most days, and which kinds follow it (no limit of their own).
  out.retention_plan = {
    max_days: retentionMaxDays(ctx.db),
    follows: Object.fromEntries(PLAN_CAPPED.map((kind) => [kind, !(stored[kind] && "days" in stored[kind])])),
  };
  return out;
}

export function retention(ctx: Ctx): Record<string, Limits> {
  return effectiveRetention(ctx);
}

/** Check one change of the retention limits. A limit is a whole number, null ("no limit"), or "plan" (take the limit
 *  away, so that it follows the default and the plan again). */
function checkRetentionChanges(changes: unknown): Record<string, Record<string, number | null | "plan">> {
  if (changes !== undefined && changes !== null && (typeof changes !== "object" || Array.isArray(changes))) throw new Invalid("Retention must be an object");
  for (const [kind, limits] of Object.entries((changes ?? {}) as Record<string, unknown>)) {
    if (!(kind in RETENTION_DEFAULTS) || !limits || typeof limits !== "object") throw new Invalid(`Unknown retention setting '${kind}'`);
    for (const [k, v] of Object.entries(limits as Record<string, unknown>)) {
      if (!(k in RETENTION_DEFAULTS[kind])) throw new Invalid(`'${kind}' has no '${k}' limit`);
      const max = maxOf(kind, k);
      // A kind with a maximum of its own has no "no limit": empty goes back to the default.
      const own = max !== RETENTION_MAX[k];
      const refusal = `Retention ${k} of '${kind}' must be a whole number from 1 to ${max.toLocaleString("en-US")}${own ? "" : ", or empty for no limit"}`;
      if (v === null && own) throw new Invalid(refusal);
      if (v !== null && v !== "plan" && (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > max)) throw new Invalid(refusal);
    }
  }
  return (changes ?? {}) as Record<string, Record<string, number | null | "plan">>;
}

/** Defaults, overlaid with the stored limits, then with `changes` (validated). */
export function mergeRetention(stored: Record<string, Limits>, changes?: unknown): Record<string, Limits> {
  const kept = withRetentionChanges(stored, changes);
  const out: Record<string, Limits> = {};
  for (const [kind, limits] of Object.entries(RETENTION_DEFAULTS)) {
    out[kind] = {};
    for (const [k, v] of Object.entries(limits)) {
      const s = (kept[kind] ?? {}) as Record<string, number | null>;
      (out[kind] as Record<string, number | null | undefined>)[k] = k in s ? s[k] : v;
    }
  }
  return out;
}

/** The stored limits with `changes` (validated): what `updateSettings` stores. Only limits that were set are in it. */
export function withRetentionChanges(stored: Record<string, Limits>, changes?: unknown): Record<string, Limits> {
  const out: Record<string, Record<string, number | null>> = {};
  for (const [kind, limits] of Object.entries(stored)) {
    if (kind in RETENTION_DEFAULTS && limits && typeof limits === "object") out[kind] = { ...(limits as Record<string, number | null>) };
  }
  for (const [kind, limits] of Object.entries(checkRetentionChanges(changes))) {
    out[kind] ??= {};
    for (const [k, v] of Object.entries(limits)) {
      if (v === "plan") delete out[kind][k];
      else out[kind][k] = v;
    }
    if (!Object.keys(out[kind]).length) delete out[kind];
  }
  return out as Record<string, Limits>;
}

export function updateSettings(ctx: Ctx, changes: Record<string, unknown>): Record<string, unknown> {
  const known = defaults(ctx);
  for (let [key, value] of Object.entries(changes)) {
    if (!(key in known)) throw new Invalid(`Unknown setting '${key}'`);
    if (key === "retention") value = withRetentionChanges(storedRetention(ctx), value);
    if (key === "webhooks_private" && typeof value !== "boolean") throw new Invalid("webhooks_private must be true or false");
    ctx.db.run(
      "INSERT INTO instance_setting (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
      key, JSON.stringify(value), nowIso(),
    );
  }
  return getSettingsDict(ctx);
}

// ── instance routes (api/routes/instance.ts, invites.ts) ──

/** Days an invite link works (the original's INVITE_TTL_DAYS). */
export const INVITE_TTL_DAYS = 7;
/** Per client address, invite links: looking one up and accepting it (RATE_LIMIT_INVITE_PER_MINUTE). */
export const INVITE_RATE_PER_MINUTE = 10;

/** Invites of one workspace that wait for an answer, at most. */
export const MAX_PENDING_INVITES = 200;
/** Characters of a workspace name, and of a person's display name, at most. */
export const MAX_WORKSPACE_NAME = 100;
export const MAX_DISPLAY_NAME = 100;

/** A display name as the app stores it: single spaces, at most MAX_DISPLAY_NAME characters. Empty when there is none. */
export function cleanDisplayName(name: string | null | undefined): string {
  return [...String(name ?? "").split(/\s+/).filter(Boolean).join(" ")].slice(0, MAX_DISPLAY_NAME).join("");
}

/** Only the customer's owners (the original's superadmins) manage the installation. */
export function requireSuperadmin(ctx: Ctx, userId: string | null | undefined): void {
  if (!isSuperadmin(ctx, userId)) throw new Forbidden("Only superadmins can manage this server");
}
