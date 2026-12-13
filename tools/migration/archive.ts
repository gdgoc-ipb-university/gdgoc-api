import { resolve } from "node:path";

// Convex's native export format. Keep component tables separate from app tables with the same name.
// Stream one table at a time through unzip. No archive path is written to the filesystem.
export type Document = { _id: string; _creationTime: number; [key: string]: unknown };
export const component = "_components/betterAuth/";
export const control = "cutoverControl";

// Convex owns this singleton. Never silently skip a different schema under the same name.
function checkControl(row: Document) {
  const { target, revision, cycle, heldAt, closedAt, evidence } = row;
  const fields = ["_id", "_creationTime", "target", "revision", "cycle", "heldAt", "closedAt", "evidence"];
  const digest = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
  if (Object.keys(row).some(key => !fields.includes(key)) || (target !== "staging" && target !== "production") ||
      typeof revision !== "string" || !/^[a-f0-9]{40}$/.test(revision) || !digest(cycle) ||
      typeof heldAt !== "number" || !Number.isSafeInteger(heldAt) || heldAt <= 0 ||
      (closedAt !== undefined && (typeof closedAt !== "number" || !Number.isSafeInteger(closedAt) || closedAt < heldAt + 65 * 60_000)) ||
      (evidence !== undefined && (closedAt === undefined || !digest(evidence)))) throw new Error("Invalid cutover control");
}
const suffix = "/documents.jsonl";
const tableName = /^(?:_components\/betterAuth\/)?[a-zA-Z_][a-zA-Z0-9_]*$/;

export class Snapshot {
  private constructor(private readonly file: string, readonly tables: string[], private readonly blobs: Map<string, string>) {}

  static async open(path: string) {
    const file = resolve(path);
    const process = Bun.spawn(["unzip", "-Z1", file], { stdout: "pipe", stderr: "ignore" });
    const names = (await new Response(process.stdout).text()).split(/\r?\n/).filter(Boolean);
    if (await process.exited || !names.length) throw new Error("Cannot list export ZIP");
    if (new Set(names).size !== names.length) throw new Error("Duplicate ZIP entry");
    const tables: string[] = [], blobs = new Map<string, string>();
    for (const name of names) {
      if (name.endsWith(suffix)) {
        const table = name.slice(0, -suffix.length);
        if (!tableName.test(table)) throw new Error("Unknown component or invalid table name");
        tables.push(table);
      } else if (name.startsWith("_storage/") && !name.endsWith("/")) {
        const match = /^_storage\/([a-zA-Z0-9_-]+)(?:\.[a-zA-Z0-9]+)?$/.exec(name);
        if (!match || blobs.has(match[1])) throw new Error("Invalid or duplicate storage file");
        blobs.set(match[1], name);
      } else if (name.endsWith(".jsonl") && !name.endsWith("/generated_schema.jsonl")) {
        throw new Error("Unexpected JSONL entry in export");
      }
    }
    const snapshot = new Snapshot(file, tables.sort(), blobs);
    for (const prefix of ["", component]) {
      const manifest = prefix + "_tables";
      if (!tables.includes(manifest)) throw new Error(`Missing ${manifest} manifest`);
      const declared = new Set<string>();
      for await (const row of snapshot.lines(manifest)) {
        if (typeof row.name !== "string" || declared.has(row.name)) throw new Error(`Invalid ${manifest} manifest`);
        declared.add(row.name);
        if (!tables.includes(prefix + row.name)) throw new Error(`Missing declared table in ${manifest}`);
      }
      for (const table of tables) {
        if (table.includes("/") !== Boolean(prefix) || table === manifest || table === prefix + "_storage") continue;
        if (!declared.has(table.slice(prefix.length))) throw new Error(`Undeclared table in ${manifest}`);
      }
    }
    if (tables.includes(control)) {
      let found = false;
      for await (const row of snapshot.documents(control)) {
        if (found) throw new Error("Multiple cutover controls");
        checkControl(row);
        found = true;
      }
    }
    return snapshot;
  }

  private async *lines(table: string) {
    const process = Bun.spawn(["unzip", "-p", this.file, table + suffix], { stdout: "pipe", stderr: "ignore" });
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let pending = "", line = 0;
    function parse(raw: string) {
      line++;
      let row: unknown;
      try { row = JSON.parse(raw); } catch { throw new Error(`Invalid JSON in ${table} row ${line}`); }
      if (!row || typeof row !== "object" || Array.isArray(row)) throw new Error(`Invalid ${table} row ${line}`);
      return row as Record<string, unknown>;
    }
    try {
      const reader = process.stdout.getReader();
      for (;;) {
        const { done, value: chunk } = await reader.read();
        if (done) break;
        const parts = (pending + decoder.decode(chunk, { stream: true })).split("\n");
        pending = parts.pop()!;
        for (const raw of parts) yield parse(raw);
      }
      pending += decoder.decode();
      if (pending) yield parse(pending);
      if (await process.exited) throw new Error(`Cannot read ${table}`);
    } finally {
      if (process.exitCode === null) process.kill();
      await process.exited;
    }
  }

  async *documents(table: string) {
    if (!this.tables.includes(table) || table === "_tables" || table === component + "_tables") throw new Error("Unknown document table");
    for await (const row of this.lines(table)) {
      if (typeof row._id !== "string" || !/^[a-zA-Z0-9_-]+$/.test(row._id) || !Number.isFinite(row._creationTime)) {
        throw new Error(`Invalid system fields in ${table}`);
      }
      yield row as Document;
    }
  }

  async rows(table: string) {
    const rows = new Map<string, Document>();
    for await (const row of this.documents(table)) {
      if (rows.has(row._id)) throw new Error(`Duplicate ID in ${table}`);
      rows.set(row._id, row);
    }
    return rows;
  }

  async blob(row: Document) {
    const entry = this.blobs.get(row._id);
    if (!entry) throw new Error("Storage file missing from export");
    const process = Bun.spawn(["unzip", "-p", this.file, entry], { stdout: "pipe", stderr: "ignore" });
    const bytes = await new Response(process.stdout).arrayBuffer();
    const hash = new Bun.CryptoHasher("sha256").update(bytes).digest("base64");
    if (await process.exited || row.size !== bytes.byteLength || row.sha256 !== hash) throw new Error("Storage file failed verification");
    return bytes;
  }
}
