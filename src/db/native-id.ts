// Convex developer document IDs: unsigned LEB128 table number, 16 internal bytes,
// then a little-endian wrapping Fletcher checksum. The alphabet excludes i, l, o and u.
const alphabet = "0123456789abcdefghjkmnpqrstvwxyz";

export function nativeId(table: number, internal = crypto.getRandomValues(new Uint8Array(16))) {
  if (!Number.isInteger(table) || table < 1 || table > 0xffffffff || internal.length !== 16) {
    throw new Error("Invalid native ID input");
  }
  const bytes = new Uint8Array(23);
  let length = 0;
  do {
    bytes[length++] = (table & 127) | (table > 127 ? 128 : 0);
    table >>>= 7;
  } while (table);
  bytes.set(internal, length);
  length += 16;
  let a = 0, b = 0;
  for (let i = 0; i < length; i++) {
    a += bytes[i];
    b += a;
  }
  bytes[length++] = a;
  bytes[length++] = b;
  return base32(bytes, length);
}

export function base32(bytes: Uint8Array, length = bytes.length) {
  let bits = 0, value = 0, id = "";
  for (let i = 0; i < length; i++) {
    value = (value << 8) | bytes[i];
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      id += alphabet[(value >> bits) & 31];
    }
  }
  if (bits) id += alphabet[(value << (5 - bits)) & 31];
  return id;
}

/** Re-encode to reject non-canonical padding, overlong varints and checksum errors. */
export function nativeTable(id: unknown) {
  if (typeof id !== "string" || id.length < 31 || id.length > 37) throw new Error("Invalid native ID");
  const bytes = new Uint8Array(23);
  let bits = 0, value = 0, length = 0;
  for (const char of id) {
    const digit = alphabet.indexOf(char);
    if (digit < 0) throw new Error("Invalid native ID alphabet");
    value = (value << 5) | digit;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes[length++] = value >> bits;
    }
  }
  const prefix = length - 18;
  let table = 0;
  for (let i = 0; i < prefix; i++) table += (bytes[i] & 127) * 128 ** i;
  if (nativeId(table, bytes.subarray(prefix, prefix + 16)) !== id) throw new Error("Invalid native ID checksum");
  return table;
}
