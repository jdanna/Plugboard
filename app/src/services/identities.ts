/** People linked to their accounts in services (github-integration-plan.md, section 4.12; table `integration_identity`,
 *  migration 12). A person proves once that an account is theirs (GitHub: "Link GitHub" in Settings → My account), and
 *  steps can then name them there (assign them, ask them for a review). A person who signs in with GitHub (a Better
 *  Auth `account` row with the provider `github`) counts as linked with that account. No match by email.
 *
 *  Both editions. In a customer with cells the home owns the table and every cell holds a copy, which also holds the
 *  sign-in accounts (src/saas/cells/account.ts `identityRows`): a cell has no `account` rows, so `linksOf` reads the
 *  same people in each object. Synchronous: database only. */
import type { Ctx } from "../ctx";
import { ids, nowIso, uuid } from "../db/sql";
import type { IntegrationIdentity } from "../models";
import type { Actor } from "./actor";
import * as audit from "./audit";
import { Conflict, Invalid } from "./errors";

/** The services whose accounts a sign-in gives (Better Auth's `account.providerId`). */
const SIGN_IN_PROVIDERS = new Set(["github"]);

export interface Link {
  user_id: string;
  external_id: string;
  login: string | null;
  /** `link`: the person linked the account. `signin`: the person signs in with it. */
  source: "link" | "signin";
  linked_at: string;
}

/** Every link of `provider`, oldest first: people's own links, and sign-in accounts that no link covers. */
export function linksOf(ctx: Pick<Ctx, "db">, provider: string, userIds: string[] | null = null): Link[] {
  const only = userIds ? new Set(userIds) : null;
  const out: Link[] = [];
  const people = new Set<string>();
  const accounts = new Set<string>();
  const rows = userIds
    ? ctx.db.raw<IntegrationIdentity>("SELECT * FROM integration_identity WHERE provider = ? AND user_id IN (SELECT value FROM json_each(?)) ORDER BY linked_at, id", provider, ids(userIds))
    : ctx.db.raw<IntegrationIdentity>("SELECT * FROM integration_identity WHERE provider = ? ORDER BY linked_at, id", provider);
  for (const r of rows) {
    if (people.has(r.user_id) || accounts.has(r.external_id)) continue;
    people.add(r.user_id);
    accounts.add(r.external_id);
    out.push({ user_id: r.user_id, external_id: r.external_id, login: r.login, source: String(r.id).startsWith("signin:") ? "signin" : "link", linked_at: r.linked_at });
  }
  if (SIGN_IN_PROVIDERS.has(provider)) {
    for (const a of ctx.db.raw<{ accountId: string; userId: string; createdAt: string }>(
      "SELECT accountId, userId, createdAt FROM account WHERE providerId = ? ORDER BY createdAt, id", provider)) {
      if ((only && !only.has(a.userId)) || people.has(a.userId) || accounts.has(a.accountId)) continue;
      people.add(a.userId);
      accounts.add(a.accountId);
      out.push({ user_id: a.userId, external_id: a.accountId, login: null, source: "signin", linked_at: a.createdAt });
    }
  }
  // The same order in a home and in a cell (where the sign-in accounts are rows of the copy).
  return out.sort((x, y) => x.linked_at.localeCompare(y.linked_at) || x.user_id.localeCompare(y.user_id));
}

/** The person's link of `provider`, or null. */
export function linkOf(ctx: Pick<Ctx, "db">, userId: string, provider: string): Link | null {
  return linksOf(ctx, provider, [userId])[0] ?? null;
}

/** People → their accounts of `provider`. People without a link are left out. */
export function accountsOf(ctx: Pick<Ctx, "db">, provider: string, userIds: string[]): Map<string, Link> {
  return new Map(linksOf(ctx, provider, userIds).map((l) => [l.user_id, l]));
}

/** Accounts of `provider` (their ids) → the people linked to them. Never by login: a login that its account gave up
 *  (a rename) can be registered by someone else, and the stored login is only the one of the time of the link. */
export function peopleOf(ctx: Pick<Ctx, "db">, provider: string, accounts: { ids?: string[] }): Map<string, string> {
  const wantIds = new Set((accounts.ids ?? []).map(String));
  const out = new Map<string, string>();
  for (const l of linksOf(ctx, provider)) if (wantIds.has(l.external_id)) out.set(l.external_id, l.user_id);
  return out;
}

/** Keep the current login of a linked account (the service named it by the account's id). No audit event: the link
 *  itself does not change. */
export function refreshLogin(ctx: Pick<Ctx, "db">, provider: string, externalId: string, login: string): void {
  ctx.db.run("UPDATE integration_identity SET login = ? WHERE provider = ? AND external_id = ? AND (login IS NULL OR login != ?)",
    login.slice(0, 100), provider, externalId, login.slice(0, 100));
}

/** Link the person to an account of `provider` that they proved is theirs. A link of another account of the same
 *  service gives way. Conflict when another person of this organization holds the account. */
export function link(ctx: Pick<Ctx, "db">, actor: Actor, userId: string, provider: string, externalId: string, login: string | null): Link {
  const id = String(externalId ?? "").trim();
  if (!/^[A-Za-z0-9_.:-]{1,100}$/.test(id)) throw new Invalid("The account's id is not valid");
  const name = login ? String(login).trim().slice(0, 100) || null : null;
  return ctx.db.tx(() => {
    const other = linksOf(ctx, provider).find((l) => l.external_id === id && l.user_id !== userId);
    if (other) throw new Conflict("Another person of this organization has linked that account");
    const now = nowIso();
    const had = ctx.db.one<IntegrationIdentity>("integration_identity", "SELECT * FROM integration_identity WHERE user_id = ? AND provider = ?", userId, provider);
    if (had && had.external_id === id) {
      if (had.login !== name) ctx.db.run("UPDATE integration_identity SET login = ? WHERE id = ?", name, had.id);
    } else {
      if (had) ctx.db.run("DELETE FROM integration_identity WHERE id = ?", had.id);
      ctx.db.insert("integration_identity", { id: uuid(), user_id: userId, provider, external_id: id, login: name, linked_at: now });
    }
    audit.record(ctx, actor, "identity.linked", { kind: "user", id: userId, label: actor.label ?? null }, { provider, login: name });
    return linkOf(ctx, userId, provider)!;
  });
}

/** Remove the person's own link of `provider`. A sign-in account stays a link while the person signs in with it.
 *  Returns whether a link was removed. */
export function unlink(ctx: Pick<Ctx, "db">, actor: Actor, userId: string, provider: string): boolean {
  return ctx.db.tx(() => {
    const n = ctx.db.run("DELETE FROM integration_identity WHERE user_id = ? AND provider = ?", userId, provider);
    if (n) audit.record(ctx, actor, "identity.unlinked", { kind: "user", id: userId, label: actor.label ?? null }, { provider });
    return n > 0;
  });
}
