/** The grant to add a passkey. Both editions.
 *
 *  A passkey signs in without a password and without a TOTP code. Better Auth's passkey plugin lets any "fresh" session
 *  (up to a day old) add one, so a stolen session cookie could become lasting access. The app therefore asks for a
 *  proof first: `POST /api/v1/me/passkey-grant` (api/routes/workspaces.ts) checks the person's password. A person
 *  without a password (auth/auth.ts `hasPassword`) gets 409 `password_required` and must set a password first.
 *
 *  The grant is bound to the session that asked for it and is valid for GRANT_SECONDS. It is kept in `_meta`
 *  (`passkey_grants`: `{session id: end in ms}`). The gate (`passkeyGate`, called in api/app.ts before Better Auth)
 *  refuses `passkey/generate-register-options` and `passkey/verify-registration` with 403 `passkey_grant_required`
 *  without a grant. A registration that Better Auth accepts uses the grant up. */
import type { Ctx } from "../ctx";
import type { Db } from "../db/sql";
import { parseCookies, sessionFromCookie } from "../api/deps";
import { Forbidden } from "../services/errors";

export const GRANT_SECONDS = 5 * 60;
export const GRANTS_KEY = "passkey_grants";
/** The most grants kept. Each session has at most one. */
const MAX_GRANTS = 200;
export const PASSKEY_GRANT_REQUIRED = "passkey_grant_required";
export const PASSKEY_GRANT_TEXT = "Confirm your password before you add a passkey.";

/** The normal form of a path: decoded, lower case, without a trailing slash. Better Auth's router accepts fewer forms
 *  than this, so every form that reaches an endpoint is matched. */
export function normalPath(path: string): string {
  let p = path;
  try {
    p = decodeURIComponent(p);
  } catch {
    // keep the path as it is
  }
  return p.toLowerCase().replace(/\/+$/, "");
}

/** The step of a passkey registration that a request is, or null. */
export function registrationStep(path: string): "options" | "verify" | null {
  const p = normalPath(path);
  if (p.endsWith("/passkey/generate-register-options")) return "options";
  if (p.endsWith("/passkey/verify-registration")) return "verify";
  return null;
}

function grants(db: Db, now: number): Record<string, number> {
  const kept = db.meta<Record<string, number>>(GRANTS_KEY) ?? {};
  return Object.fromEntries(Object.entries(kept).filter(([, end]) => Number(end) > now));
}

function store(db: Db, all: Record<string, number>): void {
  const entries = Object.entries(all).sort((a, b) => b[1] - a[1]).slice(0, MAX_GRANTS);
  if (entries.length) db.setMeta(GRANTS_KEY, Object.fromEntries(entries));
  else db.run("DELETE FROM _meta WHERE key = ?", GRANTS_KEY);
}

/** Give a session a grant (it replaces an earlier one). Returns its end (ms since the epoch). */
export function giveGrant(db: Db, sessionId: string, now = Date.now()): number {
  const end = now + GRANT_SECONDS * 1000;
  store(db, { ...grants(db, now), [sessionId]: end });
  return end;
}

/** The end of the session's grant, or null when it has none that is still valid. */
export function grantOf(db: Db, sessionId: string, now = Date.now()): number | null {
  return grants(db, now)[sessionId] ?? null;
}

/** Take the session's grant away. Returns its end, or null when it had none. */
export function takeGrant(db: Db, sessionId: string, now = Date.now()): number | null {
  const all = grants(db, now);
  const end = all[sessionId] ?? null;
  if (end === null) return null;
  delete all[sessionId];
  store(db, all);
  return end;
}

/** Give back a grant that a failed registration took, if it is still valid. */
export function restoreGrant(db: Db, sessionId: string, end: number, now = Date.now()): void {
  if (end > now) store(db, { ...grants(db, now), [sessionId]: end });
}

/** Before Better Auth: a passkey registration needs a grant of its session. Throws 403 `passkey_grant_required`.
 *  `verify-registration` takes the grant at once, so two registrations cannot share it; the returned function gives
 *  it back when Better Auth refuses the registration. Every other request: null. */
export function passkeyGate(ctx: Pick<Ctx, "db">, req: Request, now = Date.now()): ((res: Response) => void) | null {
  const step = registrationStep(new URL(req.url).pathname);
  if (!step) return null;
  const session = sessionFromCookie(ctx as Ctx, parseCookies(req.headers.get("cookie")));
  const refuse = () => new Forbidden(PASSKEY_GRANT_TEXT, { code: PASSKEY_GRANT_REQUIRED });
  if (!session) throw refuse();
  if (step === "options") {
    if (grantOf(ctx.db, session.sessionId, now) === null) throw refuse();
    return null;
  }
  const end = takeGrant(ctx.db, session.sessionId, now);
  if (end === null) throw refuse();
  return (res) => {
    if (!res.ok) restoreGrant(ctx.db, session.sessionId, end);
  };
}
