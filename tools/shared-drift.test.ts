import { describe, expect, it } from "bun:test";
import { drift, listed, type Read } from "./shared-drift";

const reader = (files: Record<string, string>): Read => async (path) => files[path] ?? null;

describe("listed", () => {
  it("skips blank lines and comments, and trims", () => {
    expect(listed("# league\nsrc/lib/league-fees.ts\n\n  src/lib/permissions.ts  \n# end\n")).toEqual([
      "src/lib/league-fees.ts",
      "src/lib/permissions.ts",
    ]);
  });
});

describe("drift", () => {
  const paths = ["src/lib/a.ts", "src/lib/b.ts"];

  it("finds nothing when every copy matches", async () => {
    const files = { "src/lib/a.ts": "export const a = 1;\n", "src/lib/b.ts": "export const b = 2;\n" };
    expect(await drift(paths, reader(files), reader(files))).toEqual([]);
  });

  it("names a copy whose text differs, even by a trailing newline", async () => {
    const mine = { "src/lib/a.ts": "export const a = 1;\n", "src/lib/b.ts": "export const b = 2;" };
    const theirs = { "src/lib/a.ts": "export const a = 1;\n", "src/lib/b.ts": "export const b = 2;\n" };
    expect(await drift(paths, reader(mine), reader(theirs))).toEqual(["src/lib/b.ts"]);
  });

  it("names a listed file missing here or deleted in gdgoc-web", async () => {
    const mine = { "src/lib/a.ts": "a" };
    const theirs = { "src/lib/b.ts": "b" };
    expect(await drift(paths, reader(mine), reader(theirs))).toEqual(["src/lib/a.ts", "src/lib/b.ts"]);
  });
});
