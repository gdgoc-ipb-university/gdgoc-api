import { hostname } from "node:os";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { serializeSignedCookie } from "better-call";
import { migrate } from "drizzle-orm/bun-sql/migrator";
import { leagueSeason as season, type LeagueTrack } from "../packages/shared/src/lib/league-team";
import { fileFormats, leagueWorks } from "../packages/shared/src/lib/league-submission";
import { presign } from "../packages/shared/src/lib/s3-sign";
import { loadConfig } from "../src/config";
import { createDb, type Db } from "../src/db/client";
import { newId } from "../src/db/id";
import type { LeagueWorkFiles, LeagueWorkLinks } from "../src/db/schema/league";
import { authSession, authUser, leagueDocuments, leagueParticipants, leagueTeamMembers, leagueTeams } from "../src/db/schema";
import { createBoss, startWorker } from "../src/jobs/worker";
import { count, duration, offset, percentiles, plan, putTarget } from "./league-load-plan";

type Plan = ReturnType<typeof plan>;
const origin = "http://127.0.0.1:63341", api = "http://127.0.0.1:63340";
const stop = new AbortController();
const { signal } = stop;
const tracks: LeagueTrack[] = ["software", "business", "uiux"];

async function seed(db: Db, secret: string) {
  const captains: { cookie: string; track: LeagueTrack }[] = [];
  const now = Date.now(), date = new Date(now);
  for (let start = 0; start < count; start += 100) {
    signal.throwIfAborted();
    const teams = Array.from({ length: 100 }, (_, i) => ({
      id: newId(), name: `Fixture ${start + i}`, captainId: newId(), track: tracks[(start + i) % tracks.length],
      token: newId(), mate: newId(),
    }));
    const members = teams.flatMap(({ id, captainId, mate }) => [captainId, mate].map((ownerId) => ({ teamId: id, ownerId, season, joinedAt: now })));
    await db.insert(authUser).values(members.map(({ ownerId: id }) => ({ id, name: "Peserta Uji", email: `${id}@example.invalid`, emailVerified: true, createdAt: date, updatedAt: date })));
    await db.insert(authSession).values(teams.map(({ token, captainId }) => ({ id: newId(), token, userId: captainId, expiresAt: new Date(now + 3 * duration), createdAt: date, updatedAt: date })));
    await db.insert(leagueParticipants).values(members.map(({ ownerId }) => ({ ownerId, season, fullName: "Peserta Uji", institutionKind: "campus" as const, campus: "Uji", studyProgram: "Uji", completedAt: now, updatedAt: now })));
    await db.insert(leagueTeams).values(teams.map(({ id, captainId, track, name }) => ({ id, captainId, track, name, season,
      code: newId().slice(0, 8), inviteToken: newId().slice(0, 8), createdBy: captainId, createdAt: now, updatedAt: now,
      registration: { paid: true, importedAt: now, importedBy: "fixture" },
    })));
    await db.insert(leagueTeamMembers).values(members);
    await db.insert(leagueDocuments).values(members.flatMap(({ ownerId, teamId }) => ["pelajar", "instagram", "twibbon"].map((kind) => ({
      teamId, ownerId, season, kind, format: "jpg", key: `fixture/${ownerId}/${kind}`, name: `${kind}.jpg`, type: "image/jpeg", size: 2048,
      status: "stored" as const, review: "accepted" as const, createdBy: ownerId, createdAt: now, checkedAt: now,
    }))));
    for (const { token, track } of teams) {
      const cookie = (await serializeSignedCookie("better-auth.session_token", token, secret)).split(";")[0];
      captains.push({ cookie, track });
    }
  }
  return captains;
}

// Reuse incompressible payloads, not gigabytes of per-team buffers. Only the headers are meaningful.
const mib: Record<string, number> = { proposal: 10, poster: 5, orisinalitas: 1, keuangan: 2, bmc: 2, riwayat: 3 };
function payloads() {
  const data = new Map<string, Uint8Array<ArrayBuffer>>();
  for (const [key, size] of Object.entries(mib)) {
    const bytes = new Uint8Array(size * 1024 * 1024);
    for (let i = 0; i < bytes.length; i += 65536) crypto.getRandomValues(bytes.subarray(i, i + 65536));
    if (key === "poster") bytes.set([...fileFormats.png.magic, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 4, 56, 0, 0, 5, 70]);
    else bytes.set(key === "keuangan" ? fileFormats.xlsx.magic : fileFormats.pdf.magic);
    data.set(key, bytes);
  }
  return data;
}

const timings: Record<string, number[]> = {}, errors: Record<string, number> = {};
function record(key: string, ms: number) { (timings[key] ??= []).push(ms); }
async function timed<T>(phase: string, action: () => Promise<T>) {
  const start = performance.now();
  try { return await action(); }
  catch (error) {
    const reason = error instanceof Response ? `HTTP ${error.status}` : signal.aborted ? "interrupted" : "transport or invalid result";
    const key = `${phase}: ${reason}`;
    errors[key] = (errors[key] ?? 0) + 1;
    throw error;
  } finally { record(phase, performance.now() - start); }
}

const links: Record<string, string> = { repositori: "https://github.com/fixture/test", aplikasi: "https://example.invalid/", video: "https://youtu.be/fixture", desain: "https://example.invalid/design" };
async function submit({ track, cookie }: { track: LeagueTrack; cookie: string }, data: ReturnType<typeof payloads>, bucket: Plan["config"], scale: number) {
  const post = async (path: string, body: unknown) => {
    const response = await fetch(`${api}/${path}`, { method: "POST", headers: { cookie, origin, "content-type": "application/json" },
      redirect: "error", body: JSON.stringify(body), signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]) });
    if (!response.ok) { await response.body?.cancel(); throw response; }
    return await response.json() as { url: string; uploadId: string; file?: { uploadId: string }; receipt?: string; pending?: boolean;
      verification?: { error: string | null }; final?: { receipt: string } };
  };
  const files: LeagueWorkFiles = [], urls: LeagueWorkLinks = [];
  for (const field of leagueWorks[track]) {
    if (field.kind === "link") { if (field.required) urls.push({ field: field.key, url: links[field.key] }); continue; }
    const format = field.key === "poster" ? "png" : field.key === "keuangan" ? "xlsx" : "pdf";
    const { type, extension } = fileFormats[format];
    const payload = data.get(field.key)!;
    const bytes = payload.subarray(0, Math.floor(payload.length * scale));
    const { uploadId, url } = await timed("request", () => post("leagueUploads/request", { field: field.key, name: `${field.key}.${extension}`, size: bytes.length, type }));
    await timed("put", async () => {
      const response = await fetch(putTarget(url, bucket), { method: "PUT", redirect: "error", headers: { "content-type": type }, body: bytes,
        signal: AbortSignal.any([signal, AbortSignal.timeout(120_000)]) });
      await response.body?.cancel();
      if (!response.ok) throw response;
    });
    await timed("confirm", async () => {
      if ((await post("leagueUploads/confirm", { uploadId })).file?.uploadId !== uploadId) throw Error("not verified");
    });
    files.push({ field: field.key, uploadId });
  }
  const saved = await timed("save", () => post("leagueSubmissions/save", { base: 0, files, links: urls, accepted: true }));
  if (saved.receipt) return;
  await timed("verification", async () => {
    if (!saved.pending) throw Error("no receipt");
    const until = Date.now() + 10 * 60_000;
    while (Date.now() < until) {
      await delay(2000, undefined, { signal });
      const view = await post("leagueSubmissions/current", {});
      if (view.final?.receipt) return;
      if (!view.verification || view.verification.error) throw Error("rejected");
    }
    throw Error("no verification result");
  });
}

async function sample(db: Db, pid: number, hz: number) {
  const stat = (await readFile(`/proc/${pid}/stat`, "utf8")).split(") ")[1].split(" ");
  const status = await readFile(`/proc/${pid}/status`, "utf8");
  const [pg] = await db.$client`select xact_commit + xact_rollback as tx, blks_read as reads,
    (select count(*) from pg_stat_activity where datname = current_database() and state = 'active' and pid <> pg_backend_pid()) as active,
    (select count(*) from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock') as waiting
    from pg_stat_database where datname = current_database()`;
  return { at: performance.now(), cpu: (Number(stat[11]) + Number(stat[12])) / hz, rss: Number(status.match(/VmRSS:\s+(\d+)/)![1]) / 1024,
    tx: Number(pg.tx), reads: Number(pg.reads), active: Number(pg.active), waiting: Number(pg.waiting) };
}

async function burst(db: Db, pid: number, start: number, captains: Awaited<ReturnType<typeof seed>>, bucket: Plan["config"]) {
  const data = payloads();
  const hz = Number(Bun.spawnSync(["getconf", "CLK_TCK"]).stdout.toString());
  if (!(hz > 0)) throw Error("no CPU clock");
  let next = 0, attempted = 0, receipts = 0, finished = false;
  const monitor = async () => {
    let last = await sample(db, pid, hz);
    while (!finished && !signal.aborted) {
      await delay(2000);
      const current = await sample(db, pid, hz);
      const seconds = (current.at - last.at) / 1000;
      record("apiCpuPercent", (current.cpu - last.cpu) * 100 / seconds);
      record("apiRssMiB", current.rss);
      record("pgTransactionsPerSec", (current.tx - last.tx) / seconds);
      record("pgBlocksReadPerSec", (current.reads - last.reads) / seconds);
      record("pgActive", current.active);
      record("pgWaitingOnLock", current.waiting);
      last = current;
    }
  };
  const client = async () => {
    while (!signal.aborted && next < count) {
      const index = next++, due = start + offset(index);
      if (due > Date.now()) await delay(due - Date.now(), undefined, { signal });
      signal.throwIfAborted();
      record("startLag", Date.now() - due);
      attempted++;
      const before = performance.now();
      try { await submit(captains[index], data, bucket, (6 + index % 5) / 10); receipts++; }
      catch { continue; } // timed() counts failures by phase, never logs URLs or cookies.
      record("teamToReceipt", performance.now() - before);
    }
  };
  const monitorDone = monitor().catch(() => stop.abort());
  const clients = await Promise.allSettled(Array.from({ length: 64 }, client));
  finished = true;
  await monitorDone;
  console.log(JSON.stringify({ attempted, receipts, errors, interrupted: signal.aborted,
    metrics: Object.fromEntries(Object.entries(timings).map(([key, values]) => [key, { ...percentiles(values), max: Math.ceil(values.at(-1)!) }])) }));
  if (signal.aborted || clients.some((r) => r.status === "rejected") || receipts !== count) process.exitCode = 1;
}

async function exercise(input: Plan, db: Db) {
  const secret = randomBytes(32).toString("hex");
  const captains = await seed(db, secret);
  const start = Math.ceil(Date.now() / 1000) * 1000 + 30_000;
  const env = { ...input.storage, DATABASE_URL: input.database, PORT: "63340", API_URL: api, SITE_URL: origin,
    BETTER_AUTH_SECRET: secret, DEPLOY_TARGET: "staging", LEAGUE_SUBMISSIONS_OPEN: "true",
    LEAGUE_VERIFICATION_CONCURRENCY: process.env.LEAGUE_VERIFICATION_CONCURRENCY,
    LEAGUE_SUBMISSIONS_CLOSES_AT: new Date(start + duration).toISOString().replace(".000Z", "Z") };
  const queue = new Bun.SQL({ url: input.database, max: 4 });
  const boss = createBoss(queue);
  try {
    boss.on("error", () => stop.abort());
    await boss.start();
    await startWorker(boss, { deps: { db, boss, config: loadConfig(env) }, crons: [], alert: async () => stop.abort() });
    signal.throwIfAborted();
    const child = Bun.spawn([process.execPath, "--no-env-file", "src/index.ts"], { env, stdout: "pipe", stderr: "ignore" });
    try {
      const ready = async () => {
        const reader = child.stdout.getReader();
        let log = "";
        while (log.length < 4096) {
          const { value, done } = await reader.read();
          if (done) break;
          log += new TextDecoder().decode(value);
          if (log.includes("gdgoc-api listening on 127.0.0.1:63340")) return;
        }
        throw Error("API startup failed");
      };
      await Promise.race([ready(), delay(20_000, undefined, { ref: false, signal }).then(() => { throw Error("startup timeout"); })]);
      if (Date.now() >= start) throw Error("missed start");
      void child.exited.then(() => stop.abort());
      await burst(db, child.pid, start, captains, input.config);
    } finally { child.kill(); await child.exited; }
  } finally {
    try { await boss.stop({ graceful: true, timeout: 30_000 }); } finally { await queue.close(); }
  }
}

// The run ID names a dedicated empty bucket. Delete only generated upload keys, never arbitrary contents.
async function empty(bucket: Plan["config"]) {
  for (;;) {
    const { contents = [] } = await Bun.S3Client.list({ maxKeys: 1000 }, bucket);
    if (!contents.length) return;
    if (contents.some(({ key }) => !/^league\/(incoming|verified)\/[a-f0-9-]{36}$/.test(key))) throw Error("unexpected object");
    for (let i = 0; i < contents.length; i += 8) {
      const batch = await Promise.allSettled(contents.slice(i, i + 8).map(async ({ key }) => {
        const url = await presign(bucket, { method: "DELETE", key, expiresIn: 60, now: Date.now() });
        const response = await fetch(url, { method: "DELETE", redirect: "error", signal: AbortSignal.timeout(20_000) });
        if (!response.ok && response.status !== 404) throw Error("cleanup failed");
      }));
      if (batch.some((r) => r.status === "rejected")) throw Error("cleanup incomplete");
    }
  }
}

async function main(input: Plan) {
  const admin = new Bun.SQL({ url: input.admin, max: 1 });
  try {
    const [role] = await admin`select rolcreatedb, rolsuper from pg_roles where rolname = current_user and current_user = 'league_load' and current_setting('server_version_num')::int between 170000 and 179999`;
    if (!role?.rolcreatedb || role.rolsuper) throw Error("expected staging fixture role");
    if ((await Bun.S3Client.list({ maxKeys: 1 }, input.config)).contents?.length) throw Error("bucket not empty");
    await admin.unsafe(`create database ${input.name}`);
    try {
      const db = createDb(input.database);
      try {
        await migrate(db, { migrationsFolder: "drizzle" });
        await exercise(input, db);
      } finally { await db.$client.close(); }
    } finally {
      try { await empty(input.config); } finally { await admin.unsafe(`drop database ${input.name} with (force)`); }
      console.log("Staging bucket empty; disposable database dropped.");
    }
  } finally { await admin.close(); }
}

if (import.meta.main) {
  process.on("SIGINT", () => stop.abort());
  process.on("SIGTERM", () => stop.abort());
  try { await main(plan(hostname(), process.argv.slice(2), process.env)); }
  catch { console.error("Stopped. Check staging-only configuration and verify the run-specific database and bucket cleanup."); process.exitCode = 1; }
}
