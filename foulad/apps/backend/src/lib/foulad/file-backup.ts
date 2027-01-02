import crypto from "crypto"
import { encrypt } from "./backup"

/**
 * Encrypted, incremental copy of the media bucket (merchant images, avatars, product images, theme assets) into the
 * private backup bucket. Off unless every variable below is set by a person. Files kept in Postgres rows (receipts,
 * invoices, helpdesk and verification documents) are already part of the database backup (backup.ts).
 *
 * Read: the media Worker's token-protected read path. Write: the write-only ingest Worker. Each file is encrypted here
 * (same FOSB1 AES-256-GCM format and key as the database backup) before it leaves the process.
 *
 * Incremental within an "epoch" (FILE_BACKUP_EPOCH_DAYS, default 7): an unchanged file is uploaded once per epoch, and
 * every run publishes an encrypted manifest naming the objects that make up the bucket at that moment. A new epoch
 * uploads everything again, so the backup bucket's own age-based lifecycle rule is the retention and nothing here ever
 * deletes, so the bucket needs an expiry rule on `files/`. A manifest stays restorable for at least (expiry - epoch) days.
 */
type Env = Record<string, string | undefined>
type Fetch = typeof fetch
type Listed = { key: string; size: number; etag: string; content_type: string | null }
export type ManifestFile = { key: string; object: string; size: number; sha256: string; content_type: string | null }
export type Manifest = { version: 1; created_at: string; epoch: string; files: ManifestFile[] }

export function fileBackupConfigured(env: Env = process.env) {
  return !!(
    env.FILE_BACKUP_SOURCE_URL && env.FILE_BACKUP_SOURCE_TOKEN && env.FILE_BACKUP_INGEST_TOKEN &&
    env.BACKUP_INGEST_URL && env.BACKUP_ENCRYPTION_KEY && env.FILE_BACKUP_LIFECYCLE_DAYS
  )
}

/** UTC start date (YYYYMMDD) of the period of `days` days that contains `now`. */
export function epochOf(now: Date, days: number) {
  const day = Math.floor(now.getTime() / 86_400_000)
  return new Date((day - (day % days)) * 86_400_000).toISOString().slice(0, 10).replace(/-/g, "")
}

/** The shortest time a published manifest must stay restorable. */
export const MIN_RESTORE_DAYS = 7

/**
 * Days between full uploads. FILE_BACKUP_LIFECYCLE_DAYS is the expiry a person confirmed on the backup bucket's `files/`
 * rule: without it the job is off, and the run is refused when that expiry is too short for the period.
 */
export function epochDays(env: Env = process.env) {
  const n = Number(env.FILE_BACKUP_EPOCH_DAYS || 7)
  if (!Number.isInteger(n) || n < 1 || n > 30) throw new Error("FILE_BACKUP_EPOCH_DAYS must be a whole number from 1 to 30")
  const lifecycle = Number(env.FILE_BACKUP_LIFECYCLE_DAYS)
  if (!Number.isInteger(lifecycle) || lifecycle < n + MIN_RESTORE_DAYS) throw new Error(`FILE_BACKUP_LIFECYCLE_DAYS (the expiry of the files/ lifecycle rule) must be at least FILE_BACKUP_EPOCH_DAYS + ${MIN_RESTORE_DAYS}`)
  return n
}

const sha256 = (b: Buffer) => crypto.createHash("sha256").update(b).digest("hex")

export async function runFileBackup(o: { env?: Env; fetch?: Fetch; now?: Date; pause?: (ms: number) => Promise<void> } = {}) {
  const env = o.env ?? process.env
  const doFetch = o.fetch ?? fetch
  const pause = o.pause ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)))
  const now = o.now ?? new Date()
  const started = Date.now()
  const source = env.FILE_BACKUP_SOURCE_URL!.replace(/\/$/, "")
  const ingest = `${env.BACKUP_INGEST_URL!.replace(/\/$/, "")}/v1/files`
  const key = env.BACKUP_ENCRYPTION_KEY!
  const nameKey = crypto.createHmac("sha256", Buffer.from(key, "base64")).update("sedra-file-backup-names").digest()
  const epoch = epochOf(now, epochDays(env))
  // Object names reveal nothing about the file: a keyed hash of its key and version.
  const nameOf = (f: { key: string; etag: string }) => `${epoch}/objects/${crypto.createHmac("sha256", nameKey).update(`${f.key}\n${f.etag}`).digest("hex")}`

  /** One request with a bounded wait on 429 and 5xx. */
  const call = async (url: string, init: RequestInit) => {
    for (let attempt = 1; ; attempt++) {
      const r = await doFetch(url, { ...init, signal: AbortSignal.timeout(120_000) })
      if ((r.status !== 429 && r.status < 500) || attempt >= 4) return r
      await pause(Math.min(60_000, Number(r.headers.get("retry-after") || attempt * 5) * 1000))
    }
  }
  const read = { authorization: `Bearer ${env.FILE_BACKUP_SOURCE_TOKEN}` }
  const write = { authorization: `Bearer ${env.FILE_BACKUP_INGEST_TOKEN}` }

  const listed: Listed[] = []
  let cursor: string | null = null
  do {
    const r = await call(`${source}/_backup/list${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`, { headers: read })
    if (!r.ok) throw new Error(`File listing failed: HTTP ${r.status}`)
    const page = (await r.json()) as { objects: Listed[]; cursor: string | null }
    listed.push(...page.objects)
    cursor = page.cursor
  } while (cursor)

  const have = async (names: string[]) => {
    const r = await call(`${ingest}/have`, { method: "POST", headers: { ...write, "content-type": "application/json" }, body: JSON.stringify({ names }) })
    if (!r.ok) throw new Error(`Backup lookup failed: HTTP ${r.status}`)
    return ((await r.json()) as { present: Record<string, { ref: string | null }> }).present
  }
  const put = async (name: string, plain: Buffer) => {
    const sealed = encrypt(plain, key)
    const r = await call(`${ingest}/${name}`, {
      method: "PUT",
      headers: { ...write, "content-type": "application/octet-stream", "x-content-sha256": sha256(sealed), "x-plain-sha256": sha256(plain) },
      body: new Uint8Array(sealed),
    })
    if (r.status !== 409 && !r.ok) throw new Error(`File upload failed: HTTP ${r.status}`)
    return r.status !== 409
  }

  const files: ManifestFile[] = []
  let uploaded = 0, reused = 0, gone = 0, uploadedBytes = 0
  for (let i = 0; i < listed.length; i += 100) {
    const batch = listed.slice(i, i + 100)
    const present = await have(batch.map(nameOf))
    for (const f of batch) {
      let object = nameOf(f)
      const ref = present[object]?.ref
      if (ref) {
        files.push({ key: f.key, object, size: f.size, sha256: ref, content_type: f.content_type })
        reused++
        continue
      }
      const r = await call(`${source}/_backup/object/${f.key.split("/").map(encodeURIComponent).join("/")}`, { headers: read })
      if (r.status === 404) { gone++; continue } // removed since the listing
      if (!r.ok) throw new Error(`File download failed: HTTP ${r.status}`)
      const plain = Buffer.from(await r.arrayBuffer())
      // The version actually read names the object, so a file replaced since the listing is never filed under the old one.
      object = nameOf({ key: f.key, etag: r.headers.get("x-object-etag") ?? f.etag })
      let digest = sha256(plain)
      if (await put(object, plain)) {
        uploaded++
        uploadedBytes += plain.length
      } else {
        const stored = (await have([object]))[object]?.ref
        if (!stored) throw new Error("A stored file has no recorded checksum")
        digest = stored
        reused++
      }
      files.push({ key: f.key, object, size: plain.length, sha256: digest, content_type: f.content_type })
    }
  }

  // The manifest is written last and only when every listed file is accounted for.
  const manifest: Manifest = { version: 1, created_at: now.toISOString(), epoch, files }
  const name = `${epoch}/manifests/${now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z")}`
  if (!(await put(name, Buffer.from(JSON.stringify(manifest))))) throw new Error("A manifest with this time stamp already exists")
  return { manifest: `files/${name}`, files: files.length, uploaded, reused, removed_during_run: gone, uploaded_bytes: uploadedBytes, duration_ms: Date.now() - started }
}
