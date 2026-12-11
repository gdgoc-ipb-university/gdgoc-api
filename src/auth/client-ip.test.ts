import { describe, expect, it } from "bun:test";
import { CLIENT_IP_HEADER } from "../../packages/shared/src/lib/client-ip";
import { FORWARD_KEY_HEADER, withTrustedClientIp } from "./client-ip";

const key = "forward-key-shared-with-gdgoc-web";
const request = (headers: Record<string, string>) => new Request("http://localhost/api/auth/sign-in/social", { method: "POST", headers, body: "{}" });

describe("the member's IP", () => {
  it("believes the IP gdgoc-web's forward sends with the key, and keeps the key from Better Auth", () => {
    const seen = withTrustedClientIp(request({ [FORWARD_KEY_HEADER]: key, [CLIENT_IP_HEADER]: "203.0.113.7", "cf-connecting-ip": "198.51.100.1" }), key);
    expect(seen.headers.get(CLIENT_IP_HEADER)).toBe("203.0.113.7");
    expect(seen.headers.has(FORWARD_KEY_HEADER)).toBe(false);
  });

  it("uses Cloudflare's address when a direct caller sends its own IP, with no key or a wrong one (gdgoc-web #330)", () => {
    const sends: Record<string, string>[] = [{}, { [FORWARD_KEY_HEADER]: "guess" }];
    for (const sent of sends) {
      const seen = withTrustedClientIp(request({ ...sent, [CLIENT_IP_HEADER]: "203.0.113.99", "cf-connecting-ip": "198.51.100.1" }), key);
      expect(seen.headers.get(CLIENT_IP_HEADER)).toBe("198.51.100.1");
    }
  });

  it("believes no forwarded IP at all while the API has no key", () => {
    const seen = withTrustedClientIp(request({ [FORWARD_KEY_HEADER]: "", [CLIENT_IP_HEADER]: "203.0.113.99", "cf-connecting-ip": "198.51.100.1" }), undefined);
    expect(seen.headers.get(CLIENT_IP_HEADER)).toBe("198.51.100.1");
  });

  it("drops a value that isn't an address, rather than passing it on", () => {
    const seen = withTrustedClientIp(request({ "cf-connecting-ip": "**bold** <@everyone>" }), key);
    expect(seen.headers.has(CLIENT_IP_HEADER)).toBe(false);
  });

  it("keeps the request's method and body", async () => {
    const seen = withTrustedClientIp(request({ "cf-connecting-ip": "198.51.100.1" }), key);
    expect(seen.method).toBe("POST");
    expect(await seen.text()).toBe("{}");
  });
});
