import { describe, it, expect, setSystemTime } from "bun:test";
import { eq } from "drizzle-orm";
import { submissionLimits } from "../../../packages/shared/src/lib/league-submission";
import { leagueSeason, type LeagueTrack } from "../../../packages/shared/src/lib/league-team";
import { sha256Hex } from "../../../packages/shared/src/lib/s3-sign";
import type { ApiTest as Test } from "../../../test/api";
import { serve } from "../../routes";
import { leagueTeamMembers, leagueTeams, leaguePayments, leagueUploads, leagueSubmissions, leagueSubmissionVersions } from "../../db/schema";
import { fileTests, code, pdf, png, put, objectKey, purgeAll } from "./files.testing";
import { uploadDownload } from "./downloads";
import { current } from "./submissions";
import { account } from "./teams.testing";
import { request, confirm } from "./uploads";

const { setup, store } = fileTests("2026-12-22T10:00:00+07:00");

/** A team of a captain and one teammate, paid unless `paid` is false. */
async function team(t: Test, track: LeagueTrack = "software", paid = true) {
  const [captain, mate] = [await account(t, `kapten-${track}@example.com`), await account(t, `anggota-${track}@example.com`)];
  const now = Date.now();
  const teamId = await t.run(async (db) => {
    const [{ id }] = await db.insert(leagueTeams).values({ season: leagueSeason, name: `Tim ${track}`, track, code: "K7M2Q9XA", inviteToken: "INVITE23", captainId: captain.id, createdBy: captain.id, createdAt: now, updatedAt: now }).returning({ id: leagueTeams.id });
    for (const owner of [captain, mate]) await db.insert(leagueTeamMembers).values({ teamId: id, season: leagueSeason, ownerId: owner.id, joinedAt: now });
    if (paid) await db.insert(leaguePayments).values({ teamId: id, season: leagueSeason, reference: "TL23456789ABCDEFGHJK", status: "paid", method: "qris", amount: 79000, wave: "regular", startedBy: captain.id, createdAt: now, updatedAt: now, paidAt: now });
    return id;
  });
  return { captain, mate, teamId };
}

const proposal = (size = 2048) => ({ field: "proposal", name: "SoftDev_Tim_Kapten_Proposal.pdf", type: "application/pdf", size });

describe("Tech League submission files", () => {
  it("signs a five-minute upload without the judging code, for one type and one size", async () => {
    const t = await setup();
    const { captain, teamId } = await team(t);
    const { url, uploadId } = await captain.action(request, proposal());
    const address = new URL(url);
    expect(address.origin).toBe(store().env.R2_ENDPOINT!);
    expect(url).not.toContain("K7M2Q9XA");
    expect(await captain.query(current, {})).toMatchObject({ uploadsReady: true, draft: null });
    expect(Object.fromEntries(address.searchParams)).toMatchObject({ "X-Amz-Expires": "300", "X-Amz-SignedHeaders": "content-length;content-type;host", "X-Amz-Credential": "test-key/20261222/auto/s3/aws4_request" });
    // The database keeps the key and what was declared, pending until the server has read the object; nothing is handed in.
    expect(await t.run((db) => db.select().from(leagueUploads).where(eq(leagueUploads.id, uploadId)).then(([row]) => row))).toMatchObject({ teamId, field: "proposal", format: "pdf", name: "SoftDev_Tim_Kapten_Proposal.pdf", type: "application/pdf", size: 2048, status: "pending", createdBy: captain.id });
  });

  it("refuses the wrong type, size, field or caller before signing anything", async () => {
    const t = await setup();
    const { captain, mate } = await team(t);
    const unpaid = await team(t, "uiux", false);
    expect(await code(captain.action(request, { ...proposal(), type: "image/png" }))).toBe("VALIDATION");
    expect(await code(captain.action(request, proposal(10 * 1024 * 1024 + 1)))).toBe("VALIDATION");
    expect(await code(captain.action(request, { ...proposal(), field: "bmc" }))).toBe("VALIDATION");
    expect(await code(captain.action(request, { ...proposal(), field: "repositori" }))).toBe("VALIDATION");
    expect(await code(mate.action(request, proposal()))).toBe("FORBIDDEN");
    expect(await code(unpaid.captain.action(request, proposal()))).toBe("NOT_REGISTERED");
    setSystemTime(Date.parse("2027-01-07T00:00:00+07:00"));
    expect(await code(captain.action(request, proposal()))).toBe("CLOSED");
    expect(await t.run((db) => db.select().from(leagueUploads))).toEqual([]);
  });

  it("judges opening and confirming separately, even when settlement finishes after midnight WIB", async () => {
    const t = await setup();
    const { captain } = await team(t);
    const last = Date.parse("2027-01-06T23:59:59.999+07:00");
    setSystemTime(last - 1000);
    const first = await captain.action(request, proposal());
    await put(first.url, pdf());
    const deps = { ...t.deps, identityOf: async () => {
      setSystemTime(last + 1);
      return { subject: captain.id };
    } };
    const post = new Request("http://localhost/leagueUploads/confirm", { method: "POST", headers: { origin: t.config.siteUrl } });
    const finish = serve(deps, confirm);
    const open = serve(deps, request);
    setSystemTime(last);
    const result = await finish({ request: post, body: { uploadId: first.uploadId } });
    expect(result.file).toMatchObject({ uploadId: first.uploadId, uploadedAt: last });
    const [row] = await t.run((db) => db.select().from(leagueUploads).where(eq(leagueUploads.id, first.uploadId)));
    expect(row.checkedAt).toBe(last);
    setSystemTime(last);
    const second = await open({ request: post, body: proposal() });
    await expect(finish({ request: post, body: { uploadId: second.uploadId } })).rejects.toMatchObject({ code: "CLOSED" });
    await put(second.url, pdf());
    await expect(finish({ request: post, body: { uploadId: second.uploadId } })).rejects.toMatchObject({ code: "CLOSED" });
    await expect(open({ request: post, body: proposal() })).rejects.toMatchObject({ code: "CLOSED" });
  });

  it("reuses a lost grant only for the same captain, selection and still-writable object", async () => {
    const t = await setup();
    const { captain } = await team(t);
    const args = { ...proposal(), requestId: crypto.randomUUID() };
    const [first, retry] = await Promise.all([captain.action(request, args), captain.action(request, args)]);
    expect(first.uploadId).toBe(retry.uploadId);
    setSystemTime(Date.now() + 310_000);
    const renewed = await captain.action(request, args);
    expect(renewed.uploadId).toBe(first.uploadId);
    expect(renewed.url).not.toBe(first.url);
    expect(objectKey(renewed.url)).toBe(objectKey(first.url));
    expect(await t.sent("leagueDocuments.purge")).toHaveLength(1);
    expect(await code(captain.action(request, { ...args, size: 1024 }))).toBe("CONFLICT");
    await put(renewed.url, pdf());
    await captain.action(confirm, { uploadId: first.uploadId });
    expect(await code(captain.action(request, args))).toBe("CONFLICT");
    expect((await captain.action(request, { ...args, requestId: crypto.randomUUID() })).uploadId).not.toBe(first.uploadId);
  });

  it("says uploads are not ready while the bucket is unset", async () => {
    const t = await setup({ R2_SECRET_ACCESS_KEY: "" });
    const { captain } = await team(t);
    await expect(captain.action(request, proposal())).rejects.toMatchObject({ code: "UPLOADS_OFF", message: expect.stringContaining("belum siap") });
    expect(await captain.query(current, {})).toMatchObject({ uploadsReady: false });
  });

  it("stores a file only after reading it back, its size, its bytes and its hash, and hands it in only when a save names it", async () => {
    const t = await setup();
    const { captain, mate } = await team(t);
    const first = await captain.action(request, proposal());
    expect(await code(captain.action(confirm, { uploadId: first.uploadId }))).toBe("RETRY");
    expect(await code(mate.action(confirm, { uploadId: first.uploadId }))).toBe("NOT_FOUND");
    const bytes = pdf();
    await put(first.url, bytes);
    const stored = { file: { field: "proposal", uploadId: first.uploadId, name: "SoftDev_Tim_Kapten_Proposal.pdf", size: 2048, type: "application/pdf", sha256: await sha256Hex(bytes), uploadedAt: Date.now() } };
    const args = { uploadId: first.uploadId };
    const reads: string[] = [];
    store().onRequest = (req) => { reads.push(req.method); };
    const [one, two, other] = await Promise.all([captain.action(confirm, args), captain.action(confirm, args), code(mate.action(confirm, args))]);
    expect([one, two, other]).toEqual([stored, stored, "NOT_FOUND"]);
    expect(reads).toEqual(["HEAD", "PUT", "GET"]);
    delete store().onRequest;
    await put(first.url, new Uint8Array(bytes.length));
    expect(await code(t.action(uploadDownload, args))).toBe("NOT_FOUND");
    const url = await mate.action(uploadDownload, args);
    expect(url).not.toContain("K7M2Q9XA");
    expect(Object.fromEntries(new URL(url).searchParams)).toMatchObject({ "X-Amz-Expires": "300", "X-Amz-SignedHeaders": "host",
      "response-content-disposition": 'attachment; filename="SoftDev_Tim_Kapten_Proposal.pdf"' });
    await purgeAll(t, store());
    expect([...store().objects.keys()]).toEqual([objectKey(url)]);
    expect(new Uint8Array(await (await fetch(url)).arrayBuffer())).toEqual(bytes);
    expect(await mate.query(current, {})).toMatchObject({ draft: null, final: null, changed: false });

    // Confirming again answers the same and reads nothing more.
    store().objects.clear();
    expect(await captain.action(confirm, { uploadId: first.uploadId })).toEqual(stored);
    // A stored upload is the form's until a save names it: nothing is handed in, and no draft is written.
    expect(await t.run((db) => db.select().from(leagueSubmissions))).toEqual([]);
    expect(await t.run((db) => db.select().from(leagueSubmissionVersions))).toEqual([]);
  });

  it("refuses a renamed file, a cut-off one, an oversized one and a poster of the wrong size, saying what to fix", async () => {
    const t = await setup();
    const { captain } = await team(t);
    const upload = async (args: { field: string; name: string; type: string; size: number }, bytes: Uint8Array) => {
      const { url, uploadId } = await captain.action(request, args);
      await put(url, bytes, args.type);
      return [(await captain.action(confirm, { uploadId })).error, (await t.run((db) => db.select().from(leagueUploads).where(eq(leagueUploads.id, uploadId)).then(([row]) => row)))!.status];
    };
    const rejected = (problem: RegExp) => [expect.stringMatching(problem), "rejected"];
    const zip = new Uint8Array(2048); zip.set([0x50, 0x4b, 0x03, 0x04]);
    expect(await upload(proposal(), zip)).toEqual(rejected(/bukan PDF/));
    expect(await upload(proposal(), pdf(1000))).toEqual(rejected(/tidak utuh/));
    expect(await upload(proposal(), pdf(10 * 1024 * 1024 + 1))).toEqual(rejected(/melebihi/));
    const poster = { field: "poster", name: "poster.png", type: "image/png", size: 4096 };
    expect(await upload(poster, png(800, 1000))).toEqual(rejected(/800 × 1000/));
    expect(await upload(poster, png(1350, 1350))).toEqual(rejected(/4:5/));
    expect(await t.run(async (db) => (await db.select().from(leagueUploads)).filter((row) => row.status === "stored"))).toEqual([]);
    expect(await upload(poster, png(1080, 1350))).toEqual([undefined, "stored"]);
  });

  it("hashes bounded private ranges even if the original is overwritten during verification", async () => {
    const t = await setup();
    const { captain } = await team(t);
    const bytes = pdf(2 * 1024 * 1024 + 17);
    bytes[bytes.length - 1] = 7;
    const { url, uploadId } = await captain.action(request, proposal(bytes.length));
    await put(url, bytes, "text/plain");
    const bucket = store();
    const reads: Array<[string, string | null]> = [];
    bucket.onRequest = (req, key) => {
      if (req.method !== "GET") return;
      reads.push([key, req.headers.get("range")]);
      bucket.objects.get(objectKey(url))!.body.fill(0);
    };
    const { file } = await captain.action(confirm, { uploadId });
    expect(file?.sha256).toBe(await sha256Hex(bytes));
    await purgeAll(t, bucket);
    const verified = [...bucket.objects.keys()][0];
    expect(verified).toStartWith("league/verified/");
    expect(bucket.objects.get(verified)?.type).toBe("application/pdf");
    expect(reads).toEqual([[verified, "bytes=0-1048575"], [verified, "bytes=1048576-2097151"], [verified, "bytes=2097152-2097168"]]);
  });

  it("leaves races, embedded copy errors, ignored ranges and short reads retryable with no retained orphan", async () => {
    const t = await setup();
    const { captain } = await team(t);
    const { url, uploadId } = await captain.action(request, proposal());
    const bucket = store();
    await put(url, pdf());
    bucket.onRequest = (req) => {
      if (req.method === "PUT") bucket.objects.get(objectKey(url))!.body[100]++;
    };
    const finish = () => code(captain.action(confirm, { uploadId }));
    expect(await finish()).toBe("RETRY");
    bucket.onRequest = (req) => req.method === "PUT" ? new Response("<Error><Code>SlowDown</Code></Error>") : undefined;
    expect(await finish()).toBe("RETRY");
    bucket.onRequest = (req) => req.method === "GET" ? new Response(pdf()) : undefined;
    expect(await finish()).toBe("RETRY");
    bucket.onRequest = (req) => req.method === "GET" ? new Response(pdf(1024), { status: 206, headers: { "content-range": "bytes 0-2047/2048" } }) : undefined;
    expect(await finish()).toBe("RETRY");
    delete bucket.onRequest;
    expect(await finish()).toBe("OK");
    await purgeAll(t, bucket);
    expect(bucket.objects.size).toBe(1);
  });

  it("rejects a wrong-sized PNG from its header and finds a JPEG frame across a metadata boundary", async () => {
    const t = await setup();
    const { captain } = await team(t);
    const reads: Array<string | null> = [];
    store().onRequest = (req) => { if (req.method === "GET") reads.push(req.headers.get("range")); };
    const poster = async (bytes: Uint8Array<ArrayBuffer>, type: string) => {
      const { uploadId, url } = await captain.action(request, { field: "poster", name: "poster", type, size: bytes.length });
      await put(url, bytes, type);
      return captain.action(confirm, { uploadId });
    };
    expect((await poster(png(800, 1000, 512 * 1024), "image/png")).error).toContain("800 × 1000");
    expect(reads).toEqual(["bytes=0-23"]);
    const jpeg = new Uint8Array(256 * 1024);
    jpeg.set([0xff, 0xd8, 0xff, 0xe1, 0xff, 0xf8]);
    jpeg.set([0xff, 0xc2, 0, 17, 8, 5, 70, 4, 56, 3], 65532);
    expect((await poster(jpeg, "image/jpeg")).file?.sha256).toBe(await sha256Hex(jpeg));
    jpeg[65538] = 0;
    expect((await poster(jpeg, "image/jpeg")).error).toContain("1080 × 1280");
  });

  it("opens a legacy coded key through a temporary team copy, leaving the original available to staff", async () => {
    const t = await setup();
    const { captain, mate, teamId } = await team(t);
    const key = "2026-27/K7M2Q9XA/proposal/legacy.pdf";
    const bytes = pdf();
    store().objects.set(key, { body: bytes, type: "application/pdf" });
    const [args] = await t.run((db) => db.insert(leagueUploads).values({ ...proposal(), teamId, season: leagueSeason,
      format: "pdf", key, status: "stored", createdBy: captain.id, createdAt: Date.now() }).returning({ uploadId: leagueUploads.id }));
    const url = await mate.action(uploadDownload, args);
    expect(url).not.toContain("K7M2Q9XA");
    expect(new Uint8Array(await (await fetch(url)).arrayBuffer())).toEqual(bytes);
    await purgeAll(t, store());
    expect([...store().objects.keys()]).toEqual([key]);
    const staff = await account(t, "owner@example.com");
    expect(objectKey(await staff.action(uploadDownload, args))).toBe(key);
  });

  it("limits how many upload addresses a team gets in an hour", async () => {
    const t = await setup();
    const { captain } = await team(t);
    for (let round = 0; round < submissionLimits.uploadsPerHour; round++) await captain.action(request, proposal());
    expect(await code(captain.action(request, proposal()))).toBe("RATE_LIMITED");
    setSystemTime(Date.now() + submissionLimits.windowMs + 1);
    expect(await code(captain.action(request, proposal()))).toBe("OK");
  });
});
