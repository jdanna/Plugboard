/** Installation settings (the original's server settings) and who may manage them. In SaaS an installation is one
 *  customer; its superadmins are the customer's owners. */
import type { Ctx } from "../ctx";
import { nowIso } from "../db/sql";
import { Forbidden, Invalid } from "./errors";

export const ROLES = ["admin", "member", "viewer"] as const;
export type Role = (typeof ROLES)[number];
export const ROLE_RANK: Record<string, number> = { viewer: 0, member: 1, admin: 2 };

type Limits = { days?: number | null; count?: number | null };
export const RETENTION_DEFAULTS: Record<string, Limits> = {
  row_activity: { days: null, count: 30 },
  notifications: { days: 90, count: 500 },
  automation_runs: { days: 30, count: 10 },
  webhook_deliveries: { days: 30, count: 10 },
  failed_jobs: { days: 30, count: null },
  finished_jobs: { days: 7, count: null },
  // As long as Durable Object point-in-time recovery reaches back (30 days): a restore finds its files still there.
  orphaned_files: { days: 30 },
  trash: { days: 30 },
};
export const RETENTION_MAX: Record<string, number> = { days: 36500, count: 1_000_000 };

/** The settings a superadmin can change. */
export function defaults(ctx: Pick<Ctx, "env">): Record<string, unknown> {
  return {
    retention: RETENTION_DEFAULTS,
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

export function getSettingsDict(ctx: Ctx): Record<string, unknown> {
  const out: Record<string, unknown> = { ...defaults(ctx) };
  for (const s of ctx.db.all<{ key: string; value: unknown }>("instance_setting", "SELECT key, value FROM instance_setting")) {
    if (s.key in out) out[s.key] = s.value;
  }
  out.retention = mergeRetention(out.retention && typeof out.retention === "object" ? (out.retention as Record<string, Limits>) : {});
  return out;
}

export function retention(ctx: Ctx): Record<string, Limits> {
  return getSettingsDict(ctx).retention as Record<string, Limits>;
}

/** Defaults, overlaid with the stored limits, then with `changes` (validated). */
export function mergeRetention(stored: Record<string, Limits>, changes?: unknown): Record<string, Limits> {
  const out: Record<string, Limits> = {};
  for (const [kind, limits] of Object.entries(RETENTION_DEFAULTS)) {
    out[kind] = {};
    for (const [k, v] of Object.entries(limits)) {
      const s = (stored[kind] ?? {}) as Record<string, number | null>;
      (out[kind] as Record<string, number | null | undefined>)[k] = k in s ? s[k] : v;
    }
  }
  if (changes !== undefined && changes !== null && (typeof changes !== "object" || Array.isArray(changes))) throw new Invalid("Retention must be an object");
  for (const [kind, limits] of Object.entries((changes ?? {}) as Record<string, unknown>)) {
    if (!(kind in RETENTION_DEFAULTS) || !limits || typeof limits !== "object") throw new Invalid(`Unknown retention setting '${kind}'`);
    for (const [k, v] of Object.entries(limits as Record<string, unknown>)) {
      if (!(k in RETENTION_DEFAULTS[kind])) throw new Invalid(`'${kind}' has no '${k}' limit`);
      if (v !== null && (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > RETENTION_MAX[k])) {
        throw new Invalid(`Retention ${k} must be a whole number from 1 to ${RETENTION_MAX[k].toLocaleString("en-US")}, or empty for no limit`);
      }
      (out[kind] as Record<string, unknown>)[k] = v;
    }
  }
  return out;
}

export function updateSettings(ctx: Ctx, changes: Record<string, unknown>): Record<string, unknown> {
  const known = defaults(ctx);
  for (let [key, value] of Object.entries(changes)) {
    if (!(key in known)) throw new Invalid(`Unknown setting '${key}'`);
    if (key === "retention") value = mergeRetention(getSettingsDict(ctx).retention as Record<string, Limits>, value);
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
