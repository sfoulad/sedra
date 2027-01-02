#!/usr/bin/env node
// Restores media files from the encrypted file backup (apps/backend/src/lib/foulad/file-backup.ts). Every file is
// authenticated (GCM) and compared with the sha256 in the manifest before it is written.
//   BACKUP_ENCRYPTION_KEY=<base64> node restore-files.mjs --manifest <file> --out <dir>
//       [--business <handle>]...  only media/<handle>/ (may be repeated); default: every file
//       [--objects <dir>]         where downloaded encrypted objects are kept (default <out>.objects)
//       [--apply]                 afterwards also upload the restored files to the media bucket (never implicit)
// The manifest is fetched first, once:
//   npx wrangler r2 object get foulad-os-backups/files/<epoch>/manifests/<stamp> --file <file> --remote
// WRANGLER overrides the wrangler command (default "npx wrangler").
import crypto from "node:crypto"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"

const BACKUP_BUCKET = "foulad-os-backups"
const MEDIA_BUCKET = "foulad-os-media"

function fail(message) {
  console.error(message)
  process.exit(2)
}

const args = { business: [] }
const argv = process.argv.slice(2)
while (argv.length) {
  const a = argv.shift()
  if (a === "--apply") args.apply = true
  else if (a === "--business") args.business.push(argv.shift() ?? fail("--business needs a handle"))
  else if (["--manifest", "--out", "--objects"].includes(a)) args[a.slice(2)] = argv.shift()
  else fail(`unknown argument ${a}`)
}
if (!args.manifest || !args.out || !process.env.BACKUP_ENCRYPTION_KEY) fail("usage: BACKUP_ENCRYPTION_KEY=... node restore-files.mjs --manifest <file> --out <dir> [--business <handle>]... [--objects <dir>] [--apply]")
if (args.business.some((h) => !/^[a-z0-9][a-z0-9-]{1,62}$/.test(h))) fail("a business handle is lower-case letters, digits and hyphens")

function open(file) {
  if (file.subarray(0, 5).toString() !== "FOSB1") throw new Error("not a Sedra backup")
  const d = crypto.createDecipheriv("aes-256-gcm", Buffer.from(process.env.BACKUP_ENCRYPTION_KEY, "base64"), file.subarray(5, 17))
  d.setAuthTag(file.subarray(file.length - 16))
  return Buffer.concat([d.update(file.subarray(17, file.length - 16)), d.final()])
}

function wrangler(rest) {
  const [cmd, ...pre] = (process.env.WRANGLER || "npx wrangler").split(" ")
  return spawnSync(cmd, [...pre, "r2", "object", ...rest, "--remote"], { stdio: ["ignore", "ignore", "inherit"] }).status === 0
}

const manifest = JSON.parse(open(fs.readFileSync(args.manifest)).toString("utf8"))
if (manifest.version !== 1 || !Array.isArray(manifest.files)) fail("unsupported manifest")
const wanted = manifest.files.filter((f) => !args.business.length || args.business.some((h) => f.key.startsWith(`media/${h}/`)))
if (!wanted.length) fail("the manifest holds no file for this selection")

const out = path.resolve(args.out)
const objects = path.resolve(args.objects ?? `${out}.objects`)
fs.mkdirSync(out, { recursive: true, mode: 0o700 })
fs.mkdirSync(objects, { recursive: true, mode: 0o700 })
const failed = []
const restored = []
for (const f of wanted) {
  try {
    if (!/^\d{8}\/objects\/[a-f0-9]{64}$/.test(f.object)) throw new Error("bad object name")
    const target = path.resolve(out, f.key)
    if (!target.startsWith(out + path.sep) || f.key.split("/").includes("..")) throw new Error("unsafe key")
    const local = path.join(objects, f.object.replace(/\//g, "_"))
    if (!fs.existsSync(local) && !wrangler(["get", `${BACKUP_BUCKET}/files/${f.object}`, "--file", local])) throw new Error("download failed")
    const plain = open(fs.readFileSync(local))
    if (crypto.createHash("sha256").update(plain).digest("hex") !== f.sha256) throw new Error("checksum differs from the manifest")
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 })
    fs.writeFileSync(target, plain, { mode: 0o600 })
    restored.push({ ...f, target })
  } catch (e) {
    failed.push(`${f.key}: ${e.message}`)
  }
}
let applied = 0
if (args.apply && !failed.length) {
  for (const f of restored) {
    const type = f.content_type ? ["--content-type", f.content_type] : []
    if (wrangler(["put", `${MEDIA_BUCKET}/${f.key}`, "--file", f.target, ...type, "--cache-control", "public, max-age=31536000, immutable"])) applied++
    else failed.push(`${f.key}: upload failed`)
  }
}
for (const line of failed) console.error(`FAILED ${line}`)
console.log(JSON.stringify({ manifest_created_at: manifest.created_at, selected: wanted.length, restored: restored.length, applied, failed: failed.length }))
process.exit(failed.length ? 1 : 0)
