import { afterEach, beforeEach, expect, it } from "bun:test";
import { stat } from "node:fs/promises";
import { component } from "./migration/archive";
import { changes } from "./migration/changes";
import { doc, file, fixtures } from "./migration/fixture";
import { plan } from "./delta";

let fixture: Awaited<ReturnType<typeof fixtures>>;
beforeEach(async () => { fixture = await fixtures(); });
afterEach(async () => { await fixture.drop(); });

it("plans inserts, updates, deletes, component data and verified storage both ways", async () => {
  const base = await fixture.archive({
    profiles: [doc("edit", { x: "old" }), doc("gone")], [component + "user"]: [], _storage: [],
  });
  const next = await fixture.archive({
    profiles: [doc("edit", { x: "private" }), doc("new")],
    [component + "user"]: [doc("member", { email: "private" })], _storage: [file("blob", "private")],
  }, { "_storage/blob.png": "private" });
  const lines: string[] = [];
  const forward = fixture.root + "/forward.jsonl", reverse = fixture.root + "/reverse.jsonl";
  expect(await plan(base, next, base, forward, (line) => lines.push(line))).toBe(0);
  expect(await plan(next, base, next, reverse, (line) => lines.push(line))).toBe(0);
  expect((await stat(forward)).mode & 0o777).toBe(0o600);
  const read = async (path: string) => {
    const text = await Bun.file(path).text();
    expect(text).not.toContain("private");
    return text.trim().split("\n").map((line) => JSON.parse(line));
  };
  const rows = await read(forward);
  expect(rows.map(({ id, operation }) => [id, operation]).slice(0, -1)).toEqual([
    ["member", "insert"], ["blob", "insert"], ["edit", "update"], ["gone", "delete"], ["new", "insert"],
  ]);
  expect(rows.at(-1)).toEqual({ complete: true, conflicts: 0 });
  expect((await read(reverse)).map(({ operation }) => operation).slice(0, -1)).toEqual(["delete", "delete", "update", "delete", "insert"]);
  expect(lines.join(" ")).not.toContain("private");
  await expect(plan(base, next, base, forward)).rejects.toThrow();
  expect(await read(forward)).toEqual(rows);
});

it("keeps target-only changes, recognizes convergence and reports simultaneous edits and deletions", async () => {
  const original = [doc("keep"), doc("deleted"), doc("conflict"), doc("same")];
  const snapshot = (items: object[]) => fixture.archive({ [component + "user"]: [], items });
  const base = await snapshot(original);
  const incoming = await snapshot([doc("keep"), doc("conflict", { x: 2 }), doc("same", { x: 1 })]);
  const current = await snapshot([doc("keep", { x: 1 }), doc("deleted", { x: 2 }), doc("conflict", { y: 1 }), doc("same", { x: 1 })]);
  const output = fixture.root + "/plan";
  expect(await plan(base, incoming, current, output, () => {})).toBe(2);
  const rows = (await Bun.file(output).text()).trim().split("\n").map((line) => JSON.parse(line));
  expect(rows.map(({ operation }) => operation).slice(0, -1)).toEqual(["keep", "conflict", "conflict", "converged"]);
  expect(rows[2]).toMatchObject({ sourceFields: ["x"], targetFields: ["y"] });
  expect(rows.at(-1)).toEqual({ complete: true, conflicts: 2 });
  const map = await base.rows("items");
  expect([...changes(map, map, map)]).toEqual([]);
});

it("keeps control local and rejects duplicate or malformed proof even when there are no app edits", async () => {
  const armedAt = 1000, heldAt = armedAt + 6_300_000, storageUntil = heldAt + 3_900_000;
  const binding = { target: "staging", revision: "a".repeat(40), cycle: "b".repeat(64) };
  const armed = doc("marker", { ...binding, protocol: 2, armedAt, storageUntil: armedAt });
  const held = { ...armed, heldAt, storageUntil };
  const snapshot = (cutoverControl: object[]) => fixture.archive({ [component + "user"]: [], cutoverControl, cutoverWork: [] });
  const base = await snapshot([armed]);
  const output = fixture.root + "/plan";
  await plan(base, await snapshot([{ ...held, closedAt: storageUntil }]), base, output, () => {});
  expect(JSON.parse(await Bun.file(output).text())).toEqual({ complete: true, conflicts: 0 });
  await expect(snapshot([held, { ...held, _id: "other" }])).rejects.toThrow("Multiple cutover");
  await expect(snapshot([doc("v1", { ...binding, heldAt })])).rejects.toThrow();
  for (const patch of [{ extra: true }, { protocol: 1 }, { cycle: "wrong" }, { evidence: "a".repeat(64) },
    { armedAt: 1.5 }, { heldAt: null }, { heldAt: undefined, closedAt: storageUntil }, { storageUntil: undefined },
    { heldAt: heldAt - 1, storageUntil: armedAt }, { storageUntil: armedAt - 1 }, { storageUntil: storageUntil + 1 },
    { storageUntil: armedAt, closedAt: heldAt - 1 }, { closedAt: storageUntil - 1 }, { closedAt: storageUntil, evidence: "wrong" }]) {
    await expect(snapshot([{ ...held, ...patch }])).rejects.toThrow();
  }
});

it("rejects unpaired cutover streams and outstanding work", async () => {
  const invalid: Record<string, object[]>[] = [
    { cutoverControl: [] }, { cutoverWork: [] }, { cutoverControl: [], cutoverWork: [doc("lease")] },
  ];
  for (const tables of invalid) {
    await expect(fixture.archive({ [component + "user"]: [], ...tables })).rejects.toThrow();
  }
});

it("includes ordinary tables whose names end like the system manifest", async () => {
  const base = await fixture.archive({ [component + "user"]: [], audit_tables: [] });
  const source = await fixture.archive({ [component + "user"]: [], audit_tables: [doc("added")] });
  const output = fixture.root + "/audit";
  await plan(base, source, base, output, () => {});
  expect(JSON.parse((await Bun.file(output).text()).split("\n")[0]!)).toMatchObject({
    table: "audit_tables", id: "added", operation: "insert",
  });
});

it("rejects partial, ambiguous or damaged inputs without writing a completed plan", async () => {
  const tables = { [component + "user"]: [], items: [] };
  const base = await fixture.archive(tables);
  const missing = await fixture.archive({});
  await expect(plan(base, missing, base, fixture.root + "/missing")).rejects.toThrow("inventories");
  await expect(plan(missing, missing, missing, fixture.root + "/no-auth")).rejects.toThrow("Better Auth");
  expect(await Bun.file(fixture.root + "/no-auth").exists()).toBe(false);
  const corrupt = await fixture.archive({ ...tables, _storage: [file("blob", "expected")] }, { "_storage/blob": "altered" });
  const bad = fixture.root + "/corrupt";
  await expect(plan(base, corrupt, base, bad, () => {})).rejects.toThrow("verification");
  expect(await Bun.file(bad).text()).not.toContain("complete");
  const duplicates = await fixture.archive({ items: [doc("same"), doc("same")] });
  await expect(duplicates.rows("items")).rejects.toThrow("Duplicate ID");
  await expect(fixture.archive({ "items": [] }, { "_tables/documents.jsonl": "{" })).rejects.toThrow("Invalid JSON");
});

it("decodes a record spanning multiple chunks, preserving fractional creation times", async () => {
  const record = doc("multibyte", { name: "é東".repeat(50000) });
  const snapshot = await fixture.archive({ profiles: [record, doc("second")] });
  expect((await snapshot.rows("profiles")).get("multibyte")).toEqual(record);
});
