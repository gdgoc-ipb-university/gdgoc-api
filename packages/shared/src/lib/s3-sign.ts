/**
 * Signed addresses for an S3-compatible bucket, for Tech League's submission files in Cloudflare R2 (#180, PRD 8.6):
 * AWS Signature Version 4 in the query string ("presigned URLs"), on WebCrypto, so it runs in a Convex action with no
 * SDK. The bucket stays private: the browser uploads with a `PUT` address that works for a few minutes, and staff
 * download with a `GET` address of the same kind. R2 takes presigned `GET`, `HEAD`, `PUT` and `DELETE` on its S3 API
 * host only, with region `auto`; it has no form `POST`, so the upload is a `PUT`.
 *
 * A header listed in `headers` is part of the signature: the request must send exactly that value, or the bucket
 * answers 403. That is how an upload address is tied to one content type and one size.
 */

export type BucketConfig = { endpoint: string; bucket: string; accessKeyId: string; secretAccessKey: string; region: string };

type BucketEnv = { R2_ACCOUNT_ID?: string; R2_ACCESS_KEY_ID?: string; R2_SECRET_ACCESS_KEY?: string; LEAGUE_SUBMISSIONS_BUCKET?: string; R2_ENDPOINT?: string };

/**
 * The submissions bucket from Convex env, or null while any of the account, the key pair or the bucket's name is unset:
 * file uploads are then not ready. `R2_ENDPOINT` replaces the account's S3 API host, for a local stand-in or a
 * jurisdiction endpoint.
 */
export function bucketConfig(env: BucketEnv): BucketConfig | null {
  const [account, accessKeyId, secretAccessKey, bucket, custom] = [env.R2_ACCOUNT_ID, env.R2_ACCESS_KEY_ID, env.R2_SECRET_ACCESS_KEY, env.LEAGUE_SUBMISSIONS_BUCKET, env.R2_ENDPOINT].map((value) => value?.trim() ?? "");
  if (!accessKeyId || !secretAccessKey || !bucket || !(account || custom)) return null;
  return { endpoint: (custom || `https://${account}.r2.cloudflarestorage.com`).replace(/\/+$/, ""), bucket, accessKeyId, secretAccessKey, region: "auto" };
}

const encoder = new TextEncoder();
const hex = (bytes: ArrayBuffer) => [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
/** RFC 3986 encoding, as SigV4 wants it: everything but letters, digits, `-`, `_`, `.` and `~`. */
const encode = (value: string) => encodeURIComponent(value).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);

async function hmac(key: ArrayBuffer | Uint8Array, text: string) {
  const imported = await crypto.subtle.importKey("raw", key as BufferSource, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", imported, encoder.encode(text));
}

export async function sha256Hex(data: ArrayBuffer | Uint8Array) {
  return hex(await crypto.subtle.digest("SHA-256", data as BufferSource));
}

export type PresignRequest = {
  method: "GET" | "PUT" | "HEAD" | "DELETE";
  /** The object's key inside the bucket, without a leading slash. */
  key: string;
  /** How long the address works, in seconds: 1 to 604800. */
  expiresIn: number;
  /** When it is signed, in milliseconds. */
  now: number;
  /** Request headers the signature covers, besides `host`. */
  headers?: Record<string, string>;
  /** Extra query parameters, such as `response-content-disposition` on a download. */
  query?: Record<string, string>;
};

/** A presigned, path-style address for one object: `<endpoint>/<bucket>/<key>?X-Amz-…`. */
export async function presign(config: BucketConfig, request: PresignRequest) {
  const url = new URL(config.endpoint);
  const path = `${url.pathname.replace(/\/+$/, "")}/${[config.bucket, ...request.key.split("/")].filter(Boolean).map(encode).join("/")}`;
  const stamp = new Date(request.now).toISOString().replace(/[-:]|\.\d{3}/g, "");
  const scope = `${stamp.slice(0, 8)}/${config.region}/s3/aws4_request`;
  const headers = Object.entries({ ...request.headers, host: url.host }).map(([name, value]) => [name.toLowerCase(), value.trim().replace(/\s+/g, " ")]).sort(([a], [b]) => a < b ? -1 : 1);
  const signedHeaders = headers.map(([name]) => name).join(";");
  const query = Object.entries({
    ...request.query, "X-Amz-Algorithm": "AWS4-HMAC-SHA256", "X-Amz-Credential": `${config.accessKeyId}/${scope}`, "X-Amz-Date": stamp,
    "X-Amz-Expires": String(Math.min(604800, Math.max(1, Math.floor(request.expiresIn)))), "X-Amz-SignedHeaders": signedHeaders,
  }).map(([name, value]) => `${encode(name)}=${encode(value)}`).sort().join("&");
  const canonical = [request.method, path, query, ...headers.map(([name, value]) => `${name}:${value}`), "", signedHeaders, "UNSIGNED-PAYLOAD"].join("\n");
  const toSign = ["AWS4-HMAC-SHA256", stamp, scope, await sha256Hex(encoder.encode(canonical))].join("\n");
  let key: ArrayBuffer = await hmac(encoder.encode(`AWS4${config.secretAccessKey}`), stamp.slice(0, 8));
  for (const part of [config.region, "s3", "aws4_request"]) key = await hmac(key, part);
  return `${url.origin}${path}?${query}&X-Amz-Signature=${hex(await hmac(key, toSign))}`;
}

/** A `Content-Disposition` that downloads under `name`, for a presigned `GET`'s `response-content-disposition`. */
export const attachment = (name: string) => `attachment; filename="${name.replace(/[^\w.-]/g, "_")}"`;
/** The same, shown in the browser instead of saved, for a preview (#681). */
export const inline = (name: string) => `inline; filename="${name.replace(/[^\w.-]/g, "_")}"`;
