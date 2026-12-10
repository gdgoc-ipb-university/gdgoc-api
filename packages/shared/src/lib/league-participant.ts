import { normalizeOnboarding, validateOnboarding, type InstitutionKind, type OnboardingErrors } from "./onboarding";

/**
 * A Tech League participant profile (#458, PRD 8.2): the name, whether the participant is a university or a high school
 * student, the campus or school, and the study program or major. It is onboarding's name and education screens without
 * the Instagram step, and it never asks where the participant lives (D5). `campus` holds the school for a student.
 */
export type ParticipantValues = { fullName: string; institutionKind?: InstitutionKind; campus: string; studyProgram: string };
export type ParticipantErrors = Pick<OnboardingErrors, keyof ParticipantValues>;

export function normalizeParticipant(values: ParticipantValues): ParticipantValues {
  const { fullName, institutionKind, campus, studyProgram } = normalizeOnboarding(values);
  return { fullName, campus, studyProgram, ...(institutionKind ? { institutionKind } : {}) };
}

/** Onboarding's rules for the name and the education screen, with the level required, as on onboarding's page. */
export function validateParticipant(values: ParticipantValues): ParticipantErrors {
  return { ...validateOnboarding(values, 1), ...validateOnboarding(values, 2, { requireKind: true }) };
}

type MemberProfile = { fullName: string; campus: string; studyProgram: string; institutionKind?: InstitutionKind; completedAt?: number };

/**
 * What the participant form starts from: a member's member profile, which they confirm (PRD 8.2), else the Google name.
 * A member profile saved before the level was asked had a campus, as onboarding reads it.
 */
export function participantPrefill(member: MemberProfile | null, googleName: string) {
  if (!member?.completedAt) return { fromMember: false, values: { fullName: googleName.trim(), campus: "", studyProgram: "" } satisfies ParticipantValues };
  const institutionKind = member.institutionKind ?? (member.campus ? "campus" as const : undefined);
  return { fromMember: true, values: { fullName: member.fullName, campus: member.campus, studyProgram: member.studyProgram, ...(institutionKind ? { institutionKind } : {}) } satisfies ParticipantValues };
}
