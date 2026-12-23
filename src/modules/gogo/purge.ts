import { and, eq, gte, inArray, lt } from "drizzle-orm";
import { t } from "elysia";
import { wibDay } from "../../../packages/shared/src/lib/gathering";
import { ACTIVITY_MS, AUDIT_MS, TOMBSTONE_MS } from "../../../packages/shared/src/lib/gogo";
import { gogoActivity, gogoAudit, gogoChannels, gogoDays, gogoFacts, gogoTeachers } from "../../db/schema/gogo";
import { mutation } from "../../functions";
import { purgeDms } from "./dms";
import { gogoState, nextVersion, patchState } from "./store";

// The next daily run takes the rest. Move the reset floor only past tombstones we actually deleted.
export const purge = mutation({
  internal: true,
  args: t.Object({}),
  handler: async (ctx) => {
    const { db } = ctx;
    const now = Date.now(), cutoff = now - TOMBSTONE_MS;
    const oldFacts = db.select({ id: gogoFacts.id }).from(gogoFacts)
      .where(and(gte(gogoFacts.deletedAt, 0), lt(gogoFacts.deletedAt, cutoff)))
      .orderBy(gogoFacts.deletedAt, gogoFacts.creationTime, gogoFacts.id).limit(500);
    const facts = await db.delete(gogoFacts).where(inArray(gogoFacts.id, oldFacts)).returning({ version: gogoFacts.version });
    const oldTeachers = db.select({ id: gogoTeachers.id }).from(gogoTeachers)
      .where(and(gte(gogoTeachers.removedAt, 0), lt(gogoTeachers.removedAt, cutoff)))
      .orderBy(gogoTeachers.removedAt, gogoTeachers.creationTime, gogoTeachers.id).limit(500);
    const teachers = await db.delete(gogoTeachers).where(inArray(gogoTeachers.id, oldTeachers)).returning({ version: gogoTeachers.version });
    const channels = await db.delete(gogoChannels).where(and(eq(gogoChannels.gone, true), lt(gogoChannels.goneAt, now - ACTIVITY_MS)))
      .returning({ id: gogoChannels.id });
    if (channels.length) {
      // No channel tombstones on the wire: reset even a bot that pulled the last version before this purge.
      await patchState(ctx, { floor: await nextVersion(ctx) });
    } else if (facts.length || teachers.length) {
      const state = await gogoState(ctx);
      const floor = Math.max(state.floor, ...[...facts, ...teachers].map((row) => row.version));
      if (floor > state.floor) await patchState(ctx, { floor });
    }

    const oldAudit = db.select({ id: gogoAudit.id }).from(gogoAudit).where(lt(gogoAudit.at, now - AUDIT_MS))
      .orderBy(gogoAudit.at, gogoAudit.creationTime, gogoAudit.id).limit(500);
    await db.delete(gogoAudit).where(inArray(gogoAudit.id, oldAudit));
    const oldDay = wibDay(now - ACTIVITY_MS);
    const oldActivity = db.select({ id: gogoActivity.id }).from(gogoActivity).where(lt(gogoActivity.day, oldDay))
      .orderBy(gogoActivity.day, gogoActivity.channelId, gogoActivity.creationTime, gogoActivity.id).limit(500);
    await db.delete(gogoActivity).where(inArray(gogoActivity.id, oldActivity));
    const oldDays = db.select({ id: gogoDays.id }).from(gogoDays).where(lt(gogoDays.day, oldDay))
      .orderBy(gogoDays.day, gogoDays.creationTime, gogoDays.id).limit(500);
    await db.delete(gogoDays).where(inArray(gogoDays.id, oldDays));
    await purgeDms(ctx, now);
    return null;
  },
});
