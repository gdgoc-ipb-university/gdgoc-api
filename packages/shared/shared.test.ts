import { describe, expect, it } from "bun:test";
import { accessChanges } from "../../src/db/schema/members";
import { accessAreaChanges } from "./src/lib/access-log";

// gdgoc-web runs these files under Next.js and the API under Bun. A file that reads a browser global or a Next.js-only
// module at load time would only fail when a route first imports it, so every one is loaded here.
const paths = [...new Bun.Glob("src/lib/**/*.ts").scanSync(import.meta.dir)];

describe("packages/shared", () => {
  it("finds the files it holds", () => {
    expect(paths.length).toBeGreaterThan(0);
  });

  it.each(paths)("loads %s under Bun", async (path) => {
    expect(await import(`./${path}`)).toBeDefined();
  });
});

describe("Riwayat akses areas (gdgoc-web#685)", () => {
  it("puts every change the log can hold in exactly one area", () => {
    const inAreas = Object.values(accessAreaChanges).flat();
    expect(new Set(inAreas).size).toBe(inAreas.length);
    expect([...inAreas].sort()).toEqual([...accessChanges].sort());
  });
});
