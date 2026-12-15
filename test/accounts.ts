import { eq } from "drizzle-orm";
import { authSession, authUser } from "../src/db/schema/auth";
import { memberProfiles, roles } from "../src/db/schema/members";
import { assign, unassign } from "../src/modules/access/role-assignments";
import type { ApiTest } from "./api";

// Convex's test accounts and roles.testing, for tests that act as several members: a signed-in account with a session,
// its profile, and roles given or taken through the roles functions themselves, so each change is checked and logged.

let joined = 0;

/** A signed-in account named after its email; `onboarded` gives it a completed profile, joined after the previous one. */
export async function account(t: ApiTest, email: string, { onboarded = true, name = email.split("@")[0]!, image = null as string | null } = {}) {
  const id = email.split("@")[0]!.replace(/\W/g, "-"), at = new Date();
  await t.run(async (tx) => {
    await tx.insert(authUser).values({ id, email, name, emailVerified: true, image, createdAt: at, updatedAt: at });
    await tx.insert(authSession).values({ id: `s-${id}`, userId: id, token: `t-${id}`, createdAt: at, updatedAt: at, expiresAt: new Date(at.getTime() + 86_400_000) });
    await tx.insert(memberProfiles).values({
      ownerId: id, fullName: name, campus: "IPB University", studyProgram: "Ilmu Komputer", nextStep: 4, revision: 4, updatedAt: Date.now(),
      memberType: "member", completedAt: onboarded ? Date.now() + ++joined : null,
    });
  });
  return Object.assign(t.withIdentity({ subject: id, sessionId: `s-${id}`, email }), { id });
}
export type Account = Awaited<ReturnType<typeof account>>;

/** The ID of a seeded system role (`seedRoles`), as Convex's `systemRoleId`. */
export async function systemRoleId(t: ApiTest, system: string) {
  const [role] = await t.run((tx) => tx.select({ id: roles.id }).from(roles).where(eq(roles.system, system)));
  if (!role) throw new Error(`No seeded role "${system}": run seedRoles first`);
  return role.id;
}

export const giveRole = async (t: ApiTest, actor: Account, ownerId: string, system: string) =>
  actor.mutation(assign, { roleId: await systemRoleId(t, system), ownerId });
export const takeRole = async (t: ApiTest, actor: Account, ownerId: string, system: string) =>
  actor.mutation(unassign, { roleId: await systemRoleId(t, system), ownerId });
