import { t } from "elysia";

/**
 * An argument that must be one of `values`. A union built with `.map()` checks the same at run time but has the static
 * type `never`, which gdgoc-web would then see in the App type; this gives it the values' own type.
 */
export const literals = <Value extends string | number>(values: readonly Value[]) =>
  t.Unsafe<Value>(t.Union(values.map((value) => t.Literal(value))));
