import { isDeepStrictEqual } from "node:util";
import { and, desc, eq, inArray, isNotNull } from "drizzle-orm";
import { t } from "elysia";
import { leagueSubmissions, leagueSubmissionVersions, leagueTeams, leagueUploads, leagueParticipants, memberProfiles, type LeagueHandoff } from "../../db/schema";
import { mutation, query, type QueryCtx } from "../../functions";
import { unique } from "../../db/unique";
import { participantAccess, requirePermission } from "../access/permissions";
import { myTeam } from "./manage";
import { checkingWork } from "./objects";
import { documentsOf } from "./mine";
import { membersOf, membershipOf, notifyTeam } from "./teams";
import { fail, writer, isRegistered } from "./writer";
import {
  documentsFirst, duplicateFiles, duplicateProblem, leagueWorks, linkProblem, missingWorks, newReceipt, normalizeLink, sameWorks, submissionLimits, workField,
} from "../../../packages/shared/src/lib/league-submission";
import { guidebookFor } from "../../../packages/shared/src/lib/league-guidebook";
import { matchesSearch } from "../../../packages/shared/src/lib/list-params";
import { pageSlice } from "../../../packages/shared/src/lib/member-table";
import { leagueSeason, trackName, type LeagueTrack } from "../../../packages/shared/src/lib/league-team";

type Version = typeof leagueSubmissionVersions.$inferSelect;
type Works = Pick<Version, "links" | "files">;
type Upload = typeof leagueUploads.$inferSelect;

function versionsOf({ db }: QueryCtx, teamId: string) {
  return db.select().from(leagueSubmissionVersions).where(eq(leagueSubmissionVersions.teamId, teamId))
    .orderBy(desc(leagueSubmissionVersions.version));
}

async function uploadsOf({ db }: QueryCtx, works: Works[]) {
  const ids = [...new Set(works.flatMap((w) => w.files.map((f) => f.uploadId)))];
  const rows = ids.length ? await db.select().from(leagueUploads).where(inArray(leagueUploads.id, ids)) : [];
  return new Map(rows.map((row) => [row.id, row]));
}

/** The links and files that belong to the team's category now, each file with what the server kept of it. */
function worksOf(uploads: Map<string, Upload>, teamId: string, track: LeagueTrack, source: Works, editing = false) {
  const links = source.links.filter((item) => workField(track, item.field)?.kind === "link");
  const files = [];
  for (const item of source.files) {
    if (workField(track, item.field)?.kind !== "file") continue;
    const upload = uploads.get(item.uploadId);
    if (!upload || upload.teamId !== teamId || upload.field !== item.field) continue;
    const checking = editing && checkingWork(upload);
    if (upload.status !== "stored" && !checking) continue;
    files.push({ field: item.field, uploadId: item.uploadId, name: upload.name, size: upload.size, type: upload.type,
      sha256: upload.sha256 ?? "", uploadedAt: upload.checkedAt ?? upload.createdAt, ...(checking && { checking: true }) });
  }
  return { links, files };
}

// Resolve the whole page's files and submitter names in batches, including earlier revisions.
async function views(ctx: QueryCtx, versions: Version[]) {
  const owners = [...new Set(versions.map((row) => row.submittedBy))];
  const participants = await ctx.db.select().from(leagueParticipants)
    .where(and(inArray(leagueParticipants.ownerId, owners), eq(leagueParticipants.season, leagueSeason)));
  const members = await ctx.db.select().from(memberProfiles).where(inArray(memberProfiles.ownerId, owners));
  const names = new Map([...members, ...participants].map((row) => [row.ownerId, row.fullName]));
  const uploads = await uploadsOf(ctx, versions);
  return versions.map((row) => ({
    teamId: row.teamId,
    view: {
      version: row.version, receipt: row.receipt, submittedAt: row.submittedAt, submittedBy: names.get(row.submittedBy) || "Peserta",
      ...worksOf(uploads, row.teamId, row.track, row),
    },
  }));
}

/**
 * The caller's team's submission, for every member: whether the team may hand in work, what is handed in now (`final`,
 * whose `version` only names it for the next save) and whether it has been changed since the first time (`changed`).
 * `draft` is what a team saved before saving became one step, shown only until its first hand-in, to fill that form.
 * `early` is staging's `LEAGUE_SUBMISSIONS_OPEN`; the page reads the window on its own clock, as the rest of Dashboard
 * Peserta does. `uploadsReady` says whether the bucket is set up. Null without a participant profile or a team. Never
 * the team code (#192).
 */
export const current = query({
  args: t.Object({}),
  handler: async (ctx) => {
    const access = await participantAccess(ctx);
    if (!access?.participant || !access.active) return null;
    const row = await membershipOf(ctx, access.user.id);
    const team = row && (await ctx.db.select().from(leagueTeams).where(eq(leagueTeams.id, row.teamId)))[0];
    if (!team) return null;
    const versions = await versionsOf(ctx, team.id);
    const final = versions[0] ? (await views(ctx, [versions[0]]))[0].view : null;
    const legacy = final ? null : unique(await ctx.db.select().from(leagueSubmissions).where(eq(leagueSubmissions.teamId, team.id)).limit(2), "legacy draft");
    // Only the captain can resume a form. Never expose object keys, rejected files or unconfirmed grants.
    const form = team.handoff && team.handoff.track === team.track && team.captainId === access.user.id && !team.withdrawnAt
      ? worksOf(await uploadsOf(ctx, [team.handoff]), team.id, team.track, team.handoff, true) : null;
    return {
      early: ctx.config.leagueSubmissionsOpen, uploadsReady: ctx.config.leagueBucket !== null, registered: await isRegistered(ctx, team), captain: team.captainId === access.user.id,
      track: team.track, guidebook: guidebookFor(team.track) !== null,
      // How many registration documents are still not uploaded; "Kumpulkan" waits for all of them (#520).
      documentsMissing: (await documentsOf(ctx, team.id, await membersOf(ctx, team.id))).missing,
      draft: legacy ? worksOf(await uploadsOf(ctx, [legacy]), team.id, team.track, legacy) : null, final,
      // Handed in more than once: the team reads "terakhir diubah", never a version number.
      changed: versions.length > 1,
      verification: team.handoff ? { submittedAt: team.handoff.submittedAt, error: team.handoff.error ?? null, form } : null,
    };
  },
});

const receiptOf = (row: Pick<Version, "version" | "receipt" | "submittedAt">) => ({ version: row.version, receipt: row.receipt, submittedAt: row.submittedAt });
type Answer = ReturnType<typeof receiptOf> | { pending: true; submittedAt: number; receipt?: never; version?: never };

async function publish(ctx: QueryCtx, teamId: string, form: LeagueHandoff) {
  const version = {
    teamId, season: leagueSeason, track: form.track, version: form.base + 1, draftRevision: 0, receipt: newReceipt(),
    links: form.links, files: form.files, submittedAt: form.submittedAt, submittedBy: form.submittedBy, guidebookAccepted: form.guidebookAccepted,
  };
  await ctx.db.insert(leagueSubmissionVersions).values(version);
  await ctx.db.update(leagueTeams).set({ handoff: null, submittedAt: form.submittedAt, updatedAt: Date.now() }).where(eq(leagueTeams.id, teamId));
  await notifyTeam(ctx, teamId, ["leagueSubmissions.current"]);
  return receiptOf(version);
}

// Runs in the same serializable transaction as the file verdict. Two last checks racing must
// see one another on retry; the winner consumes the intent and publishes exactly one receipt.
export async function finishHandoff(ctx: QueryCtx, teamId: string, uploadId: string) {
  const [team] = await ctx.db.select().from(leagueTeams).where(eq(leagueTeams.id, teamId));
  const form = team?.handoff;
  if (!form || !form.files.some((item) => item.uploadId === uploadId)) return;
  if (form.error) {
    // Another file finished after the first refusal. Refresh the captain's recoverable selections.
    await notifyTeam(ctx, teamId, ["leagueSubmissions.current"]);
    return;
  }
  const uploads = await uploadsOf(ctx, [form]);
  const rows = form.files.map((item) => uploads.get(item.uploadId));
  const bad = rows.find((row) => row?.status === "rejected");
  let error = bad ? `${bad.name}: ${bad.error ?? "Berkas ditolak."}` : null;
  if (!error && rows.some((row) => row?.status === "pending")) return;
  const works = worksOf(uploads, teamId, form.track, form);
  const same = duplicateFiles(works.files)[0];
  if (same) error = duplicateProblem(form.track, same);
  if (!error && works.files.length !== form.files.length) error = "Berkas yang dikumpulkan tidak ditemukan.";
  // The captain was authorized at arrival. A later handover cannot invalidate that submission.
  if (!error && (team.withdrawnAt || team.track !== form.track)) error = "Data tim berubah saat berkas diperiksa.";
  if (!error) {
    const [latest] = await versionsOf(ctx, teamId);
    if ((latest?.version ?? 0) !== form.base) error = "Karya timmu sudah berubah.";
  }
  if (error) {
    await ctx.db.update(leagueTeams).set({ handoff: { ...form, error } }).where(eq(leagueTeams.id, teamId));
    await notifyTeam(ctx, teamId, ["leagueSubmissions.current"]);
  } else await publish(ctx, teamId, form);
}

/**
 * Keep only the latest complete, timely form. A signed PUT grant alone never counts. Only the final
 * successful verdict can replace the previous version. Identical retries return the existing acknowledgement
 * or receipt, including after close.
 */
export const save = mutation({
  args: t.Object({ base: t.Number(), links: t.Array(t.Object({ field: t.String(), url: t.String() })), files: t.Array(t.Object({ field: t.String(), uploadId: t.String() })), accepted: t.Boolean() }),
  handler: async (ctx, args): Promise<Answer> => {
    const mine = await myTeam(ctx);
    const track = mine.team.track;
    const versions = await versionsOf(ctx, mine.team.id);
    const latest = versions[0];
    // What the form holds, as far as it is valid: the problems are named below, once the caller is known to be the captain.
    const uploads = await uploadsOf(ctx, latest ? [args, latest] : [args]);
    const errors: Record<string, string> = {};
    const links = [];
    const files = [];
    let stray: string | null = null;
    let checking = false;
    for (const field of leagueWorks[track]) {
      if (field.kind === "link") {
        const typed = args.links.find((item) => item.field === field.key)?.url ?? "";
        const problem = linkProblem(field, typed);
        if (problem) errors[field.key] = problem;
        else if (typed.trim()) links.push({ field: field.key, url: normalizeLink(typed)! });
        continue;
      }
      const item = args.files.find((entry) => entry.field === field.key);
      const upload = item && uploads.get(item.uploadId);
      if (upload && upload.teamId === mine.team.id && upload.field === field.key &&
          (upload.status === "stored" || checkingWork(upload)) && (upload.checkedAt ?? upload.createdAt) <= ctx.receivedAt) {
        files.push({ field: field.key, uploadId: upload.id });
        if (upload.status === "pending") checking = true;
      } else if (item) stray ??= field.label;
    }
    const works = worksOf(uploads, mine.team.id, track, { links, files });
    const clean = !Object.keys(errors).length && args.files.length === files.length;
    const pending = mine.team.handoff;
    if (clean && pending && !pending.error && args.accepted && pending.submittedBy === mine.user.id && pending.base === args.base &&
        isDeepStrictEqual(pending.files, files) && isDeepStrictEqual(pending.links, links)) return { pending: true, submittedAt: pending.submittedAt };
    if (!checking && clean && latest && (!pending || args.base !== latest.version) && mine.team.captainId === mine.user.id &&
        sameWorks(works, worksOf(uploads, mine.team.id, latest.track, latest))) return receiptOf(latest);
    const { user, team } = await writer(ctx);
    const base = latest?.version ?? 0;
    // An earlier check can publish while this newer HTTP request is still authenticating. Advance
    // over that one receipt only, never over an edit already visible when this request arrived.
    const raced = latest && args.base + 1 === base && latest.submittedAt < ctx.receivedAt && latest.creationTime > ctx.receivedAt;
    if ((args.base !== base && !raced) || (pending && pending.submittedAt > ctx.receivedAt) || (latest && latest.submittedAt > ctx.receivedAt)) {
      fail("CONFLICT", "Karya timmu diubah dari perangkat lain; muat ulang halaman ini, lalu ubah lagi.");
    }
    if (Object.keys(errors).length) fail("VALIDATION", "Periksa tautan yang ditandai, lalu simpan lagi.", errors);
    if (stray) fail("VALIDATION", `Berkas ${stray} tidak ditemukan. Unggah ulang berkasnya.`);
    if (args.files.length !== files.length) fail("VALIDATION", "Pilih satu berkas untuk tiap butir.");
    if (!args.accepted) fail("VALIDATION", "Centang pernyataan di atas tombolnya.");
    const members = await membersOf(ctx, team.id);
    const documents = await documentsOf(ctx, team.id, members);
    if (!documents.submitted) fail("DOCUMENTS", documentsFirst(documents.missing));
    const missing = missingWorks(track, { links, files });
    if (missing.length) fail("INCOMPLETE", `Belum lengkap: ${missing.join(", ")}.`);
    const same = duplicateFiles(works.files)[0];
    if (same) fail("DUPLICATE", duplicateProblem(track, same));
    const submittedAt = ctx.receivedAt;
    if (versions.filter((row) => row.submittedAt > submittedAt - submissionLimits.windowMs).length >= submissionLimits.submitsPerHour) fail("RATE_LIMITED", "Timmu terlalu sering menyimpan karya. Coba lagi sebentar lagi.");
    const form = { links, files, base, track, submittedAt, submittedBy: user.id, guidebookAccepted: guidebookFor(track) !== null };
    if (!checking) return publish(ctx, team.id, form);
    await ctx.db.update(leagueTeams).set({ handoff: form }).where(eq(leagueTeams.id, team.id));
    await notifyTeam(ctx, team.id, ["leagueSubmissions.current"]);
    return { pending: true, submittedAt };
  },
});

/**
 * One page of the teams that handed in work, for staff on the Tech League staff page, latest activity first (#787): in
 * `track` ("all" for every track), whose name or code holds `search`. Each row is what is handed in now and every
 * earlier save behind it (`history`, latest first). `all` counts every team that handed in, `total` those found.
 * Judging is #181, not this.
 *
 * A save stamps its team's `submittedAt`, so the season's teams, one index range, say which teams handed in and when;
 * the saves, their files and who made them are read only for the page's teams.
 */
export const staffSubmissions = query({
  args: t.Object({ search: t.String(), track: t.String(), page: t.Number(), pageSize: t.Number() }),
  handler: async (ctx, { search, track, page, pageSize }) => {
    await requirePermission(ctx, "league.view");
    const teams = await ctx.db.select({ id: leagueTeams.id, name: leagueTeams.name, track: leagueTeams.track, code: leagueTeams.code })
      .from(leagueTeams).where(and(eq(leagueTeams.season, leagueSeason), isNotNull(leagueTeams.submittedAt)))
      .orderBy(desc(leagueTeams.submittedAt), leagueTeams.creationTime, leagueTeams.id);
    const term = search.slice(0, 80);
    const found = teams.filter((team) => (track === "all" || team.track === track) && matchesSearch(term, team.name, team.code));
    const slice = pageSlice(found.length, page, pageSize);
    const batch = found.slice(slice.start, slice.end);
    const versions = await ctx.db.select().from(leagueSubmissionVersions)
      .where(inArray(leagueSubmissionVersions.teamId, batch.map((row) => row.id))).orderBy(desc(leagueSubmissionVersions.version));
    const byTeam = Map.groupBy(await views(ctx, versions), (row) => row.teamId);
    const rows = batch.map((team) => {
      const [final, ...history] = (byTeam.get(team.id) ?? []).map((row) => row.view);
      return final ? { id: team.id, name: team.name, code: team.code, track: team.track, trackName: trackName(team.track), final, history } : null;
    });
    return { rows: rows.filter((row) => row !== null), all: teams.length, total: found.length, page: slice.page, pageSize: slice.pageSize, pageCount: slice.pageCount };
  },
});
