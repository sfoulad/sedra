// Bundles the test render entry (TSX) with esbuild (a wrangler dependency) and imports it. Test-only.
import { build } from "esbuild"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import fs from "node:fs"
import os from "node:os"

const here = path.dirname(fileURLToPath(import.meta.url))
export async function renderFixtures() {
  const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "sf-golden-")), "render.mjs")
  await build({ entryPoints: [path.join(here, "render-home.tsx")], bundle: true, format: "esm", platform: "neutral", external: ["node:*"], outfile: out, jsx: "automatic", jsxImportSource: "hono/jsx", logLevel: "error", mainFields: ["module", "main"] })
  return import(pathToFileURL(out).href)
}
