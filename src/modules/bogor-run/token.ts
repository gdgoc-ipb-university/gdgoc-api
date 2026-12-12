import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

// Same wire format and key derivation as convex/bogorRunToken.ts so an in-flight run survives the switch.
type RunClaim = { v: 2; engine: number; seed: number; issuedAt: number; nonce: string };
const CONTEXT = "gdgoc:bogor-run:token:v1";
export const newNonce = () => randomBytes(16).toString("base64url");

function signature(body: string, secret: string) {
  const key = createHmac("sha256", secret).update(CONTEXT).digest();
  return createHmac("sha256", key).update(body).digest();
}

export function signToken(claim: RunClaim, secret: string) {
  if (!secret) return null;
  const body = Buffer.from(JSON.stringify(claim)).toString("base64url");
  return `${body}.${signature(body, secret).toString("base64url")}`;
}

// Buffer accepts padded and noncanonical encodings. Only accept the exact spelling the signer uses.
export function fromBase64Url(text: string) {
  const bytes = Buffer.from(text, "base64url");
  return bytes.toString("base64url") === text ? bytes : null;
}

export function verifyToken(token: string, secret: string): RunClaim | null {
  if (!secret || token.length > 256) return null;
  const [body, sig, extra] = token.split(".");
  if (!body || !sig || extra !== undefined) return null;
  const given = fromBase64Url(sig);
  if (given?.length !== 32 || !timingSafeEqual(given, signature(body, secret))) return null;
  const bytes = fromBase64Url(body);
  let claim: unknown;
  try { claim = bytes && JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); } catch { return null; }
  if (!claim || typeof claim !== "object") return null;
  const { v, seed, issuedAt, nonce } = claim as Record<string, unknown>, keys = Object.keys(claim);
  const engine = v === 1 ? 1 : (claim as Record<string, unknown>).engine;
  const valid = ((v === 1 && keys.length === 4 && !keys.includes("engine")) || (v === 2 && keys.length === 5 && keys.includes("engine")))
    && Number.isInteger(engine) && (engine as number) >= 1 && (engine as number) <= 1000
    && Number.isInteger(seed) && (seed as number) >= 0 && (seed as number) <= 0xffffffff
    && Number.isSafeInteger(issuedAt) && (issuedAt as number) > 0 && typeof nonce === "string" && /^[A-Za-z0-9_-]{16,64}$/.test(nonce);
  return valid ? { v: 2, engine: engine as number, seed: seed as number, issuedAt: issuedAt as number, nonce: nonce as string } : null;
}
