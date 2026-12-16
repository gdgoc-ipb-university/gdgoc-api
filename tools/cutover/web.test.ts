import { afterEach, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = readFileSync(join(import.meta.dir, "web.sh"));
const revision = "a".repeat(40);
const old = `${revision}-convex`;
const pairNew = `${revision}-elysia`;
const later = "20261217T010203Z-bbbbbbbbbbbb";
const homes: string[] = [];
afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

// Production's web host after the switch: the cutover pair, a later frontend-only release, the timer off.
function host(live: string, laterBackend = "elysia") {
  const home = mkdtempSync(join(tmpdir(), "gdgoc-web-host-"));
  homes.push(home);
  const root = join(home, "gdgoc-web-prod");
  const bin = join(home, "bin");
  mkdirSync(bin);
  mkdirSync(join(home, ".local/state/gdgoc-web"), { recursive: true });
  writeFileSync(join(bin, "systemctl"), `#!/bin/bash
case "$*" in
  *ActiveState*) echo inactive ;;
  *UnitFileState*) echo disabled ;;
esac
`, { mode: 0o755 });
  writeFileSync(join(bin, "curl"), "#!/bin/bash\nprintf 200\n", { mode: 0o755 });
  for (const [name, backend, commit] of [[old, "convex", revision], [pairNew, "elysia", revision], [later, laterBackend, "b".repeat(40)]]) {
    mkdirSync(join(root, "builds", name, ".next"), { recursive: true });
    writeFileSync(join(root, "builds", name, ".next/BUILD_ID"), "built\n");
    writeFileSync(join(root, "builds", name, ".deploy-commit"), `${commit}\n`);
    writeFileSync(join(root, "builds", name, ".backend"), `${backend}\n`);
  }
  writeFileSync(join(root, "builds", old, ".deploy-ok"), "");
  symlinkSync(`builds/${live}`, join(root, "current"));
  const run = (action: string) => spawnSync("bash", ["-seu", "--", "production", action, revision, old, pairNew], {
    input: script, encoding: "utf8", env: { HOME: home, PATH: `${bin}:/usr/bin:/bin` },
  });
  return { run, current: () => readlinkSync(join(root, "current")), functions: () => readFileSync(join(home, ".local/state/gdgoc-web/functions"), "utf8") };
}

it("rolls back to Convex from a later Elysia release", () => {
  const web = host(later);
  expect(web.run("inspect").status).toBe(0);
  expect(web.run("convex").status).toBe(0);
  expect(web.current()).toBe(`builds/${old}`);
  expect(web.functions()).toBe(`${revision}\n`);
});

it("still rolls back from the pair's own Elysia build", () => {
  const web = host(pairNew);
  expect(web.run("convex").status).toBe(0);
  expect(web.current()).toBe(`builds/${old}`);
});

it("refuses a live build that is neither the pair nor for Elysia", () => {
  const web = host(later, "convex");
  expect(web.run("inspect").status).not.toBe(0);
  expect(web.run("convex").status).not.toBe(0);
  expect(web.current()).toBe(`builds/${later}`);
});

it("switches to Elysia only from the pair's Convex build", () => {
  const web = host(later);
  expect(web.run("check").status).not.toBe(0);
  expect(web.run("elysia").status).not.toBe(0);
  expect(web.current()).toBe(`builds/${later}`);
});
