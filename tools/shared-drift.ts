// Until the switch, packages/shared holds copies of gdgoc-web files (#1, gdgoc-web ADR 0025). This fails when a copy
// differs from gdgoc-web's, so a fee or a rule can't change on one side only. packages/shared/files.txt lists gdgoc-web
// paths, one per line; the copy of `src/lib/x.ts` lives at `packages/shared/src/lib/x.ts`.

/** A file's text, or null when it doesn't exist. */
export type Read = (path: string) => Promise<string | null>;

/** The paths in files.txt: one per line, blank lines and `#` comments skipped. */
export function listed(text: string): string[] {
  return text.split("\n").map((line) => line.trim()).filter((line) => line !== "" && !line.startsWith("#"));
}

/** The listed paths whose copy differs from gdgoc-web's, or is missing on either side, in list order. */
export async function drift(paths: string[], local: Read, upstream: Read): Promise<string[]> {
  const differs = await Promise.all(paths.map(async (path) => {
    const [mine, theirs] = await Promise.all([local(path), upstream(path)]);
    return mine === null || theirs === null || mine !== theirs;
  }));
  return paths.filter((_, index) => differs[index]);
}

if (import.meta.main) {
  const list = Bun.file("packages/shared/files.txt");
  if (!(await list.exists())) {
    console.log("Nothing shared yet: packages/shared/files.txt does not exist.");
    process.exit(0);
  }
  // raw.githubusercontent.com caches for a few minutes, so a twin merged moments ago can still read as different.
  const ref = process.env.GDGOC_WEB_REF ?? "main";
  const base = `https://raw.githubusercontent.com/gdgoc-ipb-university/gdgoc-web/${ref}/`;
  const local: Read = async (path) => {
    const file = Bun.file(`packages/shared/${path}`);
    return (await file.exists()) ? file.text() : null;
  };
  const upstream: Read = async (path) => {
    const response = await fetch(base + path);
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`${path}: gdgoc-web answered ${response.status}`);
    return response.text();
  };
  const paths = listed(await list.text());
  const different = await drift(paths, local, upstream);
  if (different.length === 0) {
    console.log(`${paths.length} shared files match gdgoc-web's ${ref}.`);
  } else {
    console.error(`${different.length} of ${paths.length} shared files differ from gdgoc-web's ${ref}:`);
    for (const path of different) console.error(`  ${path}`);
    console.error("Copy the change to the other side (a twin pull request), then run this again.");
    process.exit(1);
  }
}
