import { EventEmitter } from "events"
import crypto from "crypto"

jest.mock("child_process", () => ({
  spawn: jest.fn(() => {
    const p: any = new EventEmitter()
    p.stdout = new EventEmitter()
    p.stderr = new EventEmitter()
    p.kill = jest.fn()
    setImmediate(() => {
      p.stdout.emit("data", Buffer.from("dump-part-1|"))
      p.stdout.emit("data", Buffer.from("dump-part-2"))
      p.emit("close", 0)
    })
    return p
  }),
}))

import { decrypt, runBackup } from "../backup"
import { MEM_LOG_PREFIX } from "../memory-observation"

describe("runBackup with memory logging", () => {
  const KEY = crypto.randomBytes(32).toString("base64")
  const saved = { ...process.env }
  let info: jest.SpyInstance
  let sent: { url: string; body: Buffer; headers: any } | null = null
  beforeEach(() => {
    process.env.DATABASE_URL = "postgres://u:pw-sentinel@h/db"
    process.env.BACKUP_ENCRYPTION_KEY = KEY
    process.env.BACKUP_INGEST_URL = "https://ingest.invalid/"
    process.env.BACKUP_INGEST_TOKEN = "tok-sentinel"
    info = jest.spyOn(console, "info").mockImplementation(() => {})
    ;(global as any).fetch = jest.fn(async (url: string, init: any) => {
      sent = { url, body: init.body, headers: init.headers }
      return { ok: true, status: 200, text: async () => "" }
    })
  })
  afterEach(() => {
    process.env = { ...saved }
    info.mockRestore()
  })

  it("produces the same result and upload as before, and logs the four phases with numbers only", async () => {
    const res = await runBackup()
    const plain = Buffer.from("dump-part-1|dump-part-2")
    expect(Object.keys(res).sort()).toEqual(["dump_bytes", "duration_ms", "encrypted_bytes", "name", "sha256"])
    expect(res.dump_bytes).toBe(plain.length)
    expect(res.encrypted_bytes).toBe(5 + 12 + plain.length + 16)
    expect(res.name).toMatch(/^foulad-os-\d{8}T\d{6}Z\.dump\.enc$/)
    expect(sent!.url).toBe(`https://ingest.invalid/v1/backups/${res.name}`)
    expect(sent!.headers["x-content-sha256"]).toBe(res.sha256)
    expect(crypto.createHash("sha256").update(sent!.body).digest("hex")).toBe(res.sha256)
    expect(decrypt(sent!.body, KEY).equals(plain)).toBe(true)

    const lines = info.mock.calls.map((c) => String(c[0])).filter((l) => l.startsWith(MEM_LOG_PREFIX))
    expect(lines.map((l) => l.split(" ")[1])).toEqual(["backup:before-dump", "backup:after-dump", "backup:after-encrypt", "backup:after-upload"])
    for (const l of lines) {
      expect(l).toMatch(/^\[sedra-mem\] \S+ rss_mb=[\d.]+ heap_used_mb=[\d.]+ external_mb=[\d.]+$/)
      expect(l).not.toMatch(/sentinel|ingest|postgres|dump-part/)
    }
  })
})
