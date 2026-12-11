/** The app's copy of the GitHub webhook hint parser (app/src/integrations/github/hints.ts) against the cases the
 *  platform's copy also passes (shared-cases/github-webhooks.json), and the `X-Hub-Signature-256` check. */
import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import shared from "../../shared-cases/github-webhooks.json";
import { MAX_NODES, MAX_REFS, hintsOf, installationOf, verifySignature } from "../src/integrations/github/hints";

describe("webhook hints (shared cases)", () => {
  for (const c of shared.cases) {
    it(c.name, () => {
      expect(hintsOf(c.event, c.body)).toEqual(c.hints);
      expect(installationOf(c.body)).toBe(c.installation);
    });
  }
});

describe("webhook hints (limits)", () => {
  const repo = { node_id: "R_1", full_name: "acme-co/widgets" };

  it("keeps at most MAX_NODES nodes, without repeats", () => {
    const added = Array.from({ length: MAX_NODES + 20 }, (_, i) => ({ node_id: `R_${i % (MAX_NODES + 10)}` }));
    const h = hintsOf("installation_repositories", { action: "added", repositories_added: added });
    expect(h.nodes).toHaveLength(MAX_NODES);
    expect(new Set(h.nodes).size).toBe(MAX_NODES);
  });

  it("refuses a bad event name and ignores a bad action", () => {
    expect(hintsOf("Issues", { issue: { node_id: "I_1" } })).toEqual({ nodes: [], events: [] });
    expect(hintsOf("issues", { action: "Opened!", issue: { node_id: "I_1" }, repository: repo })).toEqual({ nodes: ["I_1", "R_1"], events: ["issues"] });
    expect(hintsOf("issues", null)).toEqual({ nodes: [], events: ["issues"] });
  });

  it("names the commit of a status as a ref, at most MAX_REFS", () => {
    const sha = "a".repeat(40);
    expect(hintsOf("status", { sha, repository: repo })).toEqual({ nodes: ["R_1"], events: ["status"], refs: [`acme-co/widgets@${sha}`] });
    expect(MAX_REFS).toBe(20);
  });

  it("reads an installation id as a number or as text", () => {
    expect(installationOf({ installation: { id: 42 } })).toBe("42");
    expect(installationOf({ installation: { id: "42" } })).toBe("42");
    expect(installationOf({ installation: { id: 0 } })).toBeNull();
    expect(installationOf({ installation: { id: "042" } })).toBeNull();
    expect(installationOf({})).toBeNull();
  });
});

describe("X-Hub-Signature-256", () => {
  const secret = "It's a Secret to Everybody";
  const body = "Hello, World!";
  // GitHub's own example (docs: "Validating webhook deliveries").
  const docs = "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17";

  it("accepts GitHub's documented example", async () => {
    expect(await verifySignature(secret, { "x-hub-signature-256": docs }, body)).toBe(true);
    expect(await verifySignature(secret, new Headers({ "X-Hub-Signature-256": docs }), new TextEncoder().encode(body))).toBe(true);
  });

  it("accepts a signature in capitals and with spaces around it", async () => {
    const mac = createHmac("sha256", secret).update(body).digest("hex").toUpperCase();
    expect(await verifySignature(secret, { "x-hub-signature-256": ` SHA256=${mac} ` }, body)).toBe(true);
  });

  it("refuses a wrong secret, a changed body, a missing or malformed header, and no secret", async () => {
    expect(await verifySignature("other", { "x-hub-signature-256": docs }, body)).toBe(false);
    expect(await verifySignature(secret, { "x-hub-signature-256": docs }, body + " ")).toBe(false);
    expect(await verifySignature(secret, {}, body)).toBe(false);
    expect(await verifySignature(secret, { "x-hub-signature-256": docs.slice(0, -1) }, body)).toBe(false);
    expect(await verifySignature(secret, { "x-hub-signature-256": docs.replace("sha256=", "sha1=") }, body)).toBe(false);
    expect(await verifySignature("", { "x-hub-signature-256": docs }, body)).toBe(false);
    expect(await verifySignature(null, { "x-hub-signature-256": docs }, body)).toBe(false);
  });
});
