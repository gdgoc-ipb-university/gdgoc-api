import { afterAll, beforeAll, beforeEach, describe, expect, it, setSystemTime } from "bun:test";
import { type Account, account } from "../../../test/accounts";
import { type ApiTest, apiTest } from "../../../test/api";
import { testConfig } from "../../../test/config";
import { type FakeBucket, fakeBucket } from "../../../test/r2";
import { authUser } from "../../db/schema/auth";
import { accountDeletions, memberCards } from "../../db/schema/members";
import { seedRoles } from "../access/seed";
import { ensure, mine, verify } from "../members/cards";
import { saveStep } from "../members/members";
import { purgePhotos, set, uploadUrl } from "../members/photos";
import { deleteAccount } from "./delete-account";
import { member } from "./member";
import { members, stats } from "./members";

const owners = { APPRECIATION_ADMIN_EMAILS: "owner@example.com" };
let bucket: FakeBucket;
let t: ApiTest;
let owner: Account;
const tests: ApiTest[] = [];
beforeAll(() => { bucket = fakeBucket(); });
beforeEach(async () => {
  t = await apiTest({ ...owners, ...bucket.env }, { queue: true });
  tests.push(t);
  await t.mutation(seedRoles, {});
  owner = await account(t, "owner@example.com", { name: "Pemilik Satu" });
});
afterAll(async () => {
  try { await Promise.all(tests.map((each) => each.database.drop())); }
  finally { bucket.stop(); }
});

async function openCard(holder: Account) {
  await holder.mutation(ensure, {});
  return (await holder.query(mine, {}))!;
}

describe("membership on the staff dashboard", () => {
  it("shows league intake on Anggota, with a filter and a count", async () => {
    await account(t, "lama@example.com", { name: "Member Lama" });
    const email = "baru@example.com", subject = "baru", at = new Date();
    await t.run((tx) => tx.insert(authUser).values({ id: subject, email, name: "Peserta League", emailVerified: true, createdAt: at, updatedAt: at }));
    const newcomer = t.withIdentity({ subject, email });
    const values = { fullName: "Teman Baru", campus: "IPB University", studyProgram: "Ilmu Komputer", institutionKind: "campus" as const, instagram: "teman.baru" };
    setSystemTime(new Date("2026-12-10T10:00:00+07:00"));
    try {
      for (const [revision, step] of ([1, 2, 3, 4, 5, 6] as const).entries()) {
        await newcomer.mutation(saveStep, { step, revision, values, via: "league" });
      }
    } finally { setSystemTime(); }
    const page = { search: "", page: 1, pageSize: 25 };
    const all = await owner.query(members, { ...page, filters: {}, sort: "name-asc" });
    expect(all.rows.map((row) => [row.fullName, row.joinedVia])).toEqual([["Member Lama", null], ["Pemilik Satu", null], ["Teman Baru", "league"]]);
    const league = await owner.query(members, { ...page, filters: { league: true } });
    expect(league.rows.map((row) => row.fullName)).toEqual(["Teman Baru"]);
    expect(await owner.query(stats, {})).toMatchObject({ members: 3, league: 1 });
    expect(await owner.query(member, { ownerId: subject })).toMatchObject({ joinedVia: "league" });
  });

  it("deletes the card with the account without reissuing its number", async () => {
    const holder = await account(t, "member@example.com", { name: "Rania Putri" });
    const card = await openCard(holder);
    expect(card.number).toBe("2627-0001");
    expect(await owner.mutation(deleteAccount, { ownerId: holder.id, confirmName: "Rania Putri" })).toMatchObject({ cards: 1 });
    expect(await t.run((tx) => tx.select().from(memberCards))).toEqual([]);
    expect((await owner.query(verify, { token: card.token })).status).toBe("unknown");
    expect((await openCard(await account(t, "next@example.com", { name: "Anggota Baru" }))).number).toBe("2627-0002");
  });

  it("purges the member's uploaded photo on account deletion and records its count", async () => {
    const holder = await account(t, "member@example.com", { name: "Rania Putri" });
    // The PNG header carries the 800 x 800 dimensions read when the photo is attached.
    const bytes = new Uint8Array(64);
    bytes.set([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10, 0, 0, 0, 13, 73, 72, 68, 82, 0, 0, 3, 32, 0, 0, 3, 32]);
    const { key, url } = await holder.mutation(uploadUrl, { type: "image/png", size: bytes.length });
    expect((await fetch(url, { method: "PUT", headers: { "content-type": "image/png" }, body: bytes })).ok).toBe(true);
    await holder.action(set, { key });
    expect(bucket.objects.has(key)).toBe(true);
    expect(await owner.mutation(deleteAccount, { ownerId: holder.id, confirmName: "Rania Putri" })).toMatchObject({ photos: 1 });
    const jobs = await t.sent("photos.purge");
    expect(jobs).toMatchObject([{ keys: [key] }]);
    for (const data of jobs) await purgePhotos({ db: t.database.db, config: testConfig(bucket.env), signal: new AbortController().signal }, data);
    expect(bucket.objects.has(key)).toBe(false);
    expect(await t.run((tx) => tx.select({ counts: accountDeletions.counts }).from(accountDeletions))).toMatchObject([{ counts: { photos: 1 } }]);
  });
});
