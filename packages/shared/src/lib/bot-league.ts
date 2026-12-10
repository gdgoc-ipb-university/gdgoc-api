import type { SiteLinks } from "./bot-api";
import type { FaqPart } from "./faq";
import { berkasFolder, leagueCategories, leagueEntrants, leaguePrizes, leagueTheme, type LeagueJudging } from "./league-categories";
import { leagueFaq } from "./league-faq";
import { guidebookDownload, guidebookFor } from "./league-guidebook";
import { fileRule, leagueWorks } from "./league-submission";
import { leagueTeamSize, type LeagueTrack } from "./league-team";
import { leagueWithdrawals, noRefund, withdrawalStatement } from "./league-withdrawal";
import { opensAtTime, startOfDay } from "./schedule";
import { techLeague, techLeagueFees, techLeagueTwibbon } from "./tech-league";

/**
 * Tech League for the chapter bot (gdgoc-bot#207, #674, docs/BOT_API.md): what the league pages show, built from the
 * same sources (`techLeague`, `techLeagueFees`, `leagueCategories`, `leagueWorks`, `leagueFaq`, the guidebooks and
 * `leagueWithdrawals`), so a release of the site changes what Gogo reads. Field by field like the other routes, and
 * without anyone's contact: the narahubung stay on the category pages and in the guidebooks.
 */

/** They change only with a release of the site: five minutes keeps Gogo within minutes of one. */
export const leagueCache = "private, max-age=300";

const day = 86_400_000;

/** A window of WIB days as the events give theirs: `startsAt` at its opening time, `endsAt` 00:00 WIB after `end`. */
function window(start: string, end: string, opensTime?: string) {
  return { start, end, startsAt: opensAtTime({ opensAt: start, opensTime }), endsAt: startOfDay(end) + day };
}

/** A link the site's code gives, which may be a path on this site: absolute, on the league host where it has one. */
function absolute(href: string, links: SiteLinks) {
  if (/^https?:\/\//.test(href)) return href;
  // Static files (a guidebook PDF) are served on both hosts at the same path.
  if (/\.\w+$/.test(href)) return links.asset(href);
  return href === "/league" || href.startsWith("/league/") ? links.league(href.slice("/league".length) || "/") : links.page(href);
}

/** A guidebook's page and, where a plain download exists, its file; null while Program & Development haven't shared it. */
function guidebook(track: LeagueTrack, links: SiteLinks) {
  const url = guidebookFor(track);
  if (!url) return null;
  const download = guidebookDownload(url);
  return { url: absolute(url, links), download: download && absolute(download, links) };
}

/** A WhatsApp link holds someone's number: an answer with one is left out. */
const personal = (part: FaqPart) => typeof part !== "string" && /^https:\/\/(?:wa\.me|api\.whatsapp\.com)\//.test(part.href);

/** An answer as plain text, each link after its words: "Surat Pernyataan Orisinalitas (https://ipb.link/…)". */
function faqAnswer(answer: readonly FaqPart[], links: SiteLinks) {
  return answer.map((part) => {
    if (typeof part === "string") return part;
    const href = absolute(part.href, links);
    return part.text === href ? href : `${part.text} (${href})`;
  }).join("");
}

/**
 * The league as a whole, for `GET /bot/v1/league`: who may enter, the team registration and works windows, the fees,
 * each category with its page, guidebook and templates, the prizes, how to withdraw, the FAQ and the pages to send
 * people to. The timeline is `/events`.
 */
export function leagueGuide(links: SiteLinks) {
  const { registration, submission } = techLeague;
  return {
    url: links.league("/"),
    theme: leagueTheme,
    entrants: leagueEntrants,
    teamSize: { min: leagueTeamSize.min, max: leagueTeamSize.max },
    registration: window(registration.opensAt, registration.closesAt, registration.opensTime),
    submission: window(submission.opensAt, submission.closesAt),
    fees: {
      per: techLeagueFees.per,
      waves: techLeagueFees.waves.map((wave) => ({ key: wave.key, label: wave.label, ...window(wave.start, wave.end, wave.opensTime), price: wave.price })),
      payWithinDays: techLeagueFees.payment.windowDays,
    },
    categories: leagueCategories.map((category) => ({
      slug: category.slug, track: category.track, name: category.name, summary: category.summary, url: links.league(`/kategori/${category.slug}`),
      guidebook: guidebook(category.track, links),
      templates: category.templates.map((template) => ({ label: template.label, url: template.href })),
    })),
    prizes: leaguePrizes.map((prize) => ({ place: prize.place, prize: prize.prize })),
    withdrawal: {
      // What Dashboard Peserta's team page says once a team is locked (`teamLocked`, `LeagueWithdrawal`).
      rule: "Setelah kapten menekan Daftar, tim terkunci: anggota keluar dari tim, atau tim mengundurkan diri, hanya lewat surat pernyataan yang dikonfirmasi panitia, dari halaman tim di Dashboard Peserta. Sebelum itu, Keluar dari tim tidak perlu surat. Kapten yang ingin keluar sendiri menyerahkan peran kapten ke anggota lain dulu.",
      kinds: (["member", "team"] as const).map((kind) => ({ kind, label: leagueWithdrawals[kind].label, template: leagueWithdrawals[kind].templateTitle, url: leagueWithdrawals[kind].template })),
      statement: `${fileRule(withdrawalStatement)}. ${withdrawalStatement.hint}`,
      refund: noRefund,
    },
    faq: leagueFaq(techLeague).filter((item) => !item.answer.some(personal)).map((item) => ({ topic: item.topic, question: item.question, text: faqAnswer(item.answer, links) })),
    links: {
      register: links.league("/daftar"),
      schedule: links.league("/jadwal"),
      faq: links.league("/faq"),
      twibbon: links.league(techLeagueTwibbon.path),
      help: links.league("/peserta/bantuan"),
      files: berkasFolder,
      rubric: techLeague.rubricUrl,
      helpdesk: techLeague.helpdeskUrl,
    },
  };
}

function judging(stage: LeagueJudging) {
  return {
    parts: stage.parts.map((part) => ({
      name: part.name ?? null,
      items: part.items.map((item) => ({ aspect: item.aspect, weight: item.weight, detail: item.detail ?? null })),
    })),
    note: stage.note ?? null,
  };
}

/**
 * One category's guidebook, for `GET /bot/v1/league/categories/<slug>`: the same text its page shows, word for word,
 * with what a team hands in as Karya takes it. Null for a slug that isn't a category.
 */
export function leagueCategoryGuide(slug: string, links: SiteLinks) {
  const category = leagueCategories.find((each) => each.slug === slug);
  if (!category) return null;
  return {
    slug: category.slug, track: category.track, name: category.name, url: links.league(`/kategori/${category.slug}`),
    summary: category.summary, description: category.description, background: category.background, goals: [...category.goals],
    theme: category.theme, agentHeading: "agentHeading" in category ? category.agentHeading : null,
    agentRules: category.agentRules.map((rule) => ({ title: rule.title, text: rule.text })),
    works: leagueWorks[category.track].map((field) => ({
      label: field.label, required: field.required, kind: field.kind,
      rule: field.kind === "file" ? fileRule(field) : null,
      hosts: field.kind === "link" && field.hosts ? [...field.hosts] : null,
      hint: field.hint,
    })),
    final: category.final,
    criteria: { preliminary: judging(category.criteria.preliminary), final: judging(category.criteria.final), note: "note" in category.criteria ? category.criteria.note : null },
    guidebook: guidebook(category.track, links),
    templates: category.templates.map((template) => ({ label: template.label, url: template.href })),
  };
}
