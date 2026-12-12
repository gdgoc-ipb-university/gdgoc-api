import { sql } from "drizzle-orm";
import type { Db, Tx } from "../db/client";

/** Only invalidations cross the socket. The HTTP query checks access and supplies the data. */
export type Notice = { topic: string; queries: string[] };
export const topicPattern = /^(?:(?:team|member|challenge):[A-Za-z0-9_-]{1,128}|board:(?:challenge|run)|staff:(?:documents|withdrawals|support))$/;
const queryPattern = /^[a-zA-Z]+\w*\.[a-zA-Z]+\w*$/;
function names(queries: unknown): queries is string[] {
  return Array.isArray(queries) && queries.length > 0 && queries.every((name) => typeof name === "string" && queryPattern.test(name));
}

/** Always use the caller's transaction. Postgres delivers on commit and discards a notice on rollback. */
export async function notify(db: Tx, topic: string, queries: string[]) {
  if (!topicPattern.test(topic) || !names(queries)) throw new Error("Invalid live notice");
  await db.execute(sql`select pg_notify('live', ${JSON.stringify({ topic, queries })})`);
}

type Publish = (topic: string, message: string) => void;
export const boardIntervalMs = 2000;
export const broadcast = "live:refresh";

/** Each API process listens once. A board's first change opens a fixed window, so a busy board never starves. */
export async function listenLive(db: Db, publish: Publish) {
  const boards = new Map<string, { queries: Set<string>; timer: ReturnType<typeof setTimeout> }>();
  const send = (topic: string, queries: string[]) => publish(topic, JSON.stringify({ topic, queries }));
  let ready = false;
  const subscription = await db.$client.listen("live", (payload) => {
    let notice: Partial<Notice> | null;
    try { notice = JSON.parse(payload); } catch { return; }
    const { topic, queries } = notice ?? {};
    if (typeof topic !== "string" || !topicPattern.test(topic) || !names(queries)) return;
    if (!topic.startsWith("board:")) return send(topic, queries);
    const pending = boards.get(topic);
    if (pending) {
      for (const name of queries) pending.queries.add(name);
      return;
    }
    const all = new Set(queries);
    const timer = setTimeout(() => {
      boards.delete(topic);
      send(topic, [...all]);
    }, boardIntervalMs);
    boards.set(topic, { queries: all, timer });
  }, () => {
    // Bun restores LISTEN after a lost connection. NOTIFY has no replay, so invalidate all live queries.
    if (ready) publish(broadcast, JSON.stringify({ type: "refresh" }));
    ready = true;
  });
  return async () => {
    await subscription.unlisten();
    for (const board of boards.values()) clearTimeout(board.timer);
    boards.clear();
  };
}
