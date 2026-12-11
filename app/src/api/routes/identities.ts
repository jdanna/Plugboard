/** The person's links to accounts in services (Settings → My account → GitHub; services/identities.ts,
 *  integrations/github/identity.ts), mounted at /api/v1. Account data: with cells, the home handles every route. */
import { Hono } from "hono";
import { z } from "zod";
import * as github from "../../integrations/github/identity";
import { Forbidden } from "../../services/errors";
import * as identities from "../../services/identities";
import type { HonoEnv } from "../app";
import { accountUser } from "../deps";
import { body } from "../validate";

export const router = new Hono<HonoEnv>();

const CompleteIn = z.object({ state: z.string().max(4000), code: z.string().max(500).default(""), params: z.record(z.string(), z.string().max(500)).default({}) });

/** Only the person's own browser links: an API key cannot prove an account in GitHub. */
function person(c: Parameters<typeof accountUser>[0]) {
  const auth = accountUser(c);
  if (auth.actor.type !== "user") throw new Forbidden("Link an account in the browser, signed in as yourself");
  return auth;
}

const out = (link: identities.Link | null, can: boolean) => ({
  linked: Boolean(link), login: link?.login ?? null, external_id: link?.external_id ?? null, source: link?.source ?? null, linked_at: link?.linked_at ?? null,
  can_link: can,
});

router.get("/me/identities", async (c) => {
  const ctx = c.get("ctx");
  const { user } = accountUser(c);
  return c.json({ github: out(identities.linkOf(ctx, user.id, "github"), await github.canLink(ctx, user.id)) });
});

router.post("/me/identities/github/link", async (c) => {
  const ctx = c.get("ctx");
  const { user, actor } = person(c);
  return c.json({ authorize_url: await github.startLink(ctx, user, actor) });
});

router.post("/me/identities/github/complete", async (c) => {
  const ctx = c.get("ctx");
  const { user, actor } = person(c);
  const b = await body(c, CompleteIn);
  const link = await github.completeLink(ctx, user, actor, b.state, b.code, b.params);
  return c.json({ github: out(link, await github.canLink(ctx, user.id)) });
});

router.delete("/me/identities/github", async (c) => {
  const ctx = c.get("ctx");
  const { user, actor } = person(c);
  identities.unlink(ctx, actor, user.id, "github");
  // A GitHub sign-in account stays a link: the answer says so.
  return c.json({ github: out(identities.linkOf(ctx, user.id, "github"), await github.canLink(ctx, user.id)) });
});
