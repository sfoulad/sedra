#!/usr/bin/env node
/**
 * Uploads the Sedra theme's default photographs (apps/media/platform/sedra-theme/*.webp) to the media Worker under the
 * platform-owned prefix media/platform/sedra-theme/. Operator script: needs the media Worker deployed with the
 * PLATFORM_THEME ingest rule and the ingest token. Idempotent (PUT of the same bytes). Never run from CI.
 *
 *   MEDIA_URL=https://media.sedra.one UPLOAD_TOKEN=... node tools/media/upload-sedra-theme-photos.mjs [--dry-run]
 */
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../apps/media/platform/sedra-theme")
const base = process.env.MEDIA_URL ?? "https://media.sedra.one"
const token = process.env.UPLOAD_TOKEN
const dry = process.argv.includes("--dry-run")
const files = fs.readdirSync(dir).filter((f) => f.endsWith(".webp")).sort()
if (!files.length) { console.error("no files in", dir); process.exit(1) }
if (!dry && !token) { console.error("UPLOAD_TOKEN is required"); process.exit(2) }
let bytes = 0
for (const f of files) {
  const body = fs.readFileSync(dir + "/" + f)
  bytes += body.length
  if (dry) { console.log("would upload", f, body.length); continue }
  const r = await fetch(`${base}/_ingest/media/platform/sedra-theme/${f}`, { method: "PUT", headers: { authorization: `Bearer ${token}` }, body })
  if (!r.ok) { console.error("FAILED", f, r.status, await r.text()); process.exit(1) }
  console.log("uploaded", f, body.length)
}
console.log(`${files.length} files, ${(bytes / 1024 / 1024).toFixed(2)} MB`)
