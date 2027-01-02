// The file backup end to end against the two real Workers (media read path, write-only ingest) over in-memory buckets,
// then the operator restore tool on what was stored. Synthetic files only.
import crypto from "crypto"
import { spawnSync } from "child_process"
import fs from "fs"
import os from "os"
import path from "path"
import { epochDays, epochOf, fileBackupConfigured, runFileBackup } from "../file-backup"

// require, not import: the Workers are typed for the Workers runtime, not for the backend's type check.
const media = require("../../../../../media/src/index").default
const ingest = require("../../../../../backup-ingest/src/index").default

const timing = (a: Uint8Array, b: Uint8Array) => crypto.timingSafeEqual(a, b)
;(globalThis.crypto.subtle as any).timingSafeEqual ??= timing

class Bucket {
  store = new Map<string, { body: Buffer; meta: any; type?: string; etag: string }>()
  corruptPuts = false
  async put(key: string, body: ArrayBuffer, o: any = {}) {
    const b = Buffer.from(this.corruptPuts ? Buffer.alloc(body.byteLength) : new Uint8Array(body))
    this.store.set(key, { body: b, meta: o.customMetadata, type: o.httpMetadata?.contentType, etag: crypto.createHash("md5").update(b).digest("hex") })
  }
  private obj(key: string) {
    const o = this.store.get(key)
    if (!o) return null
    return { key, size: o.body.length, etag: o.etag, customMetadata: o.meta, httpMetadata: { contentType: o.type }, body: new Uint8Array(o.body), arrayBuffer: async () => new Uint8Array(o.body).buffer, uploaded: new Date() }
  }
  async get(key: string) { return this.obj(key) }
  async head(key: string) { return this.obj(key) }
  async delete(key: string) { this.store.delete(key) }
  async list(o: any = {}) {
    const keys = [...this.store.keys()].filter((k) => k.startsWith(o.prefix ?? "")).sort()
    const from = Number(o.cursor ?? 0), limit = 2 // small pages: the caller must follow the cursor
    return { objects: keys.slice(from, from + limit).map((k) => this.obj(k)!), truncated: from + limit < keys.length, cursor: String(from + limit) }
  }
}

const KEY = crypto.randomBytes(32).toString("base64")
const READ = "r".repeat(40), WRITE = "w".repeat(40), DB_TOKEN = "d".repeat(40)
const env = {
  FILE_BACKUP_SOURCE_URL: "https://media.test/", FILE_BACKUP_SOURCE_TOKEN: READ, FILE_BACKUP_INGEST_TOKEN: WRITE,
  BACKUP_INGEST_URL: "https://ingest.test", BACKUP_ENCRYPTION_KEY: KEY, FILE_BACKUP_LIFECYCLE_DAYS: "14",
}
const FILES: Record<string, string> = {
  "media/shop-a/uploads/aaaa.png": "synthetic image of shop a",
  "media/shop-a/products/chair one.jpg": "synthetic product photo",
  "media/shop-b/uploads/bbbb.png": "synthetic image of shop b",
  "media/avatars/user_0001/cccc.png": "synthetic avatar",
}
const arrayBuffer = (s: string) => new Uint8Array(Buffer.from(s)).buffer as ArrayBuffer

function world() {
  const MEDIA = new Bucket(), BACKUPS = new Bucket()
  const calls: string[] = []
  const mediaEnv: any = { MEDIA, BACKUP_READ_TOKEN: READ }, ingestEnv: any = { BACKUPS, INGEST_TOKEN: DB_TOKEN, FILES_INGEST_TOKEN: WRITE }
  const fetcher = (async (url: string, init: any = {}) => {
    calls.push(`${init.method ?? "GET"} ${url}`)
    const length = init.body ? { "content-length": String(Buffer.byteLength(init.body)) } : {}
    const req = new Request(url, { ...init, headers: { ...init.headers, ...length } })
    return url.startsWith("https://media.test/") ? media.fetch(req, mediaEnv) : ingest.fetch(req, ingestEnv)
  }) as unknown as typeof fetch
  const seed = async () => { for (const [k, v] of Object.entries(FILES)) await MEDIA.put(k, arrayBuffer(v), { httpMetadata: { contentType: "image/png" } }) }
  const run = (now: string) => runFileBackup({ env, fetch: fetcher, now: new Date(now), pause: async () => undefined })
  return { MEDIA, BACKUPS, mediaEnv, ingestEnv, fetcher, calls, seed, run }
}

/** Writes the backup bucket to disk and a stand-in for `wrangler r2 object get|put`. */
function operator(BACKUPS: Bucket) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "filebk-"))
  for (const [k, o] of BACKUPS.store) fs.writeFileSync(path.join(dir, `foulad-os-backups_${k}`.replace(/\//g, "_")), o.body)
  const stub = path.join(dir, "wrangler.js")
  fs.writeFileSync(stub, `const fs=require("fs"),p=require("path");const a=process.argv.slice(2);const [,,op,ref]=a;const file=a[a.indexOf("--file")+1];
const at=p.join(__dirname,ref.replace(/\\//g,"_"));if(op==="get"){if(!fs.existsSync(at))process.exit(1);fs.copyFileSync(at,file)}else{fs.appendFileSync(p.join(__dirname,"puts.log"),ref+"\\n")}`)
  const tool = path.resolve(__dirname, "../../../../../../tools/backup/restore-files.mjs")
  const restore = (manifest: string, ...extra: string[]) => {
    const file = path.join(dir, `foulad-os-backups_${manifest}`.replace(/\//g, "_"))
    const out = fs.mkdtempSync(path.join(dir, "out-"))
    const r = spawnSync(process.execPath, [tool, "--manifest", file, "--out", out, ...extra], { encoding: "utf8", env: { PATH: process.env.PATH, BACKUP_ENCRYPTION_KEY: KEY, WRANGLER: `${process.execPath} ${stub}` } })
    return { ...r, out }
  }
  return { dir, restore }
}

// The ingest Worker refuses future and old epochs, so run dates are placed relative to today: in the previous period.
const DAY = 86_400_000
const PERIOD = Math.floor(Date.now() / DAY / 7 - 1) * 7 * DAY
const at = (day: number) => new Date(PERIOD + day * DAY + 600_000).toISOString()

describe("file backup", () => {
  it("is off unless every variable is set", () => {
    expect(fileBackupConfigured({})).toBe(false)
    for (const name of Object.keys(env)) expect(fileBackupConfigured({ ...env, [name]: "" })).toBe(false)
    expect(fileBackupConfigured(env)).toBe(true)
  })

  it("has no read or write route until the Worker secrets are set, and refuses a wrong token", async () => {
    const w = world()
    await w.seed()
    const get = (token: string) => w.fetcher("https://media.test/_backup/list", { headers: { authorization: `Bearer ${token}` } })
    const have = (token: string) => w.fetcher("https://ingest.test/v1/files/have", { method: "POST", headers: { authorization: `Bearer ${token}` }, body: '{"names":[]}' })
    expect((await get("x".repeat(40))).status).toBe(401)
    expect((await have(DB_TOKEN)).status).toBe(401) // the database backup token does not open the file routes
    w.mediaEnv.BACKUP_READ_TOKEN = undefined
    w.ingestEnv.FILES_INGEST_TOKEN = undefined
    expect((await get(READ)).status).toBe(404)
    expect((await have(WRITE)).status).toBe(404)
    await expect(w.run(at(0))).rejects.toThrow("File listing failed: HTTP 404")
    expect(w.BACKUPS.store.size).toBe(0)
  })

  it("stores every file encrypted, uploads only changes within an epoch, and everything again in the next", async () => {
    const w = world()
    await w.seed()
    const first = await w.run(at(1))
    expect(first).toMatchObject({ files: 4, uploaded: 4, reused: 0 })
    for (const [name, o] of w.BACKUPS.store) {
      expect(name).toMatch(/^files\/\d{8}\/(objects\/[a-f0-9]{64}|manifests\/\d{8}T\d{6}Z)$/)
      expect(o.body.subarray(0, 5).toString()).toBe("FOSB1")
      expect(o.body.includes("synthetic")).toBe(false)
    }
    await w.MEDIA.put("media/shop-b/uploads/bbbb.png", arrayBuffer("shop b changed"), {})
    expect(await w.run(at(2))).toMatchObject({ files: 4, uploaded: 1, reused: 3 })
    const next = await w.run(at(7))
    expect(next).toMatchObject({ files: 4, uploaded: 4, reused: 0 })
  })

  it("publishes no manifest when an upload cannot be verified", async () => {
    const w = world()
    await w.seed()
    w.BACKUPS.corruptPuts = true
    await expect(w.run(at(1))).rejects.toThrow("File upload failed: HTTP 500")
    expect([...w.BACKUPS.store.keys()]).toEqual([])
  })

  it("restores all files, one business, and refuses a damaged object", async () => {
    const w = world()
    await w.seed()
    const { manifest } = await w.run(at(1))
    const all = operator(w.BACKUPS).restore(manifest)
    expect(all.stderr).toBe("")
    for (const [k, v] of Object.entries(FILES)) expect(fs.readFileSync(path.join(all.out, k), "utf8")).toBe(v)

    const op = operator(w.BACKUPS)
    const one = op.restore(manifest, "--business", "shop-a", "--apply")
    expect(JSON.parse(one.stdout)).toMatchObject({ selected: 2, restored: 2, applied: 2, failed: 0 })
    expect(fs.existsSync(path.join(one.out, "media/shop-b"))).toBe(false)
    expect(fs.readFileSync(path.join(op.dir, "puts.log"), "utf8")).not.toContain("shop-b")

    const damaged = operator(w.BACKUPS)
    for (const f of fs.readdirSync(damaged.dir).filter((f) => f.includes("_objects_"))) {
      const at = path.join(damaged.dir, f)
      const b = fs.readFileSync(at)
      b[20] ^= 1
      fs.writeFileSync(at, b)
    }
    const bad = damaged.restore(manifest, "--apply")
    expect(bad.status).toBe(1)
    expect(JSON.parse(bad.stdout)).toMatchObject({ restored: 0, applied: 0, failed: 4 })
  })

  it("keeps the epoch inside the limits the ingest Worker accepts", () => {
    expect(epochOf(new Date("2027-03-04T23:59:59Z"), 7)).toBe(epochOf(new Date("2027-03-04T00:00:00Z"), 7))
    expect(epochDays({ FILE_BACKUP_LIFECYCLE_DAYS: "14" })).toBe(7)
    expect(() => epochDays({ FILE_BACKUP_EPOCH_DAYS: "90" })).toThrow("1 to 30")
    // an expiry that would not keep a manifest restorable for a week is refused, as is an unconfirmed one
    for (const env of [{}, { FILE_BACKUP_LIFECYCLE_DAYS: "13" }, { FILE_BACKUP_LIFECYCLE_DAYS: "14", FILE_BACKUP_EPOCH_DAYS: "8" }])
      expect(() => epochDays(env)).toThrow("FILE_BACKUP_LIFECYCLE_DAYS")
  })
})
