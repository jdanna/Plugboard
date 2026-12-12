/** The client address of the per-address limits (src/services/ratelimit.ts `clientIp`): an IPv6 address counts as its
 *  /64 prefix. */
import { describe, expect, it } from "vitest";
import { addressKey, clientIp } from "../src/services/ratelimit";

const req = (ip?: string) => new Request("https://x.example/", { headers: ip ? { "cf-connecting-ip": ip } : {} });

describe("the client address of a rate limit", () => {
  it("keeps an IPv4 address as it is", () => {
    expect(clientIp(req("203.0.113.7"))).toBe("203.0.113.7");
    expect(clientIp(req())).toBe("unknown");
  });

  it("gives two addresses of one /64 the same key", () => {
    const a = clientIp(req("2001:db8:1:2:aaaa:bbbb:cccc:dddd"));
    const b = clientIp(req("2001:0DB8:0001:0002::1"));
    expect(a).toBe("2001:db8:1:2::/64");
    expect(b).toBe(a);
    expect(clientIp(req("2001:db8:1:3::1"))).not.toBe(a);
  });

  it("reads the short forms", () => {
    expect(addressKey("::1")).toBe("0:0:0:0::/64");
    expect(addressKey("fe80::1%eth0")).toBe("fe80:0:0:0::/64");
    expect(addressKey("2001:db8::")).toBe("2001:db8:0:0::/64");
  });

  it("maps an IPv4-mapped address to the IPv4 form", () => {
    expect(addressKey("::ffff:192.0.2.1")).toBe("192.0.2.1");
    expect(addressKey("::FFFF:c000:0201")).toBe("192.0.2.1");
  });

  it("keeps text that is no address as it is", () => {
    expect(addressKey("1:2:3")).toBe("1:2:3");
    expect(addressKey("1::2::3")).toBe("1::2::3");
    expect(addressKey("zz::1")).toBe("zz::1");
  });
});
