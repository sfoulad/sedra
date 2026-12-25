#!/usr/bin/env node
/**
 * Builds the Website Studio preview widget from widgets/website-studio-preview/ (template.html, widget.css, widget.js)
 * into ONE self-contained HTML file and embeds it into src/widget-assets.ts. The meta CSP pins the inline script and
 * style by sha256 and allows exactly one frame origin (the Sedra preview origin). No dependency, no network.
 * Usage: node scripts/build-widget.mjs [--check]   (--check fails if the embedded bytes differ from the source)
 */
import { readFileSync } from "node:fs"
import { createHash } from "node:crypto"
import { externalRefs, readAssets, upsertAsset } from "./lib/assets.mjs"

export const WEBSITE_PREVIEW_URI = "ui://sedra/website-studio-preview-v1.html"
const dir = new URL("../widgets/website-studio-preview/", import.meta.url)
const read = (f) => readFileSync(new URL(f, dir), "utf8")

export function buildWebsitePreview() {
  const css = read("widget.css"), js = read("widget.js")
  const b64 = (s) => createHash("sha256").update(s).digest("base64")
  const csp = `default-src 'none'; script-src 'sha256-${b64(js)}'; style-src 'sha256-${b64(css)}'; frame-src https://sedra.one; base-uri 'none'; form-action 'none'`
  return read("template.html").replace("__CSP__", () => csp).replace("__CSS__", () => css).replace("__JS__", () => js)
}

if (process.argv[1] && new URL(import.meta.url).pathname === process.argv[1]) {
  const html = buildWebsitePreview()
  if (externalRefs(html)) { console.error("refused: the widget must not load external resources"); process.exit(1) }
  if (process.argv.includes("--check")) {
    const a = readAssets().find((x) => x.uri === WEBSITE_PREVIEW_URI)
    if (!a || a.html !== html) { console.error("widget-assets.ts is out of date: run node scripts/build-widget.mjs"); process.exit(1) }
    console.log("up to date")
  } else console.log(`embedded ${WEBSITE_PREVIEW_URI} (${html.length} bytes) sha256 ${upsertAsset({ uri: WEBSITE_PREVIEW_URI, name: "Website Studio preview", html })}`)
}
