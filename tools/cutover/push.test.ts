import { expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";

it("pushes the approved complete bundle only after schema success and hides response contents", () => {
  const dir = mkdtempSync(join(tmpdir(), "cutover-push-"));
  try {
    const path = join(dir, "request.json"), preload = join(dir, "boundary.ts");
    const body = JSON.stringify({ appDefinition: { udfServerVersion: "1.46.0", changedModules: [{}], unchangedModuleHashes: [] },
      componentDefinitions: [{}] });
    const digest = createHash("sha256").update(body).digest("hex");
    writeFileSync(path, body);
    writeFileSync(preload, `
      import { brotliDecompressSync } from 'node:zlib';
      globalThis.fetch = async (url, init) => {
        const op = url.split('/').pop();
        console.log(op);
        const body = JSON.parse(brotliDecompressSync(init.body));
        if (init.redirect !== 'error' || body.adminKey !== 'synthetic' || body.dryRun !== false) throw Error();
        if (op === 'start_push' && body.appDefinition) return Response.json({ schemaChange: { version: 1 } });
        if (op === 'wait_for_schema' && body.schemaChange.version === 1) return Response.json({ type: process.env.STATUS });
        if (op === 'finish_push' && body.startPush.schemaChange.version === 1) return Response.json({ componentDiffs: {}, authDiff: {} });
        throw Error('private');
      };
    `);
    function run(status: string) {
      const result = Bun.spawnSync([process.execPath, "--preload", preload, join(import.meta.dir, "push.ts"), "push", path, digest], {
        env: { STATUS: status, CONVEX_DEPLOY_KEY: "synthetic", CUTOVER_CONVEX: "https://invalid.example" },
      });
      expect(result.stderr.toString()).toBe("");
      return [result.exitCode, result.stdout.toString().trim()];
    }
    expect(run("failed")).toEqual([1, "start_push\nwait_for_schema"]);
    expect(run("raceDetected")).toEqual([1, "start_push\nwait_for_schema"]);
    expect(run("complete")).toEqual([0, "start_push\nwait_for_schema\nfinish_push"]);
    writeFileSync(path, body + " ");
    expect(run("complete")).toEqual([1, ""]);
  } finally { rmSync(dir, { recursive: true }); }
});
