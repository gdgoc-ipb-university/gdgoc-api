import { afterAll, afterEach, beforeAll } from "bun:test";
import type { FactFilter } from "../../../packages/shared/src/lib/gogo";
import { account, giveRole } from "../../../test/accounts";
import { apiTest, type ApiTest } from "../../../test/api";
import { authAccount } from "../../db/schema/auth";
import { discordLinks } from "../../db/schema/discord";
import { gogoActivity, gogoAudit, gogoChannels, gogoDays, gogoDmAudit, gogoDmConversations, gogoFacts, gogoRequests, gogoState, gogoTeachers } from "../../db/schema/gogo";
import { seedRoles } from "../access/seed";

export const teacherId = "123456789012345678";
export const everything = { search: "", filter: "all" as FactFilter, page: 1, pageSize: 100 };
export const fact = { kind: "fact" as const, text: "Nongkrong rutin tiap Jumat sore di Kantin Sapta", topic: "Acara", triggers: [] as string[], pinned: false };
export const state = (t: ApiTest) => t.run(async (db) => (await db.select().from(gogoState))[0]);
export const auditRows = (t: ApiTest) => t.run((db) => db.select().from(gogoAudit));

export function linkMember(t: ApiTest, ownerId: string, discordId: string, username: string, joinStatus: "joined" | "pending" = "joined") {
  return t.run(async (db) => {
    await db.insert(authAccount).values({ id: `da-${ownerId}`, userId: ownerId, accountId: discordId, providerId: "discord", createdAt: new Date(), updatedAt: new Date() });
    await db.insert(discordLinks).values({ ownerId, discordId, username, linkedAt: 1, joinStatus, attempts: 1 });
  });
}

async function world() {
  const t = await apiTest({
    APPRECIATION_ADMIN_EMAILS: "owner@example.com",
    DISCORD_CLIENT_ID: "client", DISCORD_CLIENT_SECRET: "secret", DISCORD_BOT_TOKEN: "bot-token", DISCORD_GUILD_ID: "900000000000000000",
  }, { queue: true });
  await t.mutation(seedRoles, {});
  const owner = await account(t, "owner@example.com", { name: "Pemilik" });
  const admin = await account(t, "admin@example.com", { name: "Admin Satu" });
  const member = await account(t, "member@example.com", { name: "Rania Member" });
  await giveRole(t, owner, admin.id, "admin");
  return { t, owner, admin, member };
}

export function staffFixture() {
  let current: Awaited<ReturnType<typeof world>>;
  beforeAll(async () => { current = await world(); });
  afterAll(async () => { await current.t.database.drop(); });
  afterEach(async () => {
    await current.t.run(async (db) => {
      for (const table of [discordLinks, authAccount, gogoFacts, gogoTeachers, gogoChannels, gogoDays, gogoActivity, gogoAudit, gogoRequests, gogoState, gogoDmConversations, gogoDmAudit]) {
        await db.delete(table);
      }
    });
  });
  return () => current;
}
