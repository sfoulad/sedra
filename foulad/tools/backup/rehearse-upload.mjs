#!/usr/bin/env node
// Runs the PRODUCTION backup code (runBackup: pg_dump, encrypt, checksum, upload) against a local stand-in for the
// ingest Worker and writes the uploaded object to OUTDIR. Local rehearsal only.
//   DATABASE_URL=... BACKUP_ENCRYPTION_KEY=... node --experimental-strip-types rehearse-upload.mjs OUTDIR
import crypto from "node:crypto"
import fs from "node:fs"
import http from "node:http"
import path from "node:path"
import { runBackup } from "../../apps/backend/src/lib/foulad/backup.ts"

const out = process.argv[2]
const token = crypto.randomBytes(24).toString("hex")
const server = http.createServer((req, res) => {
  const chunks = []
  req.on("data", (c) => chunks.push(c))
  req.on("end", () => {
    const body = Buffer.concat(chunks)
    const sha = crypto.createHash("sha256").update(body).digest("hex")
    if (req.headers.authorization !== `Bearer ${token}` || req.headers["x-content-sha256"] !== sha) return res.writeHead(400).end("bad upload")
    fs.writeFileSync(path.join(out, path.basename(req.url)), body, { mode: 0o600 })
    res.writeHead(201).end("{}")
  })
})
await new Promise((r) => server.listen(0, "127.0.0.1", r))
process.env.BACKUP_INGEST_URL = `http://127.0.0.1:${server.address().port}`
process.env.BACKUP_INGEST_TOKEN = token
try {
  console.log(JSON.stringify(await runBackup()))
} finally {
  server.close()
}
