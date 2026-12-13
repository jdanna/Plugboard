/** AUTH-2: an API key cannot change sign-in, roles or security, and cannot use "Download everything". Only a person
 *  signed in in a browser can. The routes run in a small Hono app with the app's error answer. The hosted sign-in rules
 *  route is in test/saas/apiKeyRefusals.test.ts. */
import { describe, expect, it } from "vitest";
import { setSuperadmin, ensureUserSetting } from "../src/services/instance";
import { app } from "./apiKeyApp";
import { ctx, db, seed } from "./rowQueryWorld";

const REFUSED: [string, string, unknown?][] = [
  ["POST", "/instance/users/{other}/password", { password: "a-new-password-1" }],
  ["DELETE", "/instance/users/{other}/two-factor"],
  ["PUT", "/instance/users/{other}/superadmin", { superadmin: true }],
  ["PUT", "/instance/users/{other}/deactivated", { deactivated: true }],
  ["DELETE", "/instance/users/{other}"],
  ["POST", "/instance/backups/downloads", { password: "x", include_files: false }],
  ["GET", "/instance/backups/downloads/1/file"],
  ["DELETE", "/instance/backups/runs/1"],
];

describe("API keys on the credential and security routes (AUTH-2)", () => {
  it("are refused with 403 session_required; a browser session passes that check", async () => {
    const w = seed(2);
    const [owner, other] = w.users;
    ensureUserSetting(ctx, owner);
    setSuperadmin(ctx, owner, true);
    for (const [method, path, body] of REFUSED) {
      const url = `http://x${path.replace("{other}", other)}`;
      const init = (): RequestInit => ({ method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
      const key = await app("api", owner).request(url, init());
      expect(key.status, `${method} ${path}`).toBe(403);
      expect(((await key.json()) as { code: string }).code).toBe("session_required");
      const session = await app("user", owner).request(url, init());
      const answer = (await session.json()) as { code?: string | null };
      expect(answer.code ?? null, `${method} ${path}`).not.toBe("session_required");
    }
    // The session's calls ran: the account is gone.
    expect(db.value('SELECT 1 FROM "user" WHERE id = ?', other)).toBeUndefined();
  });

  it("leave the other owner routes open to a key", async () => {
    const w = seed(2);
    ensureUserSetting(ctx, w.users[0]);
    setSuperadmin(ctx, w.users[0], true);
    const res = await app("api", w.users[0]).request("http://x/instance/users");
    expect(res.status).toBe(200);
  });
});
