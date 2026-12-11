import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { eq } from "drizzle-orm";
import { cardTokenPattern } from "../../../packages/shared/src/lib/member-card";
import { type ApiTest, apiTest } from "../../../test/api";
import { type FakeBucket, fakeBucket } from "../../../test/r2";
import { authUser } from "../../db/schema/auth";
import { accessLog, memberCards, memberProfiles, roleAssignments, roles } from "../../db/schema/members";
import { checkIns, gatherings } from "../../db/schema/programs";
import { seedRoles } from "../access/seed";
import { ensure, mine, reissue, setRevoked, verify } from "./cards";

// convex/cards.test.ts, with the card cases of convex/photos.test.ts and a door helper's scan. Account deletion's case
// moves with the dashboard (#8); deactivation is written to the profile, where Convex's tests called dashboard.setActive.

const photo = "https://lh3.googleusercontent.com/a/example=s96-c";
const owners = { APPRECIATION_ADMIN_EMAILS: "owner@example.com" };
let bucket: FakeBucket;
let t: ApiTest;
const tests: ApiTest[] = [];

beforeAll(() => { bucket = fakeBucket(); });
beforeEach(async () => {
  t = await apiTest({ ...owners, ...bucket.env });
  tests.push(t);
  await t.mutation(seedRoles, {});
});
afterAll(async () => {
  await Promise.all(tests.map((each) => each.database.drop()));
  bucket.stop();
});

async function account(email: string, name: string, { onboarded = true } = {}) {
  const id = email.split("@")[0]!, at = new Date();
  await t.run(async (tx) => {
    await tx.insert(authUser).values({ id, email, name, emailVerified: true, image: photo, createdAt: at, updatedAt: at });
    await tx.insert(memberProfiles).values({
      ownerId: id, fullName: name, campus: "IPB University", studyProgram: "Ilmu Komputer", nextStep: 4, revision: 4, updatedAt: 1,
      memberType: "core", division: "Technical", completedAt: onboarded ? Date.now() : null,
    });
  });
  return Object.assign(t.withIdentity({ subject: id, email }), { id });
}
type Caller = Awaited<ReturnType<typeof account>>;

/** Gives an account the seeded Admin role, as Convex's giveRole did. */
const giveAdmin = (ownerId: string) => t.run(async (tx) => {
  const [admin] = await tx.select({ id: roles.id }).from(roles).where(eq(roles.system, "admin"));
  await tx.insert(roleAssignments).values({ ownerId, roleId: admin!.id, assignedBy: "test", assignedAt: 1 });
});
const deactivate = (ownerId: string) => t.run((tx) => tx.update(memberProfiles).set({ deactivatedAt: Date.now() }).where(eq(memberProfiles.ownerId, ownerId)));

async function world() {
  const owner = await account("owner@example.com", "Pemilik");
  const admin = await account("admin@example.com", "Admin");
  const member = await account("member@example.com", "Rania Putri");
  const other = await account("other@example.com", "Bima Sakti");
  await giveAdmin(admin.id);
  return { owner, admin, member, other };
}
async function open(caller: Caller) {
  await caller.mutation(ensure, {});
  return (await caller.query(mine, {}))!;
}

describe("member cards", () => {
  it("issues one card per member on first open, numbered in order for the chapter year", async () => {
    const { member, other } = await world();
    expect(await member.query(mine, {})).toBeNull();
    const first = await open(member);
    expect(first).toMatchObject({ status: "valid", number: "2627-0001", period: "2026/27" });
    expect(first.token).toMatch(cardTokenPattern);
    // Opening it again changes nothing.
    expect(await open(member)).toEqual(first);
    const second = await open(other);
    expect(second.number).toBe("2627-0002");
    expect(second.token).not.toBe(first.token);
  });

  it("is for onboarded, active members only", async () => {
    const { member } = await world();
    const fresh = await account("fresh@example.com", "Baru", { onboarded: false });
    await expect(fresh.mutation(ensure, {})).rejects.toThrow(/Selesaikan perkenalan/);
    await expect(t.mutation(ensure, {})).rejects.toThrow(/Masuk kembali/);
    await deactivate(member.id);
    await expect(member.mutation(ensure, {})).rejects.toThrow(/dinonaktifkan/);
  });

  it("shows a guest only the name, community tag and chapter year of a valid card", async () => {
    const { member } = await world();
    const card = await open(member);
    const scan = await t.query(verify, { token: card.token });
    expect(scan).toEqual({ viewer: "guest", status: "valid", card: { name: "Rania Putri", memberType: "core", division: "Technical", tagConfirmed: false, period: "2026/27" } });
    expect(JSON.stringify(scan)).not.toMatch(/example\.com|googleusercontent|IPB University|2627-/);
  });

  it("gives guests one answer for every card that is not valid", async () => {
    const { owner, member, other } = await world();
    const revoked = await open(member), inactive = await open(other);
    await owner.mutation(setRevoked, { ownerId: member.id, revoked: true });
    await deactivate(other.id);
    const invalid = { viewer: "guest", status: "invalid", card: null } as const;
    for (const token of [revoked.token, inactive.token, "A".repeat(22), "not a token", ""]) {
      expect(await t.query(verify, { token })).toEqual(invalid);
    }
    // Staff see why.
    expect((await owner.query(verify, { token: revoked.token })).status).toBe("revoked");
    expect((await owner.query(verify, { token: inactive.token })).status).toBe("inactive");
    expect(await owner.query(verify, { token: "A".repeat(22) })).toEqual({ viewer: "staff", status: "unknown", card: null, gatherings: [] });
  });

  it("shows the whole card to staff and to its holder, and the guest view to other members", async () => {
    const { owner, admin, member, other } = await world();
    const card = await open(member);
    for (const caller of [owner, admin]) {
      expect(await caller.query(verify, { token: card.token })).toMatchObject({ viewer: "staff", status: "valid", card: { ownerId: member.id, number: "2627-0001", photo, campus: "IPB University" } });
    }
    expect(await member.query(verify, { token: card.token })).toMatchObject({ viewer: "self", card: { number: "2627-0001" } });
    expect(await other.query(verify, { token: card.token })).toMatchObject({ viewer: "guest", status: "valid", card: { name: "Rania Putri" } });
    // A deactivated holder still sees their own card, as inactive.
    await deactivate(member.id);
    expect(await member.query(verify, { token: card.token })).toMatchObject({ viewer: "self", status: "inactive" });
  });

  it("replaces the QR: the old token stops working at once", async () => {
    const { member } = await world();
    const before = await open(member);
    await member.mutation(reissue, {});
    const after = (await member.query(mine, {}))!;
    expect(after.token).not.toBe(before.token);
    expect(after.number).toBe(before.number);
    expect((await t.query(verify, { token: before.token })).status).toBe("invalid");
    expect((await t.query(verify, { token: after.token })).status).toBe("valid");
  });

  it("refuses to replace a QR before the card is opened or while it is blocked", async () => {
    const { owner, member } = await world();
    await expect(member.mutation(reissue, {})).rejects.toThrow(/Buka kartu/);
    await open(member);
    await owner.mutation(setRevoked, { ownerId: member.id, revoked: true });
    await expect(member.mutation(reissue, {})).rejects.toThrow(/diblokir/);
    expect((await member.query(mine, {}))!.status).toBe("revoked");
  });

  it("lets staff block and unblock cards along the member hierarchy, and logs real changes", async () => {
    const { owner, admin, member } = await world();
    await open(member); await open(admin); await open(owner);
    await admin.mutation(setRevoked, { ownerId: member.id, revoked: true });
    await admin.mutation(setRevoked, { ownerId: member.id, revoked: true }); // no-op, not logged
    await admin.mutation(setRevoked, { ownerId: member.id, revoked: false });
    await expect(admin.mutation(setRevoked, { ownerId: admin.id, revoked: true })).rejects.toThrow(/sendiri/);
    await expect(admin.mutation(setRevoked, { ownerId: owner.id, revoked: true })).rejects.toThrow(/pemilik tidak bisa/);
    await owner.mutation(setRevoked, { ownerId: admin.id, revoked: true });
    const late = await account("late@example.com", "Belum Buka");
    await expect(owner.mutation(setRevoked, { ownerId: late.id, revoked: true })).rejects.toThrow(/belum pernah membuka/);
    const log = await t.run((tx) => tx.select({ actorId: accessLog.actorId, targetId: accessLog.targetId, from: accessLog.from, to: accessLog.to })
      .from(accessLog).where(eq(accessLog.change, "card")));
    expect(log).toHaveLength(3);
    expect(log).toEqual(expect.arrayContaining([
      { actorId: admin.id, targetId: member.id, from: "active", to: "revoked" },
      { actorId: admin.id, targetId: member.id, from: "revoked", to: "active" },
      { actorId: owner.id, targetId: admin.id, from: "active", to: "revoked" },
    ]));
  });

  it("refuses admins acting on another admin's card", async () => {
    const { admin } = await world();
    const second = await account("admin2@example.com", "Admin Dua");
    await giveAdmin(second.id);
    await open(second);
    await expect(admin.mutation(setRevoked, { ownerId: second.id, revoked: true })).rejects.toThrow(/Hanya pemilik/);
  });

  it("gives a card from an earlier chapter year a new number and token when it is opened again", async () => {
    const { owner, member } = await world();
    const old = await open(member);
    await t.run((tx) => tx.update(memberCards).set({ period: "2025/26", number: "2526-0007" }));
    expect((await owner.query(verify, { token: old.token })).status).toBe("expired");
    expect((await t.query(verify, { token: old.token })).status).toBe("invalid");
    const renewed = await open(member);
    expect(renewed).toMatchObject({ status: "valid", period: "2026/27", number: "2627-0002" });
    expect(renewed.token).not.toBe(old.token);
  });

  it("shows the uploaded photo on the holder's card and to staff scanning it, never to a stranger", async () => {
    const { admin, member } = await world();
    await t.run((tx) => tx.update(memberProfiles).set({ photoStorageId: `photos/${member.id}/face` }).where(eq(memberProfiles.ownerId, member.id)));
    const card = await open(member);
    expect(card.photo).toStartWith(`${bucket.env.R2_ENDPOINT}/test-photos/photos/${member.id}/face?`);
    expect((await admin.query(verify, { token: card.token })).card).toMatchObject({ photo: card.photo });
    expect((await member.query(verify, { token: card.token })).card).toMatchObject({ photo: card.photo });
    const guest = await t.query(verify, { token: card.token });
    expect(guest).toMatchObject({ viewer: "guest", status: "valid" });
    expect(guest.card).not.toHaveProperty("photo");
    expect(JSON.stringify(guest)).not.toContain("test-photos");
  });

  it("shows a door helper the whole card and today's gatherings they keep the door of, with the check-in", async () => {
    const { owner, member } = await world();
    const helper = await account("pintu@example.com", "Penjaga Pintu");
    const card = await open(member);
    const now = Date.now(), day = 86_400_000;
    const gathering = (id: string, title: string, startsAt: number, helpers: string[], audience: ("member" | "core" | "bod")[]) => ({
      id, title, startsAt, endsAt: startsAt + 2 * 3_600_000, venue: "Javano Coffee", audience, status: "open" as const, helpers,
      createdBy: owner.id, createdAt: 1, updatedAt: 1,
    });
    await t.run((tx) => tx.insert(gatherings).values([
      gathering("today", "Kumpul member", now, [helper.id], ["member"]),
      gathering("tomorrow", "Besok", now + 2 * day, [helper.id], ["core"]),
      gathering("elsewhere", "Pintu lain", now, [], ["core"]),
    ]));
    expect(await helper.query(verify, { token: card.token })).toMatchObject({
      viewer: "helper", status: "valid", card: { number: "2627-0001", campus: "IPB University" },
      gatherings: [{ id: "today", title: "Kumpul member", venue: "Javano Coffee", checkedInAt: null, inAudience: false }],
    });
    await t.run((tx) => tx.insert(checkIns).values({ gatheringId: "today", ownerId: member.id, checkedInAt: 5, checkedInBy: helper.id, method: "scan", outsideAudience: true }));
    expect(await helper.query(verify, { token: card.token })).toMatchObject({ gatherings: [{ id: "today", checkedInAt: 5 }] });
    // Staff check people in at every gathering running today.
    const staff = await owner.query(verify, { token: card.token });
    expect(staff).toMatchObject({ viewer: "staff", gatherings: expect.arrayContaining([
      expect.objectContaining({ id: "today", inAudience: false }), expect.objectContaining({ id: "elsewhere", inAudience: true }),
    ]) });
    expect(JSON.stringify(staff)).not.toContain("tomorrow");
    // A token that is no card still tells a door helper so, as it tells staff.
    expect(await helper.query(verify, { token: "A".repeat(22) })).toEqual({ viewer: "helper", status: "unknown", card: null, gatherings: [] });
    // A member who keeps no door today sees the guest view.
    expect(await (await account("biasa@example.com", "Biasa")).query(verify, { token: card.token })).toMatchObject({ viewer: "guest" });
  });
});
