import { eq, inArray } from "drizzle-orm";
import { t } from "elysia";
import { channelFilters, inChannelFilter, recentDays, validPauseEnd, type ChannelFilter } from "../../../packages/shared/src/lib/gogo";
import { matchesSearch } from "../../../packages/shared/src/lib/list-params";
import { pageSlice } from "../../../packages/shared/src/lib/member-table";
import { gogoActivity, gogoChannels, gogoDays, gogoLivelinesses } from "../../db/schema/gogo";
import { ApiError, mutation, query } from "../../functions";
import { requirePermission } from "../access/permissions";
import { audit, gogoState, nextVersion, patchState } from "./store";

export const channels = query({
  args: t.Object({
    search: t.String(), show: t.Union(channelFilters.map((value) => t.Literal(value))), keep: t.Array(t.String()), now: t.Number(),
    page: t.Number(), pageSize: t.Number(),
  }),
  handler: async (ctx, { search, show, keep, now, page, pageSize }) => {
    await requirePermission(ctx, "gogo.manage");
    const state = await gogoState(ctx);
    const all = (await ctx.db.select().from(gogoChannels).orderBy(gogoChannels.creationTime, gogoChannels.id)).filter((row) => !row.gone)
      .sort((a, b) => (a.category ?? "").localeCompare(b.category ?? "", "id") || a.position - b.position);
    const term = search.trim().slice(0, 80).replace(/^#/, "");
    const found = all.filter((row) => matchesSearch(term, row.name, row.category));
    const counts = Object.fromEntries(channelFilters.map((value) => [value, found.filter((row) => inChannelFilter(row, value, now)).length])) as Record<ChannelFilter, number>;
    const kept = new Set(keep.slice(0, 200));
    const matching = found.filter((row) => inChannelFilter(row, show, now) || kept.has(row.channelId));
    const slice = pageSlice(matching.length, page, pageSize);
    return {
      configured: state.channelsConfigured, all: all.length, counts,
      rows: matching.slice(slice.start, slice.end).map((row) => ({
        channelId: row.channelId, name: row.name, category: row.category ?? null, envChat: row.envChat,
        reads: row.reads, chimes: row.chimes, liveliness: row.liveliness, paused: row.paused, pausedUntil: row.pausedUntil ?? null,
      })),
      total: matching.length, page: slice.page, pageSize: slice.pageSize, pageCount: slice.pageCount,
    };
  },
});

const onOff = (value: boolean) => (value ? "on" : "off");

/**
 * Saves one channel's settings. The first save makes the site's settings decide where Gogo reads, over CHAT_CHANNEL_IDS,
 * so every channel takes a new version and the bot gets the whole set.
 */
export const saveChannel = mutation({
  args: t.Object({ channelId: t.String(), reads: t.Boolean(), chimes: t.Boolean(), liveliness: t.Union(gogoLivelinesses.map((value) => t.Literal(value))), paused: t.Boolean(), pausedUntil: t.Union([t.Number(), t.Null()]) }),
  handler: async (ctx, { channelId, reads, chimes, liveliness, paused, pausedUntil }) => {
    const actor = await requirePermission(ctx, "gogo.manage");
    const [row] = await ctx.db.select().from(gogoChannels).where(eq(gogoChannels.channelId, channelId)).limit(1);
    if (!row || row.gone) throw new ApiError("NOT_FOUND", "Channel ini belum dilaporkan Gogo.", 404);
    const now = Date.now(), until = paused ? pausedUntil : null;
    if (paused && !validPauseEnd(until, now)) throw new ApiError("INVALID", "Jeda berakhir dalam setahun ke depan, atau sampai dilanjutkan.", 400);
    const changes = [
      row.reads !== reads && `reads=${onOff(reads)}`, row.chimes !== chimes && `chimes=${onOff(chimes)}`,
      row.liveliness !== liveliness && `liveliness=${liveliness}`,
      (row.paused !== paused || (row.pausedUntil ?? null) !== until) && `paused=${paused ? until ?? "on" : "off"}`,
    ].filter((change): change is string => Boolean(change));
    const configured = (await gogoState(ctx)).channelsConfigured;
    if (!changes.length && configured) return null;
    if (!configured) {
      await patchState(ctx, { channelsConfigured: true });
      const others = await ctx.db.select({ id: gogoChannels.id }).from(gogoChannels).orderBy(gogoChannels.creationTime, gogoChannels.id);
      for (const other of others) {
        if (other.id !== row.id) await ctx.db.update(gogoChannels).set({ version: await nextVersion(ctx) }).where(eq(gogoChannels.id, other.id));
      }
    }
    await ctx.db.update(gogoChannels).set({ reads, chimes, liveliness, paused, pausedUntil: until, version: await nextVersion(ctx), updatedAt: now }).where(eq(gogoChannels.id, row.id));
    await audit(ctx, { via: "dashboard", actorId: actor.user.id, action: "channelChanged", target: channelId, detail: [...(configured ? [] : ["configured"]), ...changes].join(",") });
    return null;
  },
});

/** Hands the choice of channels back to CHAT_CHANNEL_IDS, and sets every channel back to it. */
export const resetChannels = mutation({
  args: t.Object({}),
  handler: async (ctx) => {
    const actor = await requirePermission(ctx, "gogo.manage");
    if (!(await gogoState(ctx)).channelsConfigured) return null;
    await patchState(ctx, { channelsConfigured: false });
    await ctx.db.update(gogoChannels).set({
      reads: gogoChannels.envChat, chimes: true, liveliness: "normal", paused: false, pausedUntil: null, updatedAt: Date.now(),
    });
    await audit(ctx, { via: "dashboard", actorId: actor.user.id, action: "channelsReset", target: "all" });
    return null;
  },
});

/** The last 7, 14 or 30 WIB days: each day's counts per channel and its limit use, with the channels' names. */
export const activity = query({
  args: t.Object({ days: t.Union([t.Literal(7), t.Literal(14), t.Literal(30)]) }),
  handler: async (ctx, { days }) => {
    await requirePermission(ctx, "gogo.manage");
    const list = recentDays(Date.now(), days);
    const counts = await ctx.db.select().from(gogoActivity).where(inArray(gogoActivity.day, list)).orderBy(gogoActivity.day, gogoActivity.channelId);
    const byDay = await ctx.db.select().from(gogoDays).where(inArray(gogoDays.day, list));
    const rows = list.map((day) => counts.filter((row) => row.day === day));
    const limits = new Map(byDay.map((row) => [row.day, row.limits]));
    const names = new Map((await ctx.db.select().from(gogoChannels).orderBy(gogoChannels.creationTime, gogoChannels.id)).map((row) => [row.channelId, row.name]));
    const ids = [...new Set(rows.flat().map((row) => row.channelId))];
    return {
      days: list.map((day, index) => ({
        day, limits: limits.get(day) ?? null,
        channels: rows[index].map(({ channelId, answers, chimeIns, reactions, requests, limited, learned, costMicroUsd }) => ({ channelId, answers, chimeIns, reactions, requests, limited, learned, costMicroUsd })),
      })),
      channels: ids.map((channelId) => ({ channelId, name: channelId === "dm" ? null : names.get(channelId) ?? null })),
    };
  },
});
