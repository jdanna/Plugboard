/** api/routes/password_reset.py, mounted at /api/v1. Forgotten passwords (services/passwordResets.ts): ask for a link by
 *  address, then choose a new password with it.
 *
 *  No session: these are used signed out. The token travels in request bodies (the page has it after `#`), never in a
 *  URL, so no access log holds it. */
import { type Context, Hono } from "hono";
import { z } from "zod";
import type { HonoEnv } from "../app";
import { currentUser, sameOrigin } from "../deps";
import { body } from "../validate";
import { Forbidden } from "../../services/errors";
import * as mail from "../../services/mail";
import * as passwordResets from "../../services/passwordResets";
import * as ratelimit from "../../services/ratelimit";

export const router = new Hono<HonoEnv>();

const ResetRequestIn = z.object({ email: z.string().max(320) });
const ResetTokenIn = z.object({ token: z.string().max(500) });
const ResetIn = z.object({ token: z.string().max(500), password: z.string().max(1000), name: z.string().max(1000).optional() });

/** These requests come without a session: a small body is enough. */
const PUBLIC_BODY_BYTES = 16 * 1024;

/** The origin check and the rate limit. Call it before the body is read. The limit is kept in `_meta`: it survives when
 *  the TenantDO leaves memory. */
function guard(c: Context<HonoEnv>): void {
  const ctx = c.get("ctx");
  if (!sameOrigin(c.req.header("origin"), c.req.header("host"), ctx.tenant.origin, ctx.env)) throw new Forbidden("Cross-origin request rejected");
  ratelimit.checkKept(ctx, `password-reset:${ratelimit.clientIp(c.req.raw)}`, ratelimit.LIMITS.passwordReset);
}

/** Whether reset links can be emailed (email is set up), and how long they last. */
router.get("/password-reset", (c) =>
  c.json({ available: mail.configured(c.get("ctx")), ttl_minutes: passwordResets.TTL_MINUTES }));

/** Email a reset link to the address, if an account may have one. The answer is the same either way. */
router.post("/password-reset", async (c) => {
  guard(c);
  const b = await body(c, ResetRequestIn, { maxBytes: PUBLIC_BODY_BYTES });
  await passwordResets.request(c.get("ctx"), b.email);
  return c.json({ ok: true });
});

/** Signed in, with no password yet (hosted owners sign in with emailed links): email a link that sets one. The link,
 *  not the session, proves the address, so a stolen session can't add a password. */
router.post("/me/password-link", async (c) => {
  const { user, actor } = currentUser(c);
  if (actor.type !== "user") throw new Forbidden("Only a signed-in person can ask for this");
  guard(c);
  const ctx = c.get("ctx");
  if (!mail.configured(ctx)) throw new Forbidden("Email isn't set up for this workspace.");
  const [password] = passwordResets.signInMethods(ctx, user.id);
  if (password) throw new Forbidden("This account already has a password. Change it on this page.");
  await passwordResets.sendLink(ctx, user, { first: true });
  return c.json({ ok: true, email: user.email });
});

router.post("/password-reset/check", async (c) => {
  guard(c);
  const b = await body(c, ResetTokenIn, { maxBytes: PUBLIC_BODY_BYTES });
  const ctx = c.get("ctx");
  const user = await passwordResets.check(ctx, b.token);
  // `first`: the account has no password yet (a new owner's activation link); its page asks for a name too.
  return c.json({ email: user.email, name: user.name, first: !passwordResets.signInMethods(ctx, user.id)[0] });
});

router.post("/password-reset/complete", async (c) => {
  guard(c);
  const b = await body(c, ResetIn, { maxBytes: PUBLIC_BODY_BYTES });
  const user = await passwordResets.complete(c.get("ctx"), b.token, b.password, { name: b.name });
  return c.json({ email: user.email });
});
