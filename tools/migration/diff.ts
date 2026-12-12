/** JSON Pointer locations, without the compared values (which can be private). Array order matters. */
export type Difference = { pointer: string; kind: "missing on API" | "extra on API" | "type" | "value" };

function type(value: unknown) {
  return value === null ? "null" : Array.isArray(value) ? "array" : typeof value;
}

export function* differences(left: unknown, right: unknown, pointer = ""): Generator<Difference> {
  if (left === right) return;
  if (type(left) !== type(right)) {
    yield { pointer, kind: "type" };
    return;
  }
  if (!left || !right || typeof left !== "object" || typeof right !== "object") {
    yield { pointer, kind: "value" };
    return;
  }
  for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) {
    const path = pointer + "/" + key.replaceAll("~", "~0").replaceAll("/", "~1");
    if (!Object.hasOwn(left, key)) yield { pointer: path, kind: "extra on API" };
    else if (!Object.hasOwn(right, key)) yield { pointer: path, kind: "missing on API" };
    else yield* differences(Reflect.get(left, key), Reflect.get(right, key), path);
  }
}
