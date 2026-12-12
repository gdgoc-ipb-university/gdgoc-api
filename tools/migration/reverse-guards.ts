import { isDeepStrictEqual } from "node:util";
import { countKeys } from "../../src/modules/members/counts";
import { component, type Document } from "./archive";

/** Row-wise reconciliation can still combine two valid snapshots into an unsafe auth database. */
export class Auth {
  private readonly users = new Set<string>();
  private readonly owners = new Set<string>();
  private readonly unique = new Set<string>();

  private claim(...key: unknown[]) {
    const encoded = JSON.stringify(key);
    if (this.unique.has(encoded)) throw new Error("Ambiguous Better Auth identity");
    this.unique.add(encoded);
  }

  retain(name: string, row: Document) {
    if (name === component + "user") {
      this.users.add(row._id);
      this.claim(name, row.email);
    }
    if (name === component + "session" || name === component + "account") {
      if (typeof row.userId !== "string") throw new Error("Invalid Better Auth owner");
      this.owners.add(row.userId);
      if (name === component + "session") this.claim(name, row.token);
      else {
        this.claim(name, row.providerId, row.accountId);
        if (row.providerId === "discord") this.claim("discord", row.userId);
      }
    }
    if (name === component + "rateLimit") this.claim(name, row.key);
  }

  verify() {
    for (const owner of this.owners) if (!this.users.has(owner)) throw new Error("Orphaned Better Auth identity");
  }
}

/** The overview is derived, not another independently editable row. Preserve its native identity. */
export class Counts {
  private readonly totals = new Map<string, number>();

  count(row: Document) {
    for (const key of countKeys(row as Parameters<typeof countKeys>[0])) {
      this.totals.set(key, (this.totals.get(key) ?? 0) + 1);
    }
  }

  rebuild(target: Map<string, Document>, initial: Document) {
    if (target.size > 1) throw new Error("Ambiguous member stats");
    const row = target.values().next().value ?? initial;
    const counts = [...this.totals].sort(([a], [b]) => a.localeCompare(b)).map(([key, count]) => ({ key, count }));
    return isDeepStrictEqual(row.counts, counts) ? row : { ...row, counts, rebuiltAt: Date.now() };
  }
}
