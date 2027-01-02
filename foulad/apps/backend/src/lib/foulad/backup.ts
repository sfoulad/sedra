import { spawn } from "child_process"
import crypto from "crypto"
import { createMemTracker, type MemTracker } from "./memory-observation"

/**
 * Logical, encrypted database backup (Railway volume backups require Pro).
 * pg_dump (custom format, compressed) -> AES-256-GCM -> write-only Cloudflare
 * ingest Worker -> private R2 bucket with a 14-day lifecycle rule.
 * File layout: "FOSB1" | 12-byte IV | ciphertext | 16-byte GCM tag.
 */
export function backupConfigured() {
  return !!(process.env.BACKUP_INGEST_URL && process.env.BACKUP_INGEST_TOKEN && process.env.BACKUP_ENCRYPTION_KEY && process.env.DATABASE_URL)
}

function dump(databaseUrl: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const p = spawn("pg_dump", ["--format=custom", "--compress=6", "--no-owner", "--no-privileges", databaseUrl], { stdio: ["ignore", "pipe", "pipe"] })
    const out: Buffer[] = []
    let err = ""
    let size = 0
    p.stdout.on("data", (b: Buffer) => {
      size += b.length
      if (size > 200 * 1024 * 1024) p.kill("SIGTERM")
      out.push(b)
    })
    p.stderr.on("data", (b: Buffer) => (err += b.toString()))
    p.on("error", reject)
    p.on("close", (code) => (code === 0 ? resolve(Buffer.concat(out)) : reject(new Error(`pg_dump exited ${code}: ${err.slice(0, 500)}`))))
  })
}

export function encrypt(plain: Buffer, keyB64: string) {
  const key = Buffer.from(keyB64, "base64")
  if (key.length !== 32) throw new Error("BACKUP_ENCRYPTION_KEY must be 32 bytes, base64")
  const iv = crypto.randomBytes(12)
  const c = crypto.createCipheriv("aes-256-gcm", key, iv)
  const body = Buffer.concat([c.update(plain), c.final()])
  return Buffer.concat([Buffer.from("FOSB1"), iv, body, c.getAuthTag()])
}

export function decrypt(file: Buffer, keyB64: string) {
  if (file.subarray(0, 5).toString() !== "FOSB1") throw new Error("Not a Sedra backup")
  const key = Buffer.from(keyB64, "base64")
  const iv = file.subarray(5, 17)
  const tag = file.subarray(file.length - 16)
  const d = crypto.createDecipheriv("aes-256-gcm", key, iv)
  d.setAuthTag(tag)
  return Buffer.concat([d.update(file.subarray(17, file.length - 16)), d.final()])
}

export async function runBackup(mem: MemTracker = createMemTracker("backup")) {
  const started = Date.now()
  mem.sample("before-dump")
  const plain = await dump(process.env.DATABASE_URL!)
  mem.sample("after-dump")
  const sealed = encrypt(plain, process.env.BACKUP_ENCRYPTION_KEY!)
  mem.sample("after-encrypt")
  const name = `foulad-os-${new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z")}.dump.enc`
  const sha256 = crypto.createHash("sha256").update(sealed).digest("hex")
  const res = await fetch(`${process.env.BACKUP_INGEST_URL!.replace(/\/$/, "")}/v1/backups/${name}`, {
    method: "PUT",
    headers: { authorization: `Bearer ${process.env.BACKUP_INGEST_TOKEN}`, "content-type": "application/octet-stream", "x-content-sha256": sha256 },
    body: sealed,
  })
  if (!res.ok) throw new Error(`Backup upload failed: HTTP ${res.status} ${await res.text()}`)
  mem.sample("after-upload")
  return { name, dump_bytes: plain.length, encrypted_bytes: sealed.length, sha256, duration_ms: Date.now() - started }
}
