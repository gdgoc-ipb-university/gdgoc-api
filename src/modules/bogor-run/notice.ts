import { sql } from "drizzle-orm";
import type { Tx } from "../../db/client";

// #4's bridge only needs query names. Postgres delivers the notice when the score transaction commits.
const notice = JSON.stringify({ topic: "board:run", queries: ["bogorRun.leaderboard", "bogorRun.board"] });
export async function notifyBoard(db: Tx) {
  await db.execute(sql`select pg_notify('live', ${notice})`);
}
