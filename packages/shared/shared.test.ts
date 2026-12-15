import { describe, expect, it } from "bun:test";
import { listed } from "../../tools/shared-drift";

// The copies ran under Next.js and Convex until now; the API runs them under Bun. A file that reads a browser global or
// a Next.js-only module at load time would only fail when a route first imports it, so every one is loaded here. The
// paths come from files.txt at run time, which is why this imports dynamically.
const paths = listed(await Bun.file(`${import.meta.dir}/files.txt`).text());

describe("packages/shared", () => {
  it("lists the files it holds", () => {
    expect(paths.length).toBeGreaterThan(0);
  });

  it.each(paths)("loads %s under Bun", async (path) => {
    expect(await import(`./${path}`)).toBeDefined();
  });
});
