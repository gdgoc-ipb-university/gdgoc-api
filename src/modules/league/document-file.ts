import { and, eq } from "drizzle-orm";
import { documentFileName, documentKind } from "../../../packages/shared/src/lib/league-document";
import type { FileFormat } from "../../../packages/shared/src/lib/league-submission";
import { leagueDocuments, leagueTeams } from "../../db/schema/league";
import { ApiError, type MutationCtx } from "../../functions";
import type { AccountAccess } from "../access/permissions";
import { profileName, teamOf } from "./file-context";
import type { OpenFile } from "./file-open";

export async function documentFile(ctx: MutationCtx, caller: AccountAccess, id: string, viewing: boolean): Promise<OpenFile> {
  const [doc] = await ctx.db.select({
    ownerId: leagueDocuments.ownerId, kind: leagueDocuments.kind, format: leagueDocuments.format, key: leagueDocuments.key,
    name: leagueDocuments.name, teamId: leagueTeams.id, season: leagueTeams.season, captainId: leagueTeams.captainId,
    teamName: leagueTeams.name, code: leagueTeams.code,
  }).from(leagueDocuments).innerJoin(leagueTeams, eq(leagueTeams.id, leagueDocuments.teamId))
    .where(and(eq(leagueDocuments.id, id), eq(leagueDocuments.status, "stored")));
  const userId = caller.user.id;
  const own = doc && (userId === doc.ownerId || userId === doc.captainId) && await teamOf(ctx, userId, doc.season) === doc.teamId;
  if (!doc || (!own && !caller.permissions.has("league.documents.review"))) {
    throw new ApiError("NOT_FOUND", "Dokumen ini tidak ditemukan.", 404);
  }
  if (own && !viewing) return { key: doc.key, code: doc.code, name: doc.name, audit: null };

  const member = await profileName(ctx, doc.ownerId);
  return {
    key: doc.key, code: doc.code, name: own ? doc.name : documentFileName(doc.code, doc.kind, member, doc.format as FileFormat),
    audit: { change: "leagueDocumentDownload", targetId: doc.ownerId, from: `${documentKind(doc.kind)?.label ?? doc.kind} · ${member}, tim “${doc.teamName}”` },
  };
}
