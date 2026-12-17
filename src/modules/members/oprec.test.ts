import { afterEach, beforeEach, describe, expect, it, setSystemTime } from "bun:test";
import { type ApiTest, apiTest } from "../../../test/api";
import { authUser } from "../../db/schema/auth";
import { accessLog, memberOprec, memberProfiles } from "../../db/schema/members";
import { ApiError } from "../../functions";
import { profile, saveStep, updateProfile } from "./members";
import { panel, set, status } from "./oprec";

// convex/memberOprec.test.ts. Its case through the members list and the overview counts moves with the dashboard (#8);
// the log is read from access_log, where Convex's test read dashboard.accessLog.

const values = { fullName: "Teman Baru", campus: "IPB University", studyProgram: "Ilmu Komputer", institutionKind: "campus" as const, instagram: "teman.baru" };
const owners = { APPRECIATION_ADMIN_EMAILS: "owner@example.com" };
let t: ApiTest;
const tests: ApiTest[] = [];
async function setup(env: Record<string, string> = {}) {
  t = await apiTest({ ...owners, ...env }, { queue: true });
  tests.push(t);
  return t;
}
const at = (iso: string) => setSystemTime(new Date(iso));
// Between the 2026/27 intake and Tech League's team registration.
beforeEach(() => at("2026-12-01T10:00:00+07:00"));
afterEach(() => setSystemTime());
afterEach(() => Promise.all(tests.splice(0).map((each) => each.database.drop())));

/** A signed-in account; `onboarded` gives it a completed profile, as a member from before the oprec closed. */
async function account(email: string, name: string, onboarded = false) {
  const id = email.split("@")[0]!, now = new Date();
  await t.run(async (tx) => {
    await tx.insert(authUser).values({ id, email, name, emailVerified: true, createdAt: now, updatedAt: now });
    if (onboarded) {
      await tx.insert(memberProfiles).values({
        ownerId: id, fullName: name, campus: "IPB University", studyProgram: "Ilmu Komputer", institutionKind: "campus", instagram: "lama",
        nextStep: 6, revision: 6, updatedAt: Date.now(), completedAt: Date.now(), memberType: "member",
      });
    }
  });
  return Object.assign(t.withIdentity({ subject: id, email }), { id });
}
type Account = Awaited<ReturnType<typeof account>>;

/** Saves screens 1–5, leaving the one that completes the kenalan. */
async function upToLastScreen(caller: Account, via?: "league") {
  for (const [revision, step] of ([1, 2, 3, 4, 5] as const).entries()) await caller.mutation(saveStep, { step, revision, values, via });
}
const finish = (caller: Account, via?: "league") => caller.mutation(saveStep, { step: 6, revision: 5, values, via });
const profileOf = async (caller: Account) => (await caller.query(profile, {}))!;
const setOprec = (open: boolean, message?: string) => t.run(async (tx) => {
  await tx.delete(memberOprec);
  await tx.insert(memberOprec).values({ open, message: message ?? null, updatedBy: "test", updatedAt: Date.now() });
});

/** The refusal's code and message, so a test can tell OPREC_CLOSED from another error. */
async function refusal(call: Promise<unknown>) {
  try { await call; } catch (error) { if (error instanceof ApiError) return { code: error.code, message: error.message }; throw error; }
  throw new Error("expected a refusal");
}

describe("the member oprec setting", () => {
  it("is closed with no message on a database where no owner has set it", async () => {
    expect(await (await setup()).query(status, {})).toEqual({ open: false, message: null, leagueOpenEarly: false });
  });

  it("is changed by owners, and each change is logged like other staff changes", async () => {
    await setup();
    const owner = await account("owner@example.com", "Pemilik Satu", true);
    expect(await owner.query(panel, {})).toEqual({ open: false, message: null, updatedAt: null, updatedBy: null });
    await owner.mutation(set, { open: true, message: "  Batch 2 dibuka\n sampai 28 Februari.  " });
    expect(await t.query(status, {})).toEqual({ open: true, message: "Batch 2 dibuka sampai 28 Februari.", leagueOpenEarly: false });
    expect(await owner.query(panel, {})).toEqual({ open: true, message: "Batch 2 dibuka sampai 28 Februari.", updatedAt: Date.now(), updatedBy: "Pemilik Satu" });

    // Saving the same again writes nothing; closing with the message cleared logs both.
    await owner.mutation(set, { open: true, message: "Batch 2 dibuka sampai 28 Februari." });
    await owner.mutation(set, { open: false, message: " " });
    expect(await t.query(status, {})).toMatchObject({ open: false, message: null });
    const log = await t.run((tx) => tx.select({ change: accessLog.change, from: accessLog.from, to: accessLog.to, actorId: accessLog.actorId, targetId: accessLog.targetId }).from(accessLog));
    const entry = (change: string, from: string, to: string) => ({ change, from, to, actorId: owner.id, targetId: "" });
    expect(log).toHaveLength(4);
    expect(log).toEqual(expect.arrayContaining([
      entry("memberOprecMessage", "Batch 2 dibuka sampai 28 Februari.", ""),
      entry("memberOprec", "open", "closed"),
      entry("memberOprecMessage", "", "Batch 2 dibuka sampai 28 Februari."),
      entry("memberOprec", "closed", "open"),
    ]));
  });

  it("names the last editor by their profile, else their account, else as an owner", async () => {
    await setup();
    const owner = await account("owner@example.com", "Pemilik Satu", true);
    await account("former@example.com", "Akun Lama");
    await t.run((tx) => tx.insert(memberOprec).values({ open: true, updatedBy: "former", updatedAt: 1 }));
    expect((await owner.query(panel, {})).updatedBy).toBe("Akun Lama");
    await t.run((tx) => tx.update(memberOprec).set({ updatedBy: "gone" }));
    expect((await owner.query(panel, {})).updatedBy).toBe("Pemilik");
  });

  it("refuses a message over 200 characters, naming the field", async () => {
    await setup();
    const owner = await account("owner@example.com", "Pemilik Satu", true);
    await expect(owner.mutation(set, { open: false, message: "x".repeat(201) })).rejects.toMatchObject({ code: "VALIDATION", fields: { message: expect.any(String) } });
    await owner.mutation(set, { open: false, message: "x".repeat(200) });
    expect((await t.query(status, {})).message).toHaveLength(200);
  });
});

describe("the first completion of a kenalan", () => {
  it("is refused while the oprec is closed, with the owners' message; the earlier screens still save", async () => {
    await setup();
    await setOprec(false, "Batch berikutnya dibuka sekitar Februari.");
    const newcomer = await account("baru@example.com", "Teman Baru");
    await upToLastScreen(newcomer);
    expect(await refusal(finish(newcomer))).toEqual({ code: "OPREC_CLOSED", message: expect.stringContaining("Batch berikutnya dibuka sekitar Februari.") });
    expect(await profileOf(newcomer)).toMatchObject({ nextStep: 6, revision: 5, completedAt: null });
    expect(await t.sent("discordRoles.syncOwner")).toEqual([]);
  });

  it("is refused on a fresh database, where no owner has opened the oprec", async () => {
    await setup();
    const newcomer = await account("baru@example.com", "Teman Baru");
    await upToLastScreen(newcomer);
    expect(await refusal(finish(newcomer))).toMatchObject({ code: "OPREC_CLOSED" });
  });

  it("goes through while the oprec is open, as a normal member", async () => {
    await setup();
    await setOprec(true);
    const newcomer = await account("baru@example.com", "Teman Baru");
    await upToLastScreen(newcomer);
    expect(await finish(newcomer)).toMatchObject({ completedAt: Date.now(), memberType: "member", joinedVia: null });
  });

  it("never touches members who completed it before: retries and profile edits work while closed", async () => {
    await setup();
    const existing = await account("lama@example.com", "Member Lama", true);
    const before = await profileOf(existing);
    expect(await existing.mutation(saveStep, { step: 6, revision: 6, values })).toMatchObject({ completedAt: before.completedAt });
    const edited = await existing.mutation(updateProfile, { revision: 6, values: { ...values, fullName: "Member Lama Sekali", instagram: "lama" } });
    expect(edited).toMatchObject({ fullName: "Member Lama Sekali", completedAt: before.completedAt });
  });

  it("lets an owner in while closed, so the switch can't lock them out of the dashboard", async () => {
    await setup();
    const owner = await account("owner@example.com", "Pemilik Baru");
    await upToLastScreen(owner);
    expect(await finish(owner)).toMatchObject({ completedAt: Date.now() });
  });
});

describe("the Tech League path while the oprec is closed", () => {
  it("goes through from 14.00 WIB on 7 December to the end of 4 January, marked joinedVia league", async () => {
    await setup();
    const newcomerAt = async (iso: string, email: string) => {
      at(iso);
      const caller = await account(email, "Peserta League");
      await upToLastScreen(caller, "league");
      return caller;
    };
    expect(await refusal(finish(await newcomerAt("2026-12-07T13:59:59+07:00", "awal@example.com"), "league"))).toMatchObject({ code: "OPREC_CLOSED" });
    expect(await finish(await newcomerAt("2026-12-07T14:00:00+07:00", "pertama@example.com"), "league")).toMatchObject({ joinedVia: "league", memberType: "member", completedAt: Date.now() });
    expect(await finish(await newcomerAt("2027-01-04T23:59:59+07:00", "terakhir@example.com"), "league")).toMatchObject({ joinedVia: "league" });
    expect(await refusal(finish(await newcomerAt("2027-01-05T00:00:00+07:00", "telat@example.com"), "league"))).toMatchObject({ code: "OPREC_CLOSED" });
  });

  it("is only for the league path: a plain kenalan during the window is still refused", async () => {
    await setup();
    at("2026-12-10T10:00:00+07:00");
    const newcomer = await account("baru@example.com", "Teman Baru");
    await upToLastScreen(newcomer);
    expect(await refusal(finish(newcomer))).toMatchObject({ code: "OPREC_CLOSED" });
  });

  it("outside the window is a normal kenalan: refused while closed, a normal member while open", async () => {
    await setup();
    const closed = await account("tutup@example.com", "Saat Tutup");
    const open = await account("buka@example.com", "Saat Buka");
    for (const caller of [closed, open]) await upToLastScreen(caller, "league");
    expect(await refusal(finish(closed, "league"))).toMatchObject({ code: "OPREC_CLOSED" });
    await setOprec(true);
    expect(await finish(open, "league")).toMatchObject({ completedAt: Date.now(), joinedVia: null });
  });

  it("is still marked while the oprec is open, so staff can see who came for the league", async () => {
    await setup();
    await setOprec(true);
    at("2026-12-10T10:00:00+07:00");
    const newcomer = await account("baru@example.com", "Teman Baru");
    await upToLastScreen(newcomer, "league");
    expect(await finish(newcomer, "league")).toMatchObject({ joinedVia: "league" });
  });

  it("opens early where LEAGUE_TEAMS_OPEN is set, as team forming does on staging", async () => {
    await setup({ LEAGUE_TEAMS_OPEN: "true" });
    expect((await t.query(status, {})).leagueOpenEarly).toBe(true);
    const newcomer = await account("baru@example.com", "Teman Baru");
    await upToLastScreen(newcomer, "league");
    expect(await finish(newcomer, "league")).toMatchObject({ joinedVia: "league" });
  });
});
