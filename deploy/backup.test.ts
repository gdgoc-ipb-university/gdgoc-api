import { expect, it } from "bun:test";
import { backup, requireHeartbeat, waitForPostgres } from "./backup";

// Synthetic sources and in-memory stand-ins for R2 and Kuma. Nothing calls a host service.
const destination = "fixture:backup-bucket/test-cluster";
const wal = "0000000100000000000000AF";
function fake(failAt = "") {
  const commands: string[][] = [];
  const completed: string[] = [];
  return {
    destination, commands, completed,
    async run(command: string[]) {
      commands.push(command);
      if (failAt && command.join(" ").includes(failAt)) throw new Error("command failed");
      if (command[0] === "pg_dump") await Bun.write(command.at(-1)!, "fixture");
      if (command.at(-1)?.endsWith("/complete")) {
        const key = await Bun.file(command.at(-2)!).text();
        expect(command.at(-1)).toBe(`${destination}/${key.trim()}/complete`);
      }
    },
    async success(kind: string) { completed.push(kind); },
  };
}

it("requires a positive Kuma acknowledgement, not just HTTP success", async () => {
  await expect(requireHeartbeat(Response.json({ ok: true }))).resolves.toBeUndefined();
  for (const response of [
    null, new Response("not JSON"), Response.json({}), Response.json({ ok: false }),
    Response.json({ ok: "true" }), Response.json({ ok: true }, { status: 503 }),
  ]) {
    await expect(requireHeartbeat(response)).rejects.toThrow("Backup completed but monitor push failed");
  }
});

it("waits through startup and recovery but stops on invalid configuration or prolonged downtime", async () => {
  let waits = 0;
  const pause = async () => { waits++; };
  const startup = [2, 1, 0];
  await waitForPostgres(async () => startup.shift()!, pause);
  expect(waits).toBe(2);
  await expect(waitForPostgres(async () => 3, pause)).rejects.toThrow("not ready");
  expect(waits).toBe(2);
  waits = 0;
  await expect(waitForPostgres(async () => 2, pause)).rejects.toThrow("not ready");
  expect(waits).toBe(59);
});

it("checks a custom dump before upload, marks the backup last and removes the temporary output", async () => {
  const host = fake();
  await backup("dump", host);
  expect(host.commands.map(([name]) => name)).toEqual(["pg_dump", "pg_restore", "rclone", "rclone"]);
  const dump = host.commands[0]!.at(-1)!;
  expect(host.commands[1]).toEqual(["pg_restore", "--list", dump]);
  expect(host.commands[2]!.at(-1)).toEndWith("/database.dump");
  expect(host.commands[3]!.at(-1)).toEndWith("/complete");
  expect(host.completed).toEqual(["dump"]);
  expect(await Bun.file(dump).exists()).toBe(false);
});

it("puts a physical backup with streamed WAL in its own prefix", async () => {
  const host = fake();
  await backup("base", host);
  expect(host.commands[0]).toContain("--wal-method=stream");
  expect(host.commands[1]![1]).toBe("copy");
  expect(host.commands[1]!.at(-1)).toStartWith(destination + "/base/");
  expect(host.completed).toEqual(["base"]);
});

it("leaves the monitor silent on archive, validation, data and completion failures", async () => {
  for (const failAt of ["pg_restore", "database.dump", "/complete"]) {
    const host = fake(failAt);
    await expect(backup("dump", host)).rejects.toThrow();
    expect(host.completed).toEqual([]);
    expect(await Bun.file(host.commands[0]!.at(-1)!).exists()).toBe(false);
  }
  const failure = fake("copyto");
  await expect(backup("archive", failure, "pg_wal/" + wal, wal)).rejects.toThrow();
  expect(failure.completed).toEqual([]);
});

it("archives WAL and history files immutably without accepting another filename or an unscoped remote", async () => {
  const host = fake();
  for (const file of [wal, wal + ".00000028.backup", "00000002.history"]) {
    const path = "pg_wal/" + file;
    await backup("archive", host, path, file);
    expect(host.commands.at(-1)).toEqual(["rclone", "copyto", "--immutable", "--checksum", path, destination + "/wal/" + file]);
  }
  await expect(backup("archive", host, "pg_wal/other", wal)).rejects.toThrow();
  await expect(backup("archive", host, "../" + wal, wal)).rejects.toThrow();
  await expect(backup("archive", host, "pg_wal/bad.file", "bad.file")).rejects.toThrow();
  await expect(backup("dump", { ...host, destination: "fixture:backup-bucket" })).rejects.toThrow();
  expect(host.commands).toHaveLength(3);
});
