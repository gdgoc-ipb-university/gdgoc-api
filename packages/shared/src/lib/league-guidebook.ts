import type { LeagueTrack } from "./league-team";
import { techLeague } from "./tech-league";

// The guidebooks (#512, PRD 8.1): one per category and an optional general one, from `techLeague.guidebooks`. Where a
// guidebook is shown it offers "Lihat guidebook", which opens the link in a new tab, and "Unduh" where a plain download
// exists. While a link is unset, the page says so and links nothing.

export type Guidebooks = Record<"general" | LeagueTrack, string | null>;
// The setting has a key for every track and nothing else.
techLeague.guidebooks satisfies Guidebooks;

/** What shows in place of a guidebook's links until it is shared. */
export const guidebookPending = "Guidebook dibagikan di sini setelah terbit.";

/** The guidebook a team in `track` follows: its category's, else the general one; null while neither is set. */
export function guidebookFor(track: LeagueTrack, books: Guidebooks = techLeague.guidebooks) {
  return books[track] ?? books.general;
}

/** Whether any guidebook is set at all. */
export const anyGuidebook = (books: Guidebooks = techLeague.guidebooks) => Object.values(books).some(Boolean);

/** A Google Drive file's id, from its sharing link (`/file/d/<id>/…`) or an `open?id=` or `uc?id=` link. */
const driveFile = /^https:\/\/drive\.google\.com\/(?:file\/d\/([\w-]+)|(?:open|uc)\?(?:[^#]*&)?id=([\w-]+))/;

/** A Google Docs document's id, from its link with or without `/edit`, `/view` or `/preview` after it. */
const googleDoc = /^https:\/\/docs\.google\.com\/document\/d\/([\w-]+)(?:[/?#]|$)/;

/**
 * Where "Unduh" goes for a guidebook link, or null where a plain download isn't possible (a Drive folder, a page): a
 * Drive file downloads through Drive's direct-download address for its id, a Google Docs document as its PDF export
 * (Program & Development's guidebook drafts are Docs), and a link to a PDF is the file, on another site or on this one
 * (a path such as `/league/guidebook/business-plan.pdf`, a file in `public/`).
 */
export function guidebookDownload(url: string): string | null {
  if (/^\/(?!\/)[^?#]*\.pdf$/i.test(url)) return url;
  const drive = url.match(driveFile);
  if (drive) return `https://drive.google.com/uc?export=download&id=${drive[1] ?? drive[2]}`;
  const doc = url.match(googleDoc);
  if (doc) return `https://docs.google.com/document/d/${doc[1]}/export?format=pdf`;
  try {
    const { protocol, pathname } = new URL(url);
    return protocol === "https:" && /\.pdf$/i.test(pathname) ? url : null;
  } catch {
    return null;
  }
}
