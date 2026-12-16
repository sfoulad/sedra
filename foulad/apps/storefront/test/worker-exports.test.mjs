// The Worker's entry module may export only its default handler (and Durable Object or entrypoint classes if ever added).
// A plain value export (it was `export const RELATED_LIMIT = 4`) makes `wrangler dev --local` fail with workerd's
// "Incorrect type for map entry ... not of type 'function or ExportedHandler'", so nothing could be rendered locally.
import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"

test("src/index.tsx exports only the default handler", () => {
  const src = readFileSync(new URL("../src/index.tsx", import.meta.url), "utf8")
  const named = [...src.matchAll(/^export\s+(?!default\b)(?:async\s+)?(?:const|let|var|function|class)\s+(\w+)/gm)].map((m) => m[1])
  const reexports = [...src.matchAll(/^export\s*\{[^}]*\}|^export\s*\*/gm)].map((m) => m[0])
  assert.deepEqual([...named, ...reexports], [])
})
