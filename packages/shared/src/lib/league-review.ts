import { leagueDocuments, type DocumentReview } from "./league-document";
import { registrationFilters, type RegistrationFilter } from "./league-staff";
import { leagueTracks, registrationLabels, type RegistrationState } from "./league-team";
import { institutionKindLabels, type InstitutionKind } from "./onboarding";

// Reviewing Tech League registration documents team by team (#681): where each team's documents stand, which list a
// team belongs in, and how the list is ordered. `convex/leagueDocuments.ts` builds the rows; the dashboard reads them.

/**
 * Where a team's documents stand for a reviewer, the most pressing first: something waits for a reviewer; a reviewer
 * asked again and the team has not uploaded a new file; files are missing; every document is accepted. A team the
 * committee confirmed as withdrawn (#589) needs no review and has a state of its own.
 */
export const reviewStates = ["waiting", "again", "missing", "accepted"] as const;
export type ReviewState = (typeof reviewStates)[number] | "withdrawn";

export const reviewStateLabels: Record<ReviewState, string> = {
  waiting: "Perlu diperiksa", again: "Diminta ulang", missing: "Belum lengkap", accepted: "Dokumen lengkap", withdrawn: "Mengundurkan diri",
};

/** One team's documents in numbers: every current member's three kinds, by review state. */
export type DocumentCounts = { needed: number; accepted: number; waiting: number; again: number; missing: number };

export function reviewStateOf(counts: DocumentCounts, withdrawn: boolean): ReviewState {
  if (withdrawn) return "withdrawn";
  if (counts.waiting) return "waiting";
  if (counts.again) return "again";
  if (counts.missing || !counts.needed) return "missing";
  return "accepted";
}

/** A stored document as the list needs it. */
export type StoredDocument = { teamId: string; ownerId: string; review: DocumentReview; at: number };

/**
 * Each team's counts from its current members and the season's stored documents, and since when its oldest waiting
 * document has waited. A document of someone no longer in the team does not count. `kinds` is how many documents each
 * member owes among those given: all three, or one when the documents are of one kind (#786).
 */
export function countDocuments(members: readonly { teamId: string; ownerId: string }[], documents: readonly StoredDocument[], kinds: number = leagueDocuments.kinds.length) {
  const current = new Set(members.map((member) => `${member.teamId}:${member.ownerId}`));
  const teams = new Map<string, DocumentCounts & { waitingSince: number | null; lastUploadAt: number | null }>();
  const of = (teamId: string) => {
    let row = teams.get(teamId);
    if (!row) teams.set(teamId, row = { needed: 0, accepted: 0, waiting: 0, again: 0, missing: 0, waitingSince: null, lastUploadAt: null });
    return row;
  };
  for (const member of members) of(member.teamId).needed += kinds;
  for (const document of documents) {
    if (!current.has(`${document.teamId}:${document.ownerId}`)) continue;
    const row = of(document.teamId);
    row[document.review]++;
    row.lastUploadAt = Math.max(row.lastUploadAt ?? 0, document.at);
    if (document.review === "waiting") row.waitingSince = Math.min(row.waitingSince ?? Infinity, document.at);
  }
  for (const row of teams.values()) row.missing = Math.max(0, row.needed - row.accepted - row.waiting - row.again);
  return teams;
}

/** The list's order: what waits longest first; within a state without a wait, by team name. */
export function compareReviewRows(a: { name: string; waitingSince: number | null }, b: { name: string; waitingSince: number | null }) {
  if (a.waitingSince !== null || b.waitingSince !== null) return (a.waitingSince ?? Infinity) - (b.waitingSince ?? Infinity);
  return a.name.localeCompare(b.name, "id", { numeric: true });
}

/** Whether a team matches what a reviewer typed: its name, its code, or a member's name, ignoring case. */
export function matchesTeamSearch(term: string, team: { name: string; code: string }, memberNames: readonly string[] = []) {
  const needle = term.trim().toLowerCase();
  if (!needle) return true;
  return [team.name, team.code, ...memberNames].some((value) => value.toLowerCase().includes(needle));
}

/** The filter the list opens on, and the ones a reviewer can pick: a state, or every team. */
export const reviewFilters = [...reviewStates, "all"] as const;
export type ReviewFilter = (typeof reviewFilters)[number];
export const reviewFilterLabels: Record<ReviewFilter, string> = { ...reviewStateLabels, all: "Semua tim" };

// The list's other filters (#786), each with "all" first as its default. A document kind narrows what the tabs and a
// row count to that kind's documents; the rest narrow which teams are listed.

/** Every kind, or one of `leagueDocuments.kinds`, named as the guidebooks do without the account's handle. */
export const reviewKinds = ["all", ...leagueDocuments.kinds.map((kind) => kind.key)] as const;
export type ReviewKind = (typeof reviewKinds)[number];
export const reviewKindLabels = Object.fromEntries([["all", "Semua"], ...leagueDocuments.kinds.map((kind) => [kind.key, kind.label.replace(/ @\S+$/, "")])]) as Record<ReviewKind, string>;

/** Where a team stands with registration, as the staff Tim tab names it (`registrationState`). */
export const reviewRegistrations = registrationFilters;
export type ReviewRegistration = RegistrationFilter;
export const reviewRegistrationLabels: Record<ReviewRegistration, string> = { all: "Semua", ...registrationLabels };

/** A team's level, from its members' participant profiles: one level for all, or "Campuran" (teams may mix, PRD 13). */
export type TeamLevel = InstitutionKind | "mixed";
export const levelFilters = ["all", "school", "campus", "mixed"] as const satisfies readonly ("all" | TeamLevel)[];
export type LevelFilter = (typeof levelFilters)[number];
export const levelFilterLabels: Record<LevelFilter, string> = { all: "Semua", ...institutionKindLabels, mixed: "Campuran" };

/** The level of a team whose members' levels are these; null while none is known. */
export function teamLevel(levels: readonly (InstitutionKind | undefined)[]): TeamLevel | null {
  const known = new Set(levels.filter((level) => level !== undefined));
  return known.size > 1 ? "mixed" : [...known][0] ?? null;
}

/** Whether a team has a withdrawal or a captain's request to remove a member waiting for the committee (#589, #672). */
export const requestFilters = ["all", "waiting", "none"] as const;
export type RequestFilter = (typeof requestFilters)[number];
export const requestFilterLabels: Record<RequestFilter, string> = { all: "Semua", waiting: "Menunggu keputusan", none: "Tidak ada" };

export type ReviewFilters = { state: ReviewFilter; track: string; kind: ReviewKind; registration: ReviewRegistration; level: LevelFilter; requests: RequestFilter };
export const noReviewFilters: Omit<ReviewFilters, "state"> = { track: "all", kind: "all", registration: "all", level: "all", requests: "all" };

/** What the list knows of one team to filter and count it: its documents in numbers for every kind and for each. */
export type ReviewFact = {
  track: string; registration: RegistrationState; level: TeamLevel | null; requests: boolean; withdrawn: boolean;
  documents: Record<ReviewKind, DocumentCounts & { waitingSince: number | null }>;
};

/** Where a team's documents of `kind` stand. */
export const reviewStateIn = (fact: ReviewFact, kind: ReviewKind) => reviewStateOf(fact.documents[kind], fact.withdrawn);

function inFilters(fact: ReviewFact, filters: ReviewFilters, except?: "state") {
  return (except === "state" || filters.state === "all" || reviewStateIn(fact, filters.kind) === filters.state)
    && (filters.track === "all" || fact.track === filters.track)
    && (filters.registration === "all" || fact.registration === filters.registration)
    && (filters.level === "all" || fact.level === filters.level)
    && (filters.requests === "all" || fact.requests === (filters.requests === "waiting"));
}

/**
 * The teams in every filter, and the counts beside each choice: each tab's teams in the other filters (`counts`, and
 * `all` for "Semua tim"), and for each select how many teams each of its options would list with the rest unchanged.
 * `levels` says the facts know their levels; without, the level's counts are null.
 */
export function filterReviewFacts<T extends ReviewFact>(facts: readonly T[], filters: ReviewFilters, { levels = true } = {}) {
  const inOthers = facts.filter((fact) => inFilters(fact, filters, "state"));
  const counts = Object.fromEntries([...reviewStates, "withdrawn" as const].map((state) => [state, inOthers.filter((fact) => reviewStateIn(fact, filters.kind) === state).length])) as Record<ReviewState, number>;
  const option = <K extends Exclude<keyof ReviewFilters, "state">>(key: K, values: readonly ReviewFilters[K][]) =>
    Object.fromEntries(values.map((value) => [value, facts.filter((fact) => inFilters(fact, { ...filters, [key]: value })).length])) as Record<ReviewFilters[K], number>;
  return {
    shown: facts.filter((fact) => inFilters(fact, filters)), counts, all: inOthers.length,
    options: {
      kind: option("kind", reviewKinds), registration: option("registration", reviewRegistrations), level: levels ? option("level", levelFilters) : null,
      track: option("track", ["all", ...leagueTracks.map((track) => track.key)]), requests: option("requests", requestFilters),
    },
  };
}

/**
 * Reasons a reviewer can pick when asking for a document again, from what each kind's hint asks for
 * (`leagueDocuments.kinds`); the reviewer can still edit one before sending. The team reads it in Dokumen.
 */
export const presetReasons: Record<string, readonly string[]> = {
  pelajar: [
    "Foto atau pindaian tidak terbaca. Unggah ulang yang jelas dan tidak terpotong.",
    "Bukan kartu pelajar, KTM, atau surat keterangan aktif.",
    "Nama di dokumen tidak sama dengan nama anggota ini.",
  ],
  instagram: [
    "Tangkapan layar tidak menunjukkan akun ini mengikuti @gdgoc.ipb.",
    "Nama akun Instagram anggota tidak terlihat di tangkapan layar.",
  ],
  twibbon: [
    "Unggahan twibbon tidak terlihat di tangkapan layar.",
    "@gdgoc.ipb belum ditandai di unggahan twibbon.",
    "Twibbon yang dipakai bukan twibbon Tech League.",
  ],
};

/** How long something has waited, for the list: "baru saja", "12 menit", "3 jam", "2 hari". */
export function waitedLabel(since: number, now: number) {
  const minutes = Math.floor(Math.max(0, now - since) / 60_000);
  if (minutes < 1) return "baru saja";
  if (minutes < 60) return `${minutes} menit`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours} jam` : `${Math.floor(hours / 24)} hari`;
}
