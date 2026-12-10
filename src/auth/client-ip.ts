import { timingSafeEqual } from "node:crypto";
import { CLIENT_IP_HEADER } from "../../packages/shared/src/lib/client-ip";
import { safeIp } from "../../packages/shared/src/lib/incident-alert";

/** Sent by gdgoc-web's `/api/auth` forward with AUTH_FORWARD_KEY, so its CLIENT_IP_HEADER can be believed. */
export const FORWARD_KEY_HEADER = "x-gdgoc-forward-key";

/**
 * The request as Better Auth and the incident alerts should see it: CLIENT_IP_HEADER holding the member's IP, decided
 * here, never by the caller (closes gdgoc-web #330, where a direct caller could pick its own rate-limit bucket).
 * - From gdgoc-web's forward, with the forward key: the IP the site's route read from Cloudflare.
 * - From anyone else: `cf-connecting-ip`, which Cloudflare sets on the tunnel the API is only reachable through.
 * The forward key never reaches Better Auth.
 */
export function withTrustedClientIp(request: Request, forwardKey: string | undefined): Request {
  const headers = new Headers(request.headers);
  const forwarded = matches(headers.get(FORWARD_KEY_HEADER), forwardKey);
  const ip = forwarded ? safeIp(headers.get(CLIENT_IP_HEADER)) : safeIp(headers.get("cf-connecting-ip"));
  headers.delete(FORWARD_KEY_HEADER);
  headers.delete(CLIENT_IP_HEADER);
  if (ip) headers.set(CLIENT_IP_HEADER, ip);
  return new Request(request, { headers });
}

/** The key compared in constant time, so its bytes can't be guessed one at a time from how long a refusal takes. */
function matches(sent: string | null, key: string | undefined) {
  if (!sent || !key) return false;
  const a = Buffer.from(sent);
  const b = Buffer.from(key);
  return a.length === b.length && timingSafeEqual(a, b);
}
