/** The synthetic QA finance fixture (fixtures/qa-fixture.json): exact decimal strings, BHD, no real business data. */
import fs from "node:fs"
import path from "node:path"
import { BENCH_DIR } from "./registry.mjs"
import { getPath } from "./matchers.mjs"

export const loadFixture = (file = path.join(BENCH_DIR, "fixtures/qa-fixture.json")) => JSON.parse(fs.readFileSync(file, "utf8"))

/** "$finance.sales.total" to the fixture value; a literal passes through. Throws on an unknown reference. */
export function resolveRef(fixture, ref) {
  if (typeof ref !== "string" || !ref.startsWith("$")) return ref
  const v = getPath(fixture, ref.slice(1))
  if (v === undefined) throw new Error(`fixture reference ${ref} does not exist`)
  return v
}
