import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { serializeSignedCookie } from "better-call";
import { eq } from "drizzle-orm";
import { type ApiTest, apiTest } from "../../../test/api";
import { createApp } from "../../app";
import { viewer } from "../../auth/functions";
import { authSession, authUser } from "../../db/schema/auth";
import { memberOprec, memberProfiles, memberStats } from "../../db/schema/members";
import { ArgumentError } from "../../functions";
import { rebuild } from "./counts";
import { profile, registerAsMember, saveStep, updateProfile } from "./members";
import * as posts from "../programs/appreciations";
import { mine as supportRequests } from "../programs/tech-support";

// convex/members.test.ts.
// The session lookup rejects expired sessions (#3). Profiles return null for absent fields.

const values = { fullName: "Teman Pengujian", campus: "IPB University", studyProgram: "Ilmu Komputer", instagram: "teman.uji" };
const steps = [1, 2, 3, 4, 5, 6] as const;
let t: ApiTest;
const tests: ApiTest[] = [];
beforeEach(async () => {
  t = await apiTest({}, { queue: true });
  tests.push(t);
  // These tests onboard during an open member oprec; oprec.test.ts covers the closed one (gdgoc-web#464).
  await t.run((tx) => tx.insert(memberOprec).values({ open: true, updatedBy: "test", updatedAt: 0 }));
});
afterAll(() => Promise.all(tests.map((each) => each.database.drop())));

async function member(email = "onboarding@example.com", verified = true) {
  const id = email.split("@")[0]!, at = new Date();
  await t.run((tx) => tx.insert(authUser).values({ id, email, name: "Nama Google", emailVerified: verified, createdAt: at, updatedAt: at }));
  return Object.assign(t.withIdentity({ subject: id, email }), { id });
}
type Member = Awaited<ReturnType<typeof member>>;

/** Saves every onboarding screen in order. */
async function onboard(account: Member) {
  for (const [index, step] of steps.entries()) await account.mutation(saveStep, { step, revision: index, values });
}
const stored = () => t.run(async (tx) => (await tx.select().from(memberProfiles))[0]!);
const patchStored = (ownerId: string, fields: Partial<typeof memberProfiles.$inferInsert>) =>
  t.run((tx) => tx.update(memberProfiles).set(fields).where(eq(memberProfiles.ownerId, ownerId)));

describe("first-time member onboarding", () => {
  it("opens Tech Support only after the sixth screen", async () => {
    const owner = await member();
    for (const step of [1, 2, 3, 4, 5] as const) await owner.mutation(saveStep, { step, revision: step - 1, values });
    expect(await owner.query(profile, {})).toMatchObject({ nextStep: 6, completedAt: null });
    const read = () => owner.query(supportRequests, { page: 1, pageSize: 25 });
    await expect(read()).rejects.toThrow("Selesaikan perkenalan");
    await owner.mutation(saveStep, { step: 6, revision: 5, values });
    expect(await read()).toMatchObject({ rows: [], total: 0 });
  });

  it("only writes profiles for verified account owners", async () => {
    expect(await t.query(profile, {})).toBeNull();
    await expect(t.mutation(saveStep, { step: 1, revision: 0, values })).rejects.toThrow("Masuk kembali");
    const unverified = await member("unverified@example.com", false);
    expect(await unverified.query(profile, {})).toBeNull();
    await expect(unverified.mutation(saveStep, { step: 1, revision: 0, values })).rejects.toThrow("Masuk kembali");
  });

  it("resumes the next saved screen, preserves private profiles, and uses the chosen name", async () => {
    const owner = await member(); const other = await member("other@example.com");
    await owner.mutation(saveStep, { step: 1, revision: 0, values: { ...values, fullName: "  Teman   Pengujian  " } });
    expect(await owner.query(profile, {})).toMatchObject({ fullName: "Teman Pengujian", nextStep: 2, revision: 1, campus: "", completedAt: null });
    expect(await other.query(profile, {})).toBeNull();
    expect((await owner.query(viewer, {}))?.name).toBe("Teman Pengujian");
    await other.mutation(saveStep, { step: 1, revision: 0, values: { ...values, fullName: "Akun Lain" } });
    expect((await owner.query(profile, {}))?.fullName).toBe("Teman Pengujian");
  });

  it("validates required fields and ordering on the server while accepting unlisted education", async () => {
    const owner = await member();
    await expect(owner.mutation(saveStep, { step: 4, revision: 0, values })).rejects.toThrow("langkah sebelumnya");
    await expect(owner.mutation(saveStep, { step: 1, revision: 0, values: { ...values, fullName: " " } })).rejects.toMatchObject({
      code: "VALIDATION", message: expect.stringContaining("Lengkapi"), fields: { fullName: expect.any(String) },
    });
    await owner.mutation(saveStep, { step: 1, revision: 0, values });
    await expect(owner.mutation(saveStep, { step: 2, revision: 1, values: { ...values, campus: "", studyProgram: "" } })).rejects.toThrow("Lengkapi");
    await expect(owner.mutation(saveStep, { step: 2, revision: 1, values: { ...values, studyProgram: "x".repeat(151) } })).rejects.toThrow("Lengkapi");
    const saved = await owner.mutation(saveStep, { step: 2, revision: 1, values: { ...values, campus: "Kampus di luar saran", studyProgram: "Program studi baru" } });
    expect(saved).toMatchObject({ nextStep: 3, campus: "Kampus di luar saran", studyProgram: "Program studi baru" });
  });

  it("makes retries safe and rejects stale edits from another tab", async () => {
    const owner = await member();
    const saved = await owner.mutation(saveStep, { step: 1, revision: 0, values });
    expect((await owner.mutation(saveStep, { step: 1, revision: 0, values })).id).toBe(saved.id);
    await expect(owner.mutation(saveStep, { step: 1, revision: 0, values: { ...values, fullName: "Versi lama" } })).rejects.toThrow("perangkat lain");
    expect(await t.run((tx) => tx.select().from(memberProfiles))).toHaveLength(1);
  });

  it("finishes without claiming external membership and prefills only new appreciation drafts", async () => {
    const owner = await member();
    const oldDraft = await owner.mutation(posts.create, { clientId: crypto.randomUUID() });
    await onboard(owner);
    const completed = await owner.query(profile, {});
    expect(completed?.completedAt).toEqual(expect.any(Number));
    expect(completed).not.toHaveProperty("whatsappJoined");
    expect(completed).not.toHaveProperty("gdgJoined");
    const retried = await owner.mutation(saveStep, { step: 6, revision: 5, values });
    expect(retried.completedAt).toBe(completed!.completedAt);
    const newDraft = await owner.mutation(posts.create, { clientId: crypto.randomUUID() });
    expect((await owner.query(posts.get, { id: newDraft })).values).toMatchObject({ fullName: values.fullName, campus: values.campus, studyProgram: values.studyProgram, memberType: "Member" });
    expect((await owner.query(posts.get, { id: oldDraft })).values).toMatchObject({ fullName: "Nama Google", campus: "", studyProgram: "" });
  });

  it("finishes once, and asks #13's job for the member's Discord roles only on that save", async () => {
    const owner = await member();
    await onboard(owner);
    const completed = await owner.query(profile, {});
    expect(completed?.completedAt).toEqual(expect.any(Number));
    const retried = await owner.mutation(saveStep, { step: 6, revision: 5, values });
    expect(retried.completedAt).toBe(completed!.completedAt);
    expect(await t.sent("discordRoles.syncOwner")).toEqual([{ ownerId: owner.id, trigger: "job" }]);
  });

  it("sends a profile past screen 3 without an Instagram username back to screen 3", async () => {
    const owner = await member();
    for (const step of [1, 2] as const) await owner.mutation(saveStep, { step, revision: step - 1, values });
    // Saved before screen 3 asked for Instagram: waiting on the GDG invitation.
    await patchStored(owner.id, { nextStep: 5 });
    await expect(owner.mutation(saveStep, { step: 4, revision: 2, values })).rejects.toThrow("langkah sebelumnya");
    await expect(owner.mutation(saveStep, { step: 3, revision: 2, values: { ...values, instagram: "" } })).rejects.toThrow("Lengkapi");
    // Then on through the WhatsApp screen again, as the page does.
    expect(await owner.mutation(saveStep, { step: 3, revision: 2, values })).toMatchObject({ instagram: "teman.uji", nextStep: 4 });
    for (const [index, step] of ([4, 5] as const).entries()) await owner.mutation(saveStep, { step, revision: index + 3, values });
    expect((await owner.query(profile, {}))?.completedAt).toBeNull();
    expect(await owner.mutation(saveStep, { step: 6, revision: 5, values })).toMatchObject({ memberType: "member", completedAt: expect.any(Number) });
  });

  it("stores the Instagram username from screen 3, read from @, a profile link or capitals, and keeps it on later screens", async () => {
    const owner = await member();
    for (const step of [1, 2] as const) await owner.mutation(saveStep, { step, revision: step - 1, values });
    for (const instagram of ["", "nama kamu!", "nama..kamu", "namakamu.", "a".repeat(31)]) {
      await expect(owner.mutation(saveStep, { step: 3, revision: 2, values: { ...values, instagram } })).rejects.toThrow("Lengkapi");
    }
    // A page from before the question sends no username, and screen 3 still needs one.
    const older = { fullName: values.fullName, campus: values.campus, studyProgram: values.studyProgram };
    await expect(owner.mutation(saveStep, { step: 3, revision: 2, values: older })).rejects.toThrow("Lengkapi");
    expect(await owner.mutation(saveStep, { step: 3, revision: 2, values: { ...values, instagram: " https://www.instagram.com/Nama_Kamu.27/?hl=id " } })).toMatchObject({ instagram: "nama_kamu.27", nextStep: 4 });
    for (const [index, step] of ([4, 5, 6] as const).entries()) await owner.mutation(saveStep, { step, revision: index + 3, values: { ...older, instagram: "" } });
    expect(await owner.query(profile, {})).toMatchObject({ instagram: "nama_kamu.27", completedAt: expect.any(Number) });
  });

  it("stores whether the member studies at a campus or a school, and accepts a page that does not say", async () => {
    const student = await member(); const older = await member("older-page@example.com");
    await student.mutation(saveStep, { step: 1, revision: 0, values });
    const school = { ...values, campus: "SMKN 1 BOGOR", studyProgram: "Rekayasa Perangkat Lunak", institutionKind: "school" as const };
    expect(await student.mutation(saveStep, { step: 2, revision: 1, values: school })).toMatchObject({ institutionKind: "school", campus: "SMKN 1 BOGOR", nextStep: 3 });
    // Later screens send no kind and keep the saved one; a hand-made kind outside the two is refused.
    for (const [index, step] of ([3, 4, 5, 6] as const).entries()) await student.mutation(saveStep, { step, revision: index + 2, values });
    expect(await student.query(profile, {})).toMatchObject({ institutionKind: "school", completedAt: expect.any(Number) });
    await expect(older.mutation(saveStep, { step: 1, revision: 0, values: { ...values, institutionKind: "kantor" } } as never)).rejects.toThrow("Invalid argument");
    // A page from before the question still saves the education screen, with no kind.
    await older.mutation(saveStep, { step: 1, revision: 0, values });
    expect(await older.mutation(saveStep, { step: 2, revision: 1, values })).toMatchObject({ institutionKind: null });
  });

  it("refuses community tags and other extra answers without saving any onboarding screen", async () => {
    const owner = await member();
    const token = crypto.randomUUID(), at = new Date();
    await t.run((tx) => tx.insert(authSession).values({
      id: crypto.randomUUID(), userId: owner.id, token, createdAt: at, updatedAt: at, expiresAt: new Date(at.getTime() + 86_400_000),
    }));
    const cookie = (await serializeSignedCookie("better-auth.session_token", token, t.config.betterAuthSecret)).split(";")[0]!;
    const app = createApp(t.deps);
    await app.modules;
    const post = (args: unknown) => app.handle(new Request(t.config.siteUrl + "/members/saveStep", {
      method: "POST", headers: { origin: t.config.siteUrl, cookie, "content-type": "application/json" }, body: JSON.stringify(args),
    }));

    // Counts are only maintained after the first rebuild.
    await t.mutation(rebuild, {});
    const state = () => t.run(async (tx) => ({
      profiles: await tx.select().from(memberProfiles), stats: await tx.select().from(memberStats),
    }));
    const extras = [{ memberType: "core", division: "Technical" }, { memberType: "bod" }, { division: "Technical" }, { unexpected: "answer" }];
    for (const [revision, step] of steps.entries()) {
      const before = await state();
      for (const extra of extras) {
        const args = { step, revision, values: { ...values, ...extra } };
        await expect(owner.mutation(saveStep, args)).rejects.toThrow(ArgumentError);
        const refused = await post(args);
        expect(refused.status).toBe(400);
        expect(await refused.json()).toMatchObject({ code: "INVALID_ARGUMENT" });
      }
      expect(await state()).toEqual(before);
      expect(await t.sent("discordRoles.syncOwner")).toEqual([]);

      const clean = { step, revision, values };
      const saved = await post(clean);
      expect(saved.status).toBe(200);
      const result = await saved.json();
      expect(result).toMatchObject({ revision: revision + 1, nextStep: Math.min(step + 1, 6) });
      expect(await owner.mutation(saveStep, clean)).toEqual(result);
    }
    expect(await stored()).toMatchObject({ ...values, institutionKind: null, memberType: "member", division: null, completedAt: expect.any(Number) });
    expect(await t.sent("discordRoles.syncOwner")).toEqual([{ ownerId: owner.id, trigger: "job" }]);
  });

  it("never downgrades a tag staff assigned before onboarding finished", async () => {
    const owner = await member();
    for (const [index, step] of ([1, 2, 3, 4] as const).entries()) await owner.mutation(saveStep, { step, revision: index, values });
    await patchStored(owner.id, { memberType: "core", division: "Media & Creative", tagConfirmedAt: Date.now(), tagConfirmedBy: "staff" });
    for (const [index, step] of ([5, 6] as const).entries()) await owner.mutation(saveStep, { step, revision: index + 4, values });
    expect(await owner.query(profile, {})).toMatchObject({ memberType: "core", division: "Media & Creative", tagConfirmedAt: expect.any(Number), completedAt: expect.any(Number) });
  });

  it("gives an untagged account the Member tag and never any other", async () => {
    const owner = await member();
    await expect(owner.mutation(registerAsMember, {})).rejects.toThrow("Selesaikan perkenalan");
    await onboard(owner);
    // Onboarded before community tags existed.
    await patchStored(owner.id, { memberType: null });
    await owner.mutation(registerAsMember, {});
    expect(await owner.query(profile, {})).toMatchObject({ memberType: "member", division: null });
    // A tag already set, by staff or self-declared earlier, stays as it is.
    await patchStored(owner.id, { memberType: "bod", division: "Technical" });
    await owner.mutation(registerAsMember, {});
    expect(await owner.query(profile, {})).toMatchObject({ memberType: "bod", division: "Technical" });
  });
});

describe("editing a completed profile (gdgoc-web#235)", () => {
  const edit = { ...values, institutionKind: "campus" as const };

  it("lets a member change their own answers, normalised as onboarding does", async () => {
    const owner = await member();
    await onboard(owner);
    const before = await stored();
    const saved = await owner.mutation(updateProfile, { revision: 6, values: {
      fullName: "  Rania   Putri ", institutionKind: "school", campus: " SMKN 1   BOGOR ", studyProgram: "Rekayasa Perangkat Lunak", instagram: " https://www.instagram.com/Rania.Putri/ ",
    } });
    expect(saved).toMatchObject({ fullName: "Rania Putri", institutionKind: "school", campus: "SMKN 1 BOGOR", studyProgram: "Rekayasa Perangkat Lunak", instagram: "rania.putri", revision: 7 });
    // Onboarding's state, the tag and completion stay as they were.
    expect(saved).toMatchObject({ nextStep: 6, memberType: "member", completedAt: before.completedAt });
    expect((await owner.query(viewer, {}))?.name).toBe("Rania Putri");
    // Only the caller's own profile: there is no owner argument, and no tag or access field.
    for (const extra of [{ ownerId: "someone-else" }, { memberType: "core" }, { role: "admin" }]) {
      await expect(owner.mutation(updateProfile, { revision: 7, values: edit, ...extra } as never)).rejects.toThrow("Unexpected property");
    }
    // saveStep still never changes a completed profile.
    expect(await owner.mutation(saveStep, { step: 1, revision: 7, values: { ...values, fullName: "Nama Lain" } })).toMatchObject({ fullName: "Rania Putri" });
  });

  it("refuses a stale revision with onboarding's message, but accepts a retry of a save that went through", async () => {
    const owner = await member();
    await onboard(owner);
    const renamed = { ...edit, fullName: "Nama Baru" };
    expect(await owner.mutation(updateProfile, { revision: 6, values: renamed })).toMatchObject({ revision: 7 });
    expect(await owner.mutation(updateProfile, { revision: 6, values: renamed })).toMatchObject({ revision: 7, fullName: "Nama Baru" });
    await expect(owner.mutation(updateProfile, { revision: 6, values: { ...edit, fullName: "Tab Lama" } })).rejects.toMatchObject({ code: "STALE_PROFILE", status: 409 });
    expect(await stored()).toMatchObject({ fullName: "Nama Baru", revision: 7 });
  });

  it("refuses an unfinished profile, a signed-out caller, and answers onboarding would refuse", async () => {
    const owner = await member(); const halfway = await member("halfway@example.com");
    await expect(t.mutation(updateProfile, { revision: 0, values: edit })).rejects.toThrow("Masuk kembali");
    for (const [index, step] of ([1, 2] as const).entries()) await halfway.mutation(saveStep, { step, revision: index, values });
    await expect(halfway.mutation(updateProfile, { revision: 2, values: edit })).rejects.toThrow("Selesaikan perkenalan");
    await onboard(owner);
    for (const wrong of [{ fullName: " " }, { campus: "" }, { studyProgram: "x".repeat(151) }, { instagram: "" }, { instagram: "nama..kamu" }, { fullName: "x".repeat(121) }]) {
      await expect(owner.mutation(updateProfile, { revision: 6, values: { ...edit, ...wrong } })).rejects.toThrow("Periksa isian");
    }
    await expect(owner.mutation(updateProfile, { revision: 6, values: { ...edit, institutionKind: "kantor" } } as never)).rejects.toThrow("Invalid argument");
    expect(await owner.query(profile, {})).toMatchObject({ revision: 6, fullName: values.fullName });
  });

  it("records when the Instagram username changes, and only when it really does", async () => {
    const owner = await member();
    await onboard(owner);
    // Onboarding's first username is not a change.
    expect((await stored()).instagramChangedAt).toBeNull();
    await owner.mutation(updateProfile, { revision: 6, values: { ...edit, fullName: "Nama Baru" } });
    expect((await stored()).instagramChangedAt).toBeNull();
    // The same username typed with "@" and capitals normalises to the stored one: nothing is written.
    expect(await owner.mutation(updateProfile, { revision: 7, values: { ...edit, fullName: "Nama Baru", instagram: "@TEMAN.UJI" } })).toMatchObject({ revision: 7 });
    expect((await stored()).instagramChangedAt).toBeNull();
    const changed = await owner.mutation(updateProfile, { revision: 7, values: { ...edit, fullName: "Nama Baru", instagram: "teman.baru" } });
    expect(changed).toMatchObject({ instagram: "teman.baru", instagramChangedAt: changed.updatedAt });
    await owner.mutation(updateProfile, { revision: 8, values: { ...edit, fullName: "Nama Lagi", instagram: "teman.baru" } });
    expect((await stored()).instagramChangedAt).toBe(changed.updatedAt);
    // A profile that finished before the username was asked gets one, which counts as a change.
    await patchStored(owner.id, { instagram: null, instagramChangedAt: null });
    expect(await owner.mutation(updateProfile, { revision: 9, values: { ...edit, fullName: "Nama Lagi", instagram: "teman.baru" } })).toMatchObject({ instagramChangedAt: expect.any(Number) });
  });
});
