import { describe, it, expect, setSystemTime } from "bun:test";
import { eq } from "drizzle-orm";
import { submissionLimits } from "../../../packages/shared/src/lib/league-submission";
import { leagueSeason, type LeagueTrack } from "../../../packages/shared/src/lib/league-team";
import { sha256Hex } from "../../../packages/shared/src/lib/s3-sign";
import type { ApiTest as Test } from "../../../test/api";
import { serve } from "../../routes";
import { runMutation } from "../../functions";
import { runJob } from "../../jobs/worker";
import { jobHandlers } from "../../jobs/handlers";
import { reconcileUploads } from "./reconcile-uploads";
import { leagueDocuments, leagueTeamMembers, leagueTeams, leaguePayments, leagueUploads, leagueSubmissions, leagueSubmissionVersions } from "../../db/schema";
import { fileTests, code, pdf, png, put, objectKey, purgeAll } from "./files.testing";
import { uploadDownload } from "./downloads";
import { current, save } from "./submissions";
import { mine } from "./mine";
import { changeTrack } from "./manage";
import { account, type Account } from "./teams.testing";
import { request, confirm, verifyUpload } from "./uploads";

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

async function check(t: Test, uploadId: string) {
  const job = (await t.sent("leagueUploads.verify")).find((item) => item.uploadId === uploadId);
  if (!job) throw Error("Missing verification");
  await verifyUpload({ ...t.deps, signal: new AbortController().signal }, job);
}

async function confirmed(t: Test, captain: Account, uploadId: string) {
  const result = await captain.action(confirm, { uploadId });
  if (!result.checking) return result;
  await check(t, uploadId);
  return captain.action(confirm, { uploadId });
}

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
    expect(one).toMatchObject({ checking: true, file: { uploadId: first.uploadId } });
    expect(two).toEqual(one);
    expect(other).toBe("NOT_FOUND");
    expect(await code(mate.action(uploadDownload, args))).toBe("NOT_FOUND");
    expect(await captain.action(confirm, args)).toEqual(one);
    expect(await t.sent("leagueUploads.verify")).toHaveLength(1);
    expect(reads).toEqual(["HEAD", "PUT"]);
    await check(t, first.uploadId);
    expect(await captain.action(confirm, args)).toEqual(stored);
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
      return [(await confirmed(t, captain, uploadId)).error, (await t.run((db) => db.select().from(leagueUploads).where(eq(leagueUploads.id, uploadId)).then(([row]) => row)))!.status];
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
    const { file } = await confirmed(t, captain, uploadId);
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
    const finish = () => code(confirmed(t, captain, uploadId));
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
      return confirmed(t, captain, uploadId);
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

  it("keeps the snapshot across final storage errors, shutdown and lost jobs, then completes the hand-in", async () => {
    const { t, captain, form } = await ready();
    const queue = "leagueUploads.verify";
    const { uploadId } = form.files[0];
    for (const file of form.files.slice(1)) await confirmed(t, captain, file.uploadId);
    await captain.action(confirm, { uploadId });
    await captain.mutation(save, form);
    const alerts: string[] = [];
    const alert = async (name: string) => { alerts.push(name); };
    const job = { data: { uploadId }, retryCount: 3, retryLimit: 3, signal: new AbortController().signal };
    const lastTry = (deps = t.deps, signal = job.signal) => runJob({ deps, alert }, queue, verifyUpload, { ...job, signal }, false);
    store().onRequest = (req) => req.method === "GET" ? new Response(null, { status: 503 }) : undefined;
    expect(await code(lastTry())).toBe("RETRY");
    expect(await code(lastTry({ ...t.deps, config: { ...t.config, leagueBucket: null } }))).toBe("RETRY");
    await expect(lastTry(t.deps, AbortSignal.abort(new Error("shutdown")))).rejects.toThrow("shutdown");
    await expect(lastTry(t.deps, AbortSignal.abort(new DOMException("timeout", "TimeoutError")))).rejects.toThrow("timeout");
    const offline = { ...t.config.leagueBucket!, endpoint: "http://127.0.0.1:1" };
    expect(await code(lastTry({ ...t.deps, config: { ...t.config, leagueBucket: offline } }))).toBe("RETRY");
    expect(alerts).toEqual(Array(5).fill(queue));
    delete store().onRequest;
    await purgeAll(t, store());
    expect(store().objects.size).toBe(3);
    expect(await captain.action(confirm, { uploadId })).toMatchObject({ checking: true });
    expect((await captain.query(current, {}))?.verification?.error).toBeNull();
    const db = t.deps.db.$client;
    const sweep = () => reconcileUploads({ ...t.deps, alert, signal: job.signal }, {});
    await db`delete from pgboss.job where name = ${queue}`;
    expect(await Promise.all([sweep(), sweep()])).toContainEqual({ sent: 1, overdue: 0 });
    const jobs = await t.sent(queue);
    expect(jobs).toHaveLength(1);
    expect(jobs[0].uploadId).toBe(uploadId);
    await verifyUpload({ ...t.deps, signal: job.signal }, jobs[0]);
    expect(await captain.query(current, {})).toMatchObject({ verification: null, final: { version: 1 } });
  });

  it("reports slow checks including live jobs, leaves delayed retries alone and replaces an expired final try once", async () => {
    const t = await setup({ LEAGUE_VERIFICATION_ALERT_MINUTES: "2" });
    const { captain } = await team(t);
    const { uploadId, url } = await captain.action(request, proposal());
    await put(url, pdf());
    await captain.action(confirm, { uploadId });
    await captain.action(request, proposal()); // a grant awaiting a PUT is never a missed check
    const queue = "leagueUploads.verify";
    const boss = t.deps.boss!;
    const alerts: string[] = [];
    const sweep = () => reconcileUploads({ ...t.deps, signal: new AbortController().signal,
      alert: async (name, error) => { alerts.push(`${name}: ${error}`); } }, {});
    const db = t.deps.db.$client;
    const [job] = await db`select id, expire_seconds from pgboss.job where name = ${queue}`;
    expect(job.expire_seconds).toBe(120);
    setSystemTime(Date.now() + 120_000);
    expect(await sweep()).toEqual({ sent: 0, overdue: 0 });
    expect(alerts).toEqual([]);
    await db`update pgboss.job set state = 'retry', start_after = now() + interval '1 minute' where id = ${job.id}`;
    setSystemTime(Date.now() + 1);
    expect(await sweep()).toEqual({ sent: 0, overdue: 1 });
    expect(alerts[0]).toContain("leagueUploads.reconcile: Error: 1 file checks older than 2 min");
    await db`update pgboss.job set state = 'active', started_on = now() - interval '3 minutes', retry_count = retry_limit where id = ${job.id}`;
    expect(await sweep()).toEqual({ sent: 0, overdue: 1 });
    await boss.supervise(queue);
    expect((await boss.getJobById(queue, job.id))?.state).toBe("failed");
    expect(await sweep()).toEqual({ sent: 1, overdue: 1 });
    expect(await sweep()).toEqual({ sent: 0, overdue: 1 });
    await check(t, uploadId);
    expect(await sweep()).toEqual({ sent: 0, overdue: 0 });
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

  const last = Date.parse("2027-01-06T23:59:59.999+07:00");
  async function ready() {
    const t = await setup();
    const { captain, mate, teamId } = await team(t);
    for (const { id } of [captain, mate]) for (const kind of ["pelajar", "instagram", "twibbon"]) {
      await t.run((db) => db.insert(leagueDocuments).values({ teamId, ownerId: id, kind, season: leagueSeason,
        format: "jpg", key: `${id}/${kind}`, name: kind, type: "image/jpeg", size: 2048, status: "stored", review: "waiting", createdBy: id, createdAt: Date.now() }));
    }
    const send = async (field: string, bytes: Uint8Array) => {
      const type = field === "poster" ? "image/png" : "application/pdf";
      const { uploadId, url } = await captain.action(request, { field, name: field, type, size: bytes.length });
      await put(url, bytes, type);
      return { field, uploadId };
    };
    const files = [await send("proposal", pdf()), await send("poster", png(1080, 1350)), await send("orisinalitas", pdf(1000))];
    const links = [{ field: "repositori", url: "https://github.com/test/test" }, { field: "video", url: "https://youtu.be/demo" }, { field: "aplikasi", url: "https://example.org/" }];
    return { t, captain, mate, teamId, send, form: { base: 0, accepted: true, links, files } };
  }

  it("freezes the complete explicit last-millisecond form and publishes once after delayed concurrent checks", async () => {
    const { t, captain, mate, form } = await ready();
    setSystemTime(last);
    await expect(captain.mutation(save, form)).rejects.toMatchObject({ code: "VALIDATION" });
    for (const { uploadId } of form.files) await captain.action(confirm, { uploadId });
    await expect(captain.mutation(save, { ...form, accepted: false })).rejects.toMatchObject({ code: "VALIDATION" });
    await expect(mate.mutation(save, form)).rejects.toMatchObject({ code: "FORBIDDEN" });
    const extra = { field: "proposal", uploadId: "missing" };
    expect(await code(captain.mutation(save, { ...form, files: [...form.files, extra] }))).toBe("VALIDATION");
    const post = new Request("http://localhost/leagueSubmissions/save", { method: "POST", headers: { origin: t.config.siteUrl } });
    const submit = serve({ ...t.deps, identityOf: async () => {
      setSystemTime(last + 1);
      return { subject: captain.id };
    } }, save);
    const answer = await submit({ request: post, body: form });
    expect(answer).toEqual({ pending: true, submittedAt: last });
    const changed = { ...form, links: form.links.slice(1) };
    expect(await captain.mutation(save, form)).toEqual(answer);
    expect(await code(captain.mutation(save, changed))).toBe("CLOSED");
    expect(await mate.query(current, {})).toMatchObject({ verification: { submittedAt: last, error: null }, final: null });
    expect(await mate.query(mine, {})).toMatchObject({ team: { trackLocked: true, works: { verification: "checking", submittedAt: null } } });
    expect(await code(captain.mutation(changeTrack, { track: "uiux" }))).toBe("LOCKED");
    setSystemTime(last + 3_700_000);
    await purgeAll(t, store());
    await check(t, form.files[0].uploadId);
    expect((await captain.query(current, {}))?.final).toBeNull();
    await Promise.all(form.files.slice(1).map(({ uploadId }) => check(t, uploadId)));
    await check(t, form.files[1].uploadId);
    const view = await mate.query(current, {});
    expect(view).toMatchObject({ verification: null, final: { version: 1, submittedAt: last, receipt: expect.any(String) } });
    expect(view?.final?.files.map((file) => file.uploadedAt)).toEqual([last, last, last]);
    expect(await t.run((db) => db.select().from(leagueSubmissionVersions))).toHaveLength(1);
  });

  it("keeps a complete hand-in after an invalid edit and refuses a duplicate discovered by the worker", async () => {
    const { t, captain, form, send } = await ready();
    form.files[2] = await send("orisinalitas", pdf());
    for (const { uploadId } of form.files) await captain.action(confirm, { uploadId });
    await captain.mutation(save, form);
    expect(await code(captain.mutation(save, { ...form, links: form.links.slice(1) }))).toBe("INCOMPLETE");
    for (const { uploadId } of form.files) await check(t, uploadId);
    expect(await captain.query(current, {})).toMatchObject({ verification: { error: expect.stringContaining("sama persis") }, final: null });
  });

  it("takes the latest timely replacement, not a slower save or an obsolete file verdict", async () => {
    const { t, captain, form, send } = await ready();
    const replacement = await send("poster", png(1080, 1350));
    const bad = await send("poster", png(800, 1000));
    const withPoster = (item: typeof bad) => ({ ...form, files: form.files.map((f) => f.field === "poster" ? item : f) });
    const first = withPoster(bad), second = withPoster(replacement);
    setSystemTime(last - 2);
    for (const { uploadId } of [...first.files, replacement]) await captain.action(confirm, { uploadId });
    await captain.mutation(save, first);
    setSystemTime(last);
    expect(await captain.mutation(save, second)).toEqual({ pending: true, submittedAt: last });
    setSystemTime(last + 1);
    expect(await runMutation(t.deps, { subject: captain.id }, save, first, last - 1)).toMatchObject({ pending: true });
    expect(await code(captain.mutation(save, first))).toBe("CLOSED");
    await check(t, bad.uploadId);
    expect((await captain.query(current, {}))?.verification).toMatchObject({ submittedAt: last, error: null });
    for (const { uploadId } of second.files) await check(t, uploadId);
    const view = await captain.query(current, {});
    expect(view?.final?.submittedAt).toBe(last);
    expect(view?.final?.files.find((f) => f.field === "poster")?.uploadId).toBe(replacement.uploadId);
    expect(view?.final?.version).toBe(1);
  });

  it.each([
    { valid: [true, true, true], order: [2, 1, 0], winner: 2 },
    { valid: [true, true, false], order: [0, 1, 2], winner: 1 },
    { valid: [true, false, false], order: [2, 1, 0], winner: 0 },
    { valid: [true, false, false], order: [0, 2, 1], winner: 0 },
    { valid: [false, false, false], order: [2, 0, 1], winner: -1 },
  ])("publishes only the newest passing timely form: %j", async ({ valid, order, winner }) => {
    const { t, captain, form, send } = await ready();
    for (const { field, uploadId } of form.files) if (field !== "poster") await confirmed(t, captain, uploadId);
    const posters: typeof form.files = [];
    for (const ok of valid) {
      const item = await send("poster", ok ? png(1080, 1350) : png(800, 1000));
      await captain.action(confirm, { uploadId: item.uploadId });
      posters.push(item);
    }
    // B finishes authentication after C. All three reached the server by close.
    setSystemTime(last + 1);
    for (const i of [0, 2, 1]) {
      const files = form.files.map((f) => f.field === "poster" ? posters[i] : f);
      expect(await runMutation(t.deps, { subject: captain.id }, save, { ...form, files }, last - 2 + i)).toMatchObject({ pending: true });
    }
    const done = new Set<number>();
    for (const i of order) {
      await check(t, posters[i].uploadId);
      done.add(i);
      const view = await captain.query(current, {});
      if (winner >= 0 && valid.every((_, j) => j < winner || done.has(j))) {
        expect(view?.final).toMatchObject({ version: 1, submittedAt: last - 2 + winner });
        expect(view?.final?.files.find((f) => f.field === "poster")?.uploadId).toBe(posters[winner].uploadId);
      } else expect(view?.final).toBeNull();
      if (done.has(2) && !valid[2] && !done.has(1)) expect(view?.verification?.refused).toContain("800 × 1000");
    }
    if (winner !== 2) expect((await captain.query(current, {}))?.verification?.error).toContain("800 × 1000");
    expect(await t.run((db) => db.select().from(leagueSubmissionVersions))).toHaveLength(winner === -1 ? 0 : 1);
  });

  it("requeues and alerts on a fully settled hand-in without racing live work or replaying a receipt", async () => {
    const { t, captain, teamId, form } = await ready();
    setSystemTime(last);
    for (const { uploadId } of form.files) await captain.action(confirm, { uploadId });
    await captain.mutation(save, form);
    const [team] = await t.run((db) => db.select().from(leagueTeams).where(eq(leagueTeams.id, teamId)));
    const ctx = { ...t.deps, signal: new AbortController().signal };
    const alerts: string[] = [];
    const sweep = () => reconcileUploads({ ...ctx, alert: async (_, error) => { alerts.push(String(error)); } }, {});
    expect(await sweep()).toEqual({ sent: 0, overdue: 0 });
    for (const { uploadId } of form.files) await check(t, uploadId);
    await t.run(async (db) => {
      await db.delete(leagueSubmissionVersions).where(eq(leagueSubmissionVersions.teamId, teamId));
      await db.update(leagueTeams).set({ handoff: team.handoff, submittedAt: null }).where(eq(leagueTeams.id, teamId));
    });
    setSystemTime(last + 300_001);
    expect(await sweep()).toEqual({ sent: 1, overdue: 1 });
    expect(alerts[0]).toContain("1 overdue hand-ins");
    expect(await sweep()).toEqual({ sent: 0, overdue: 1 });
    const queue = "leagueSubmissions.finish";
    const [job] = await t.sent(queue);
    expect(job.teamId).toBe(teamId);
    await jobHandlers[queue]!(ctx, job);
    await jobHandlers[queue]!(ctx, job);
    expect((await captain.query(current, {}))?.final).toMatchObject({ version: 1, submittedAt: last });
    expect(await sweep()).toEqual({ sent: 0, overdue: 0 });
  });

  it("accepts the new arrival if the old receipt is published during authentication", async () => {
    const { t, captain, form } = await ready();
    setSystemTime(last - 1);
    for (const { uploadId } of form.files) await captain.action(confirm, { uploadId });
    await captain.mutation(save, form);
    setSystemTime(last + 1);
    for (const { uploadId } of form.files) await check(t, uploadId);
    const newer = { ...form, links: [...form.links.slice(0, 2), { field: "aplikasi", url: "https://example.org/new" }] };
    expect(await runMutation(t.deps, { subject: captain.id }, save, newer, last)).toMatchObject({ version: 2, submittedAt: last });
  });

  it("does not turn an on-time confirmation into a late hand-in", async () => {
    const { t, captain, form } = await ready();
    setSystemTime(last);
    for (const { uploadId } of form.files) await captain.action(confirm, { uploadId });
    setSystemTime(last + 1);
    expect(await code(captain.mutation(save, form))).toBe("CLOSED");
    for (const { uploadId } of form.files) await check(t, uploadId);
    expect(await captain.query(current, {})).toMatchObject({ verification: null, final: null });
  });

  it.each([false, true])("reports a rejected pending form without changing the earlier receipt (previous: %s)", async (previous) => {
    const { t, captain, mate, form, send } = await ready();
    for (const { uploadId } of form.files) await confirmed(t, captain, uploadId);
    const original = previous ? await captain.mutation(save, form) : null;
    const bad = await send("poster", png(800, 1000));
    setSystemTime(last);
    await captain.action(confirm, { uploadId: bad.uploadId });
    const files = form.files.map((f) => f.field === "poster" ? bad : f);
    await captain.mutation(save, { ...form, base: previous ? 1 : 0, files });
    setSystemTime(last + 1);
    await check(t, bad.uploadId);
    const view = await mate.query(current, {});
    expect(view?.verification?.error).toContain("800 × 1000");
    expect(view?.verification?.form).toBeNull();
    const recovery = (await captain.query(current, {}))?.verification?.form;
    expect(recovery?.files.map((f) => f.uploadId)).toEqual(files.filter((f) => f.field !== "poster").map((f) => f.uploadId));
    expect(recovery?.files.some((f) => "key" in f)).toBe(false);
    expect(recovery?.links).toContainEqual(form.links[1]);
    expect(await mate.query(mine, {})).toMatchObject({ team: { trackLocked: previous, works: { verification: "failed" } } });
    expect(view?.final?.receipt ?? null).toBe(original?.receipt ?? null);
    expect(await code(captain.mutation(save, { ...form, files }))).toBe("CLOSED");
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
