/** Development only: which origins `npm run dev` trusts besides its own (src/lan.ts). */
import { describe, expect, it } from "vitest";
import { sameOrigin } from "../src/api/deps";
import { isLanHost, lanOrigin, trustedOrigin } from "../src/lan";

describe("local-network origins (MODE=dev)", () => {
  it("knows private, loopback and link-local addresses", () => {
    for (const h of ["localhost", "dev.localhost", "box.local", "127.0.0.1", "10.0.0.5", "172.16.0.1", "172.31.255.255", "192.168.1.20",
      "169.254.3.4", "[::1]", "fd12:3456::1", "fe80::1"]) expect(isLanHost(h), h).toBe(true);
    for (const h of ["example.com", "8.8.8.8", "172.32.0.1", "192.169.0.1", "11.0.0.1", "acme.plugboard.cc", "192.168.1.evil.com"])
      expect(isLanHost(h), h).toBe(false);
  });

  it("trusts a LAN origin only when asked", () => {
    expect(lanOrigin("http://192.168.1.20:8787/x")).toBe("http://192.168.1.20:8787");
    expect(lanOrigin("https://evil.example")).toBeNull();
    expect(lanOrigin("javascript:alert(1)")).toBeNull();
    expect(sameOrigin("http://192.168.1.20:8787", "localhost:8787", "http://localhost:8787")).toBe(false);
    expect(sameOrigin("http://192.168.1.20:8787", "localhost:8787", "http://localhost:8787", { MODE: "dev" })).toBe(true);
    expect(sameOrigin("https://evil.example", "localhost:8787", "http://localhost:8787", { MODE: "dev" })).toBe(false);
    expect(sameOrigin("http://192.168.1.20:8787", "localhost:8787", "http://localhost:8787", { MODE: "saas" })).toBe(false);
  });

  it("per mode: dev any LAN origin, selfhost TRUSTED_ORIGINS (and LAN with DEV_SEED), saas none", () => {
    const lan = "http://192.168.1.20:8787";
    expect(trustedOrigin({ MODE: "dev" }, lan)).toBe(lan);
    expect(trustedOrigin({ MODE: "saas", TRUSTED_ORIGINS: lan }, lan)).toBeNull();
    expect(trustedOrigin({ MODE: "selfhost" }, lan)).toBeNull();
    expect(trustedOrigin({ MODE: "selfhost", DEV_SEED: "true" }, lan)).toBe(lan);
    const env = { MODE: "selfhost", TRUSTED_ORIGINS: "https://work.example.com, http://10.0.0.9:8080/" };
    expect(trustedOrigin(env, "https://work.example.com")).toBe("https://work.example.com");
    expect(trustedOrigin(env, "http://10.0.0.9:8080")).toBe("http://10.0.0.9:8080");
    expect(trustedOrigin(env, "https://evil.example")).toBeNull();
    expect(trustedOrigin(env, lan)).toBeNull();
    expect(trustedOrigin(env, "not a url")).toBeNull();
  });
});
