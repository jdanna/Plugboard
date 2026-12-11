/** The page's `form-action` (review finding S-CSP): a form of the app may post only to the app and to GitHub's two
 *  manifest pages ("Create the GitHub App for me", integrations/github/manifest.ts), not to every page of github.com. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../src/integrations";
import { startManifest } from "../src/integrations/github/manifest";
import { spaCsp } from "../src/worker";
import { FakeGithub } from "./fakeGithub";
import { WS, admin as worldAdmin, ctx, fresh } from "./integrationBaselineWorld";

const admin = { ...worldAdmin, session: "session-of-ana" };

/** The sources of one directive. */
const sources = (csp: string, name: string) => (csp.split(";").map((p) => p.trim()).find((p) => p.startsWith(`${name} `)) ?? "").split(" ").slice(1);

/** CSP's match of a URL to a host source with a path (CSP3 "Does url match expression"): a path that ends with `/` is
 *  a prefix, any other path must be equal. The query does not count. A source without a path takes every path. */
function allowed(list: string[], target: string): boolean {
  const u = new URL(target);
  return list.some((src) => {
    if (!/^https?:\/\//.test(src)) return false;
    const s = new URL(src);
    if (s.protocol !== u.protocol || s.host !== u.host) return false;
    if (s.pathname === "/" && !src.endsWith("/")) return true; // no path
    return s.pathname.endsWith("/") ? u.pathname.startsWith(s.pathname) : u.pathname === s.pathname;
  });
}

beforeEach(() => {
  fresh();
  vi.stubGlobal("fetch", new FakeGithub().fetch);
});
afterEach(() => vi.unstubAllGlobals());

describe("form-action", () => {
  it("names the app and GitHub's two manifest pages only", () => {
    expect(sources(spaCsp("'self'"), "form-action")).toEqual(["'self'", "https://github.com/settings/apps/new", "https://github.com/organizations/"]);
  });

  it("lets the manifest form post to GitHub, for a person and for an organization", async () => {
    const list = sources(spaCsp("'self'"), "form-action");
    for (const organization of [null, "acme-co"]) {
      const form = await startManifest(ctx(), WS, admin, { organization });
      expect(allowed(list, form.action_url), form.action_url).toBe(true);
    }
  });

  it("refuses a form to another page of GitHub", () => {
    const list = sources(spaCsp("'self'"), "form-action");
    for (const target of ["https://github.com/login/oauth/access_token", "https://github.com/settings/tokens/new", "https://github.com/acme/web/issues/new",
      "https://gist.github.com/", "https://github.com.evil.example/settings/apps/new"]) {
      expect(allowed(list, target), target).toBe(false);
    }
  });
});
