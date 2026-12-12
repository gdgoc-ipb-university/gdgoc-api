import { afterEach, beforeEach } from "bun:test";
import { fakeBucket, type FakeBucket } from "../../../test/r2";
import { at, leagueTests } from "./teams.testing";
import type { ApiTest } from "../../../test/api";
import { testConfig } from "../../../test/config";
import { jobHandlers } from "../../jobs/handlers";

export const objectKey = (url: string) => decodeURIComponent(new URL(url).pathname.slice("/league-submissions/".length));

/** Run even delayed cleanups, but never a reservation the winning settlement cancelled. */
export async function purgeAll(t: ApiTest, bucket: FakeBucket) {
  const config = testConfig({ ...bucket.env, LEAGUE_SUBMISSIONS_BUCKET: "league-submissions" });
  const jobs = await t.database.db.$client`select data from pgboss.job where name = 'leagueDocuments.purge' and state = 'created'`;
  for (const { data } of jobs) {
    await jobHandlers["leagueDocuments.purge"]!({ db: t.database.db, config, signal: new AbortController().signal }, data);
  }
}

export function fileTests(iso: string) {
  const init = leagueTests();
  let bucket: FakeBucket;
  beforeEach(() => {
    at(iso);
    bucket = fakeBucket("league-submissions");
  });
  afterEach(() => bucket.stop());
  return {
    setup: (env: Record<string, string> = {}) => init({ ...bucket.env, LEAGUE_SUBMISSIONS_BUCKET: "league-submissions", ...env }),
    store: () => bucket,
  };
}

export async function put(url: string, bytes: Uint8Array, type = "application/pdf") {
  const response = await fetch(url, { method: "PUT", body: bytes as BodyInit, headers: { "content-type": type } });
  if (!response.ok) throw new Error("PUT " + response.status);
}

export const pdf = (size = 2048) => { const bytes = new Uint8Array(size).fill(0x20); bytes.set(new TextEncoder().encode("%PDF-1.7\n")); return bytes; };
/** A PNG header that says `width` × `height`, padded to `size` bytes. */
export function png(width: number, height: number, size = 4096) {
  const bytes = new Uint8Array(size);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52]);
  new DataView(bytes.buffer).setUint32(16, width); new DataView(bytes.buffer).setUint32(20, height);
  return bytes;
}
export const code = (promise: Promise<unknown>) => promise.then(() => "OK", (error) => error.code as string);
