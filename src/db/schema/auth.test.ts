import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { type TestDatabase, testDatabase } from "../../../test/db";
import { authSession, authUser } from "./auth";

let t: TestDatabase;
beforeAll(async () => {
  t = await testDatabase();
});
afterAll(() => t.drop());

const now = new Date("2026-12-11T00:00:00Z");

describe("Better Auth's tables", () => {
  it("keep a converted user's Convex id, which the app's ownerId columns point to", async () => {
    await t.db.insert(authUser).values({ id: "k57a9x2m4q8w1e3r5t7y9u0i2o4p6a8s", name: "Rania", email: "rania@example.com", emailVerified: true, createdAt: now, updatedAt: now });
    const [row] = await t.db.select({ id: authUser.id }).from(authUser);
    expect(row!.id).toBe("k57a9x2m4q8w1e3r5t7y9u0i2o4p6a8s");
  });

  it("refuse a second account with the same email, and a second session with the same token", async () => {
    const same = { name: "Lain", email: "rania@example.com", emailVerified: true, createdAt: now, updatedAt: now };
    await expect(Promise.resolve(t.db.insert(authUser).values({ id: "other", ...same })))
      .rejects.toMatchObject({ cause: { constraint: "auth_user_email" } });
    const session = { token: "t0k3n", userId: "k57a9x2m4q8w1e3r5t7y9u0i2o4p6a8s", expiresAt: now, createdAt: now, updatedAt: now };
    await t.db.insert(authSession).values({ id: "s1", ...session });
    await expect(Promise.resolve(t.db.insert(authSession).values({ id: "s2", ...session })))
      .rejects.toMatchObject({ cause: { constraint: "auth_session_token" } });
  });
});
