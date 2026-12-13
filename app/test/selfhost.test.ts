/** Self-hosted Plugboard (MODE=selfhost: docker-compose.yml): one tenant at PUBLIC_URL, email through the SMTP relay,
 *  no public sign-ups. And the hosted and dev paths, which must stay as they were. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { Ctx } from "../src/ctx";
import type { Env } from "../src/env";
import { SELFHOST_TENANT, publicOrigin, selfhostRouter } from "../src/selfhost/router";
import { createUser, makeAuth } from "../src/auth/auth";
import { Invalid } from "../src/services/errors";
import { getSettingsDict, updateSettings } from "../src/services/instance";
import * as mail from "../src/services/mail";
import type { TenantDO } from "../src/tenant";
import { memoryDb } from "./sqlite";

const routes = (map: Record<string, unknown>) => ({ get: async (k: string) => map[k] ?? null }) as unknown as KVNamespace;
const env = (e: Partial<Env>): Env => ({ APP_DOMAIN: "plugboard.cc", ROUTES: routes({}), ...e }) as Env;

afterEach(() => vi.unstubAllGlobals());

describe("which tenant a host is", () => {
  it("every host is the one tenant", async () => {
    for (const host of ["localhost:8787", "plugboard.example.com", "192.168.1.20:8080", "acme.plugboard.cc"]) {
      expect(await selfhostRouter.resolve(env({ MODE: "selfhost" }), new URL(`http://${host}/`))).toEqual(SELFHOST_TENANT);
    }
  });

  it("the public origin: PUBLIC_URL, else the request's own", () => {
    const url = new URL("http://app:8787/api/v1/me");
    expect(publicOrigin(env({ PUBLIC_URL: "https://work.example.com/" }), url)).toBe("https://work.example.com");
    expect(publicOrigin(env({}), url)).toBe("http://app:8787");
    expect(publicOrigin(env({ PUBLIC_URL: "not a url" }), url)).toBe("http://app:8787");
  });
});

describe("email", () => {
  const ctxWith = (e: Partial<Env>) => new Ctx(memoryDb(), env(e), { id: "selfhost", slug: "main", origin: "https://work.example.com", status: "active" },
    { background: () => undefined } as unknown as TenantDO);
  const relay = { MODE: "selfhost", MAIL_FROM: "Plugboard <pb@example.com>", SMTP_RELAY_URL: "http://mailer:8025", SMTP_HOST: "smtp.example.com", MAILER_TOKEN: "tok" };

  it("is on with the Email binding, or with the relay and an SMTP server; off otherwise", () => {
    expect(mail.configured(ctxWith({ MODE: "saas", MAIL_FROM: "x@y", EMAIL: {} as SendEmail }))).toBe(true);
    expect(mail.configured(ctxWith(relay))).toBe(true);
    expect(mail.configured(ctxWith({ ...relay, SMTP_HOST: "" }))).toBe(false);
    expect(mail.configured(ctxWith({ ...relay, MAIL_FROM: undefined }))).toBe(false);
    expect(mail.configured(ctxWith({ MODE: "saas", MAIL_FROM: "x@y" }))).toBe(false);
  });

  it("self-hosted: posts the message and the inline logo to the relay, with its token", async () => {
    const calls: [string, RequestInit][] = [];
    vi.stubGlobal("fetch", async (u: URL, init: RequestInit) => {
      calls.push([String(u), init]);
      return new Response("{}", { status: 200 });
    });
    const ctx = ctxWith(relay);
    const [text, html] = mail.render(ctx, { heading: "Hello", lines: ["One line"] });
    await mail.sendNow(ctx, "a@example.com\r\nBcc: x@evil", "Hi\nthere", text, html);
    expect(calls).toHaveLength(1);
    const [url, init] = calls[0];
    expect(url).toBe("http://mailer:8025/send");
    expect((init.headers as Record<string, string>).authorization).toBe("Bearer tok");
    const body = JSON.parse(String(init.body));
    expect(body.to).toBe("a@example.com Bcc: x@evil"); // one line: the relay can't be made to add headers
    expect(body.subject).toBe("Hi there");
    expect(body.from).toBe("Plugboard <pb@example.com>");
    expect(body.attachments).toEqual([expect.objectContaining({ cid: mail.LOGO_CID, contentType: "image/png" })]);
    expect(body.attachments[0].content.length).toBeGreaterThan(100);
  });

  it("throws when the relay refuses, so the job retries", async () => {
    vi.stubGlobal("fetch", async () => new Response("nope", { status: 502 }));
    const ctx = ctxWith(relay);
    await expect(mail.sendNow(ctx, "a@example.com", "Hi", "t", "<p>t</p>")).rejects.toThrow(/502/);
  });

  it("the Email binding wins when there is one (hosted)", async () => {
    const sent: unknown[] = [];
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const ctx = ctxWith({ ...relay, MODE: "saas", EMAIL: { send: async (m: unknown) => { sent.push(m); } } as unknown as SendEmail });
    await mail.sendNow(ctx, "a@example.com", "Hi", "t", "<p>t</p>");
    expect(sent).toHaveLength(1);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("no sign-ups: accounts come from administrators", () => {
  const ctxIn = (MODE: string) => new Ctx(memoryDb(), env({ MODE }), { id: "t", slug: "t", origin: "https://t.example", status: "active" },
    { background: () => undefined } as unknown as TenantDO);

  it("the settings have no sign-up keys, in every mode, even with old stored values", () => {
    for (const mode of ["saas", "selfhost", "dev"]) {
      const ctx = ctxIn(mode);
      ctx.db.run("INSERT INTO instance_setting (key, value, updated_at) VALUES ('signup_enabled', 'true', '2026-01-01T00:00:00Z')");
      // A self-hosted server also has "Allow webhooks to private addresses" (services/webhooks.ts `outbound`).
      expect(Object.keys(getSettingsDict(ctx))).toEqual(mode === "selfhost" ? ["retention", "webhooks_private", "retention_plan"] : ["retention", "retention_plan"]);
      for (const change of [{ signup_enabled: true }, { new_user_workspace: "none" }, { new_user_role: "viewer" }]) {
        expect(() => updateSettings(ctx, change)).toThrow(Invalid);
      }
      expect(updateSettings(ctx, { retention: { notifications: { days: 30 } } }).retention).toMatchObject({ notifications: { days: 30 } });
    }
  });

  it("a public sign-up is refused in every mode; an account made by the app is not", async () => {
    for (const MODE of ["saas", "selfhost", "dev"]) {
      const db = memoryDb();
      const auth = makeAuth({ db, env: env({ MODE }), origin: "https://t.example", secret: "x".repeat(32) });
      await expect(auth.api.signUpEmail({ body: { email: "a@example.com", password: "password123", name: "A" } })).rejects.toThrow();
      expect(db.value('SELECT count(*) FROM "user"')).toBe(0);
      const made = await createUser(auth, "b@example.com", "B", "password123");
      expect(db.value('SELECT email FROM "user" WHERE id = ?', made.id)).toBe("b@example.com");
    }
  });
});
