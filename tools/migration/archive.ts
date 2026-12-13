import { resolve } from "node:path";

// Convex's native export format. Keep component tables separate from app tables with the same name.
// Stream one table at a time through unzip. No archive path is written to the filesystem.
export type Document = { _id: string; _creationTime: number; [key: string]: unknown };
export const component = "_components/betterAuth/";
const control = "cutoverControl", work = "cutoverWork";

export function isCutover(table: string) {
  return table === control || table === work;
}

function digest(value: unknown) {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

function binding(target: unknown, revision: unknown, cycle: unknown) {
  return (target === "staging" || target === "production") && typeof revision === "string" &&
    /^[a-f0-9]{40}$/.test(revision) && digest(cycle);
}

function stamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

// An aborted cycle can leave any valid prefix of the receipt. Grants stop growing at hold.
function checkControl(row: Document) {
  const { protocol, target, revision, cycle, armedAt, heldAt, storageUntil, closedAt, evidence } = row;
  const fields = ["_id", "_creationTime", "protocol", "target", "revision", "cycle", "armedAt", "heldAt", "storageUntil", "closedAt", "evidence"];
  const latest = Math.floor(Date.now() / 1000) * 1000 + 999;
  if (Object.keys(row).some(key => !fields.includes(key)) || protocol !== 2 || !binding(target, revision, cycle) ||
      !stamp(armedAt) || armedAt > latest ||
      (heldAt !== undefined && (!stamp(heldAt) || heldAt < armedAt + 105 * 60_000 || heldAt > latest)) ||
      !stamp(storageUntil) || storageUntil < armedAt || storageUntil > (heldAt ?? latest) + 65 * 60_000 ||
      (closedAt !== undefined && (heldAt === undefined || !stamp(closedAt) || closedAt < heldAt ||
        closedAt < storageUntil || closedAt > latest)) ||
      (evidence !== undefined && (closedAt === undefined || !digest(evidence)))) throw new Error("Invalid cutover control");
}
const suffix = "/documents.jsonl";
const tableName = /^(?:_components\/betterAuth\/)?[a-zA-Z_][a-zA-Z0-9_]*$/;

export class Snapshot {
  private marker?: Document;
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
    if (tables.includes(control) !== tables.includes(work)) throw new Error("Incomplete cutover tables");
    if (tables.includes(control)) {
      for (const table of [control, work]) {
        for await (const row of snapshot.documents(table)) {
          if (table === work) throw new Error("Outstanding cutover work");
          if (snapshot.marker) throw new Error("Multiple cutover controls");
          checkControl(row);
          snapshot.marker = row;
        }
      }
    }
    return snapshot;
  }

  /** T0 may retain an earlier cycle. Frozen exports must match the complete journal, byte for byte in decimal. */
  requireCutover(target: string, revision: string, cycle: string, receipt: string[]) {
    if (!this.tables.includes(control) || !binding(target, revision, cycle)) throw new Error("Invalid cutover binding");
    const row = this.marker;
    if (!receipt.length) {
      if (row && (row.target !== target || row.cycle === cycle)) throw new Error("Invalid cutover baseline");
      return;
    }
    const [armed, held, storage, closed, proof] = receipt;
    if (receipt.length !== 5 || !row || row.target !== target || row.revision !== revision || row.cycle !== cycle ||
        String(row.armedAt) !== armed || String(row.heldAt) !== held || String(row.storageUntil) !== storage ||
        String(row.closedAt) !== closed || row.evidence !== proof) throw new Error("Cutover receipt mismatch");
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
