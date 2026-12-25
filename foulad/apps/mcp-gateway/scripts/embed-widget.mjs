#!/usr/bin/env node
/**
 * Embeds the plugin repository's built widget into src/widget-assets.ts (string constant plus sha256).
 * Usage: node scripts/embed-widget.mjs <path/to/sedra-card.html> [ui://sedra/card-v1.html]
 * The HTML is built and reviewed in the plugin repository; this script only copies the bytes and records their hash.
 * Other assets already in the file (for example the in-repo Website Studio preview widget) are kept as they are.
 */
import { readFileSync } from "node:fs"
import { externalRefs, upsertAsset } from "./lib/assets.mjs"

const [file, uri = "ui://sedra/card-v1.html"] = process.argv.slice(2)
if (!file) { console.error("usage: embed-widget.mjs <html> [uri]"); process.exit(2) }
const html = readFileSync(file, "utf8")
if (externalRefs(html)) { console.error("refused: the widget must not load external scripts or styles"); process.exit(1) }
const sha256 = upsertAsset({ uri, name: "Sedra card", html })
console.log(`embedded ${file} (${html.length} bytes) sha256 ${sha256}`)
