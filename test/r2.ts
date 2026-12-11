// A stand-in for an R2 bucket on 127.0.0.1, for tests of presigned uploads, reads and deletes. It keeps objects in
// memory, answers path-style `/<bucket>/<key>` requests only when they carry a signature, and stores the content type
// a PUT was sent with, as R2 does. `R2_ENDPOINT` points the API's signer at it (packages/shared/src/lib/s3-sign.ts).

export type FakeBucket = {
  /** The variables that make `config.photoBucket` this bucket; spread them into `apiTest`'s env. */
  env: Record<string, string>;
  objects: Map<string, { body: Uint8Array<ArrayBuffer>; type: string }>;
  /** While set, every DELETE answers 500, as an outage would. */
  failDeletes: boolean;
  stop(): void;
};

export function fakeBucket(bucket = "test-photos"): FakeBucket {
  const objects = new Map<string, { body: Uint8Array<ArrayBuffer>; type: string }>();
  const fake: FakeBucket = { env: {}, objects, failDeletes: false, stop: () => server.stop(true) };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      const prefix = `/${bucket}/`;
      if (!url.searchParams.has("X-Amz-Signature") || !url.pathname.startsWith(prefix)) return new Response(null, { status: 403 });
      const key = decodeURIComponent(url.pathname.slice(prefix.length));
      const object = objects.get(key);
      if (request.method === "PUT") {
        objects.set(key, { body: new Uint8Array(await request.arrayBuffer()), type: request.headers.get("content-type") ?? "application/octet-stream" });
        return new Response(null, { status: 200 });
      }
      if (request.method === "DELETE") {
        if (fake.failDeletes) return new Response(null, { status: 500 });
        objects.delete(key);
        return new Response(null, { status: 204 });
      }
      if (!object) return new Response(null, { status: 404 });
      return new Response(request.method === "HEAD" ? null : object.body, { headers: { "content-type": object.type, "content-length": String(object.body.length) } });
    },
  });
  fake.env = {
    R2_ENDPOINT: `http://127.0.0.1:${server.port}`, R2_ACCESS_KEY_ID: "test-key", R2_SECRET_ACCESS_KEY: "test-secret", MEMBER_PHOTOS_BUCKET: bucket,
  };
  return fake;
}
