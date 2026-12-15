import { base32, nativeId } from "./native-id";

// Standalone databases have no corresponding Convex deployment.
export function newId(): string {
  return base32(crypto.getRandomValues(new Uint8Array(20)));
}

export function rowIds(encoded: string | undefined) {
  if (encoded === undefined) return newId;
  let numbers: Map<string, number>;
  try {
    const json = Buffer.from(encoded, "base64url");
    if (json.toString("base64url") !== encoded) throw new Error();
    numbers = new Map(JSON.parse(json.toString()));
    if (!numbers.size) throw new Error();
    for (const [name, number] of numbers) {
      if (typeof name !== "string" || !Number.isInteger(number) || number < 1 || number > 0xffffffff) throw new Error();
    }
  } catch {
    throw new Error("Invalid CONVEX_TABLE_NUMBERS");
  }
  return (name: string) => {
    const number = numbers.get(name);
    if (!number) throw new Error("Table missing from CONVEX_TABLE_NUMBERS");
    return nativeId(number);
  };
}

// The API, worker and migration processes must use the same deployment's numbers throughout the rollback window.
export const rowId = rowIds(process.env.CONVEX_TABLE_NUMBERS);
