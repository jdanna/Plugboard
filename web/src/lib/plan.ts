/** What the plan of a hosted workspace leaves out and limits, from `/me` `subscription` (the hosted service's fields).
 *  A self-hosted server sends no such fields: nothing is locked and nothing is limited. */
import type { Me } from "./types";

export interface Used { used: number; limit: number | null }

/** The plan's limits with what is used. Owners only. */
export interface PlanLimits {
  members: Used;
  workspaces: Used;
  storage_bytes: Used;
  automation_runs: Used;
  /** Requests that API keys made this month, all keys together. */
  api_requests: Used;
  /** Outgoing webhook deliveries this month, all subscriptions together. Absent from an older server. */
  webhook_deliveries?: Used;
  /** Requests a minute in each workspace, all API keys together. */
  api_requests_per_minute: number | null;
  /** Items that API answers return a minute in each workspace, all keys together. Absent from an older server. */
  api_items_per_minute?: number | null;
  /** Items that API requests write a minute in each workspace. Absent from an older server. */
  api_writes_per_minute?: number | null;
  /** The same three for all workspaces together. Absent from an older server. */
  api_requests_per_minute_total?: number | null;
  api_items_per_minute_total?: number | null;
  api_writes_per_minute_total?: number | null;
  /** The longest time the trash and deleted files are kept. Null: no maximum. */
  retention_days: number | null;
  snapshot_days: number;
}

interface PlanFields { plan?: string | null; locked?: string[]; limits?: PlanLimits | null }

const fields = (me: Me | null | undefined): PlanFields => ((me as { subscription?: PlanFields } | null | undefined)?.subscription ?? {});

/** Whether the plan leaves this feature out (`integration_dropbox`, `webhooks`, `audit_log`, …). */
export function planLocks(me: Me | null | undefined, feature: string): boolean {
  return fields(me).locked?.includes(feature) ?? false;
}

/** Whether the plan leaves this integration provider out: all integrations, or this one. */
export function integrationLocked(me: Me | null | undefined, provider: string): boolean {
  return planLocks(me, "integrations") || planLocks(me, `integration_${provider}`);
}

export const planLimits = (me: Me | null | undefined): PlanLimits | null => fields(me).limits ?? null;

/** Whether one more fits. True without a limit. */
export const hasRoom = (u: Used | null | undefined): boolean => !u || u.limit === null || u.used < u.limit;

/** The words after "This is not in your plan.": who can change the plan. */
export function upgradeHint(me: Me | null | undefined): string {
  return me?.superadmin ? "Change the plan on the Billing page." : "An owner can change the plan on the Billing page.";
}

/** The first day of the next UTC month, as "January 1": when the monthly counts start again. */
export function resetDay(now = new Date()): string {
  const next = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  return next.toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: "UTC" });
}
