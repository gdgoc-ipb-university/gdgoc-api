// Rows converted from Convex keep their Convex `_id` (#16), so links, Discord custom ids, R2 keys and the bot's ids still
// work. New rows get a random id of the same shape: 32 lowercase base32 characters, 160 random bits.
const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";

export function newId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(20));
  let bits = 0;
  let value = 0;
  let id = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      id += ALPHABET[(value >> bits) & 31];
    }
  }
  return id;
}
