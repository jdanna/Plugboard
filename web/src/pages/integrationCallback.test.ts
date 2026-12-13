/** The callback page never builds a request path from the state or the query (review finding S-M2). Before the fix,
 *  a manifest state whose `w` was `../automations/<id>/test?row_id=…&x=` made the admin's browser POST to that path. */
import { describe, expect, it } from "vitest";
import { callbackRequest, openableUrl, stateKind } from "./integrationCallback";

const b64url = (data: unknown) => btoa(JSON.stringify(data)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const state = (data: unknown, slug = "") => `${slug ? `${slug}~` : ""}${b64url(data)}.mac`;
const FIXED = ["/me/identities/github/complete", "/integrations/github/manifest/complete", "/integrations/oauth/complete"];

describe("the callback page's request", () => {
  it("posts a manifest state to the fixed route, whatever its workspace says", () => {
    for (const w of ["../automations/0b1c/test?row_id=x&x=", "11111111-2222-4333-8444-555555555555", "/../../me", "%2e%2e/boards"]) {
      const s = state({ k: "gh_manifest", w, u: "u", n: "n", e: 9e9 });
      const req = callbackRequest({ state: s, code: "c0de" });
      expect(req).toEqual({ kind: "manifest", path: "/integrations/github/manifest/complete", body: { state: s, code: "c0de" } });
    }
  });

  it("every path is one of the fixed ones, for any state and query", () => {
    const states = [state({ k: "gh_link", u: "u" }, "acme"), state({ c: "../x", u: "u" }), state({ k: "gh_manifest" }), "not a state", "", state({ k: "../../x" })];
    for (const s of states) {
      for (const extra of [{}, { error: "access_denied" }, { installation_id: "../x", grant: "g", w: "../y" }]) {
        const req = callbackRequest({ state: s, code: "c", ...extra });
        if ("path" in req) expect(FIXED).toContain(req.path);
      }
    }
  });

  it("sends the other values only in the body", () => {
    const s = state({ c: "id", u: "u" }, "acme");
    expect(callbackRequest({ state: s, code: "c", installation_id: "1", grant: "g" }))
      .toEqual({ kind: "oauth", path: "/integrations/oauth/complete", body: { state: s, code: "c", error: null, params: { installation_id: "1", grant: "g" } } });
    expect(callbackRequest({ state: state({ k: "gh_manifest", w: "x" }), error: "access_denied" })).toEqual({ kind: "manifest_denied" });
    expect(stateKind(state({ k: "gh_link", w: "../x" }))).toEqual({ k: "gh_link" });
  });

  it("opens only http and https addresses from the server", () => {
    expect(openableUrl("https://github.com/apps/x/installations/new?state=s")).toBe(true);
    for (const u of ["javascript:alert(1)", "data:text/html,x", "//evil.example", null, undefined, ""]) expect(openableUrl(u)).toBe(false);
  });
});

describe("a failure of the callback page", () => {
  it("goes back to My account after a failed Link GitHub, and to Integrations otherwise", async () => {
    const { failureView, ACCOUNT, INTEGRATIONS } = await import("./integrationCallback");
    expect(failureView("link")).toEqual({ title: "Couldn't link GitHub", back: ACCOUNT, backLabel: "Back to My account" });
    for (const kind of ["oauth", "manifest", "manifest_denied"] as const) {
      expect(failureView(kind)).toEqual({ title: "Couldn't connect", back: INTEGRATIONS, backLabel: "Back to Integrations" });
    }
  });
});
