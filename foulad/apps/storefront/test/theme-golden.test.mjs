/**
 * Golden test: the seven legacy themes (retail, services, salon, boutique, cafe, noir, hybrid) render the home page
 * byte for byte as they did before the theme manifests and the site resolver existed. Offline (no server):
 *   node --test test/theme-golden.test.mjs
 * Regenerate only for an intended, reviewed change: UPDATE_GOLDEN=1 node --test test/theme-golden.test.mjs
 */
import test from "node:test"
import assert from "node:assert/strict"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { renderFixtures } from "./fixtures/bundle.mjs"

const here = path.dirname(fileURLToPath(import.meta.url))
const THEMES = JSON.parse(fs.readFileSync(path.join(here, "fixtures/legacy-themes.json"), "utf8"))
const r = await renderFixtures()
/** The footer shows the current year; everything else is fixed data. */
const norm = (html) => html.replace(/© \d{4}/, "© YEAR")

for (const theme of THEMES) {
  for (const locale of ["en", "ar"]) {
    test(`legacy theme ${theme.id} (${locale}) renders byte-identically`, () => {
      const file = path.join(here, "golden", `${theme.id}.${locale}.html`)
      const html = norm(r.renderHome(theme, locale))
      if (process.env.UPDATE_GOLDEN === "1") fs.writeFileSync(file, html)
      assert.equal(html, fs.readFileSync(file, "utf8"))
    })
  }
}
