import { expect, it } from "bun:test";
import { rowIds } from "./id";
import { nativeId, nativeTable } from "./native-id";

it("reads IDs issued by a disposable native backend, not just lookalike strings", () => {
  expect(nativeTable("r1726nea7h57tg6mqxjfmat1518kza40")).toBe(10048);
  expect(nativeTable("k1781yzgz9n3b637z4gtq54ke58kznj8")).toBe(10008);
  expect(nativeTable("kg2aadaf8mjznepddntnjxz5hh8kyswa")).toBe(540);
  expect(() => nativeTable("r1726nea7h57tg6mqxjfmat1518kza41")).toThrow();
  expect(() => nativeTable("1".repeat(32))).toThrow();
  for (const table of [1, 127, 128, 16383, 16384, 0xffffffff]) {
    expect(nativeTable(nativeId(table))).toBe(table);
  }
});

it("keeps component numbering separate and never falls back inside a configured migration", () => {
  const user = "_components/betterAuth/user";
  const encoded = Buffer.from(JSON.stringify([[user, 10008], ["roles", 10048]])).toString("base64url");
  const issue = rowIds(encoded);
  expect(nativeTable(issue(user))).toBe(10008);
  expect(nativeTable(issue("roles"))).toBe(10048);
  expect(issue(user)).not.toBe(issue(user));
  expect(() => issue("user")).toThrow();
  expect(() => rowIds("")).toThrow();
  expect(() => rowIds(encoded + "!")).toThrow();
});
