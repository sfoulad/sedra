/**
 * Write-only ingest for encrypted Sedra database backups.
 * The backend authenticates with a shared secret; objects land in a private
 * R2 bucket (14-day lifecycle). There is deliberately no GET/LIST/DELETE:
 * restores are performed by an operator with Cloudflare account access.
 *
 * File backups (/v1/files/...) use their own secret, FILES_INGEST_TOKEN, and do not exist (404) unless it is set. Core sends
 * files already encrypted. Objects are stored under files/<epoch>/..., are never overwritten, and each PUT is read back and
 * hashed before it is reported as stored. "have" answers only which of the caller's own names already exist; no content is
 * ever returned.
 */
export interface Env {
  BACKUPS: R2Bucket
  INGEST_TOKEN: string
  FILES_INGEST_TOKEN?: string
  /** Optional request ceiling for the file routes (a free rate limit binding). */
  FILES_LIMITER?: { limit(options: { key: string }): Promise<{ success: boolean }> }
}

const NAME = /^foulad-os-\d{8}T\d{6}Z\.dump\.enc$/
const MAX_BYTES = 200 * 1024 * 1024
// Daily ceiling (UTC day, by the time R2 stored the object) on what this Worker accepts. A normal day is one dump; the
// ceiling stops a leaked token or a retry loop from filling R2. Measured from the bucket itself (one list per PUT, only
// after authentication), so no new store and no per-request write. Monitor 429 "Daily limit reached" (Workers Logs): the
// nightly job fails loudly on it, but a leaked token can also fill the slots with valid-named objects.
const MAX_OBJECTS_PER_DAY = 12
const MAX_BYTES_PER_DAY = 1024 * 1024 * 1024

async function usedToday(env: Env) {
  const midnight = Date.parse(`${new Date().toISOString().slice(0, 10)}T00:00:00Z`)
  let objects = 0, bytes = 0, cursor: string | undefined
  do {
    const page = await env.BACKUPS.list({ prefix: "db/", cursor })
    for (const o of page.objects) if (o.uploaded.getTime() >= midnight) { objects++; bytes += o.size }
    cursor = page.truncated ? page.cursor : undefined
  } while (cursor)
  return { objects, bytes }
}

async function sha256Hex(buf: ArrayBuffer) {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", buf))].map((b) => b.toString(16).padStart(2, "0")).join("")
}

function authorized(req: Request, token: string | undefined) {
  const got = new TextEncoder().encode(req.headers.get("authorization") ?? "")
  const want = new TextEncoder().encode(`Bearer ${token}`)
  return (token?.length ?? 0) >= 32 && got.byteLength === want.byteLength && crypto.subtle.timingSafeEqual(got, want)
}

const FILE_NAME = /^(\d{8})\/(objects\/[a-f0-9]{64}|manifests\/\d{8}T\d{6}Z)$/
const HEX64 = /^[a-f0-9]{64}$/
const MAX_FILE_BYTES = 60 * 1024 * 1024
const MAX_HAVE = 100

/** An epoch is the UTC start date of the current or a recent backup period: never in the future, never old. */
function epochOk(epoch: string) {
  const at = Date.parse(`${epoch.slice(0, 4)}-${epoch.slice(4, 6)}-${epoch.slice(6)}T00:00:00Z`)
  return Number.isFinite(at) && at <= Date.now() + 86_400_000 && at >= Date.now() - 40 * 86_400_000
}

async function files(req: Request, env: Env, rest: string): Promise<Response> {
  if (!env.FILES_INGEST_TOKEN || env.FILES_INGEST_TOKEN.length < 32) return new Response("Not found", { status: 404 })
  if (!authorized(req, env.FILES_INGEST_TOKEN)) return new Response("Unauthorized", { status: 401 })
  if (env.FILES_LIMITER && !(await env.FILES_LIMITER.limit({ key: "files" })).success) return new Response("Slow down", { status: 429, headers: { "retry-after": "60" } })
  if (rest === "have" && req.method === "POST") {
    const names = ((await req.json().catch(() => null)) as { names?: unknown } | null)?.names
    if (!Array.isArray(names) || names.length > MAX_HAVE || !names.every((n) => typeof n === "string" && FILE_NAME.test(n))) return new Response("Invalid names", { status: 400 })
    const present: Record<string, { ref: string | null }> = {}
    for (const name of names as string[]) {
      const head = await env.BACKUPS.head(`files/${name}`)
      if (head) present[name] = { ref: head.customMetadata?.ref ?? null }
    }
    return Response.json({ present })
  }
  const m = FILE_NAME.exec(rest)
  if (!m || req.method !== "PUT") return new Response("Not found", { status: 404 })
  if (!epochOk(m[1])) return new Response("Invalid epoch", { status: 400 })
  if (Number(req.headers.get("content-length") ?? 0) > MAX_FILE_BYTES) return new Response("Too large", { status: 413 })
  const expected = req.headers.get("x-content-sha256") ?? ""
  const ref = req.headers.get("x-plain-sha256") ?? ""
  if (!HEX64.test(expected) || !HEX64.test(ref)) return new Response("Checksums required", { status: 400 })
  const body = await req.arrayBuffer()
  if (body.byteLength > MAX_FILE_BYTES || body.byteLength < 32) return new Response("Bad size", { status: 400 })
  if ((await sha256Hex(body)) !== expected) return new Response("Checksum mismatch", { status: 400 })
  const key = `files/${rest}`
  if (await env.BACKUPS.head(key)) return new Response("Exists", { status: 409 })
  await env.BACKUPS.put(key, body, { sha256: expected, customMetadata: { sha256: expected, ref }, httpMetadata: { contentType: "application/octet-stream" } })
  const stored = await env.BACKUPS.get(key)
  if (!stored || (await sha256Hex(await stored.arrayBuffer())) !== expected) {
    await env.BACKUPS.delete(key)
    return new Response("Read-back failed", { status: 500 })
  }
  return Response.json({ stored: key, bytes: body.byteLength, sha256: expected }, { status: 201 })
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url)
    if (url.pathname === "/health") return Response.json({ service: "sedra-backup-ingest", ok: true })
    if (url.pathname.startsWith("/v1/files/")) return files(req, env, url.pathname.slice("/v1/files/".length))
    const m = /^\/v1\/backups\/([^/]+)$/.exec(url.pathname)
    if (!m || req.method !== "PUT") return new Response("Not found", { status: 404 })
    if (!authorized(req, env.INGEST_TOKEN)) return new Response("Unauthorized", { status: 401 })
    const name = m[1]
    if (!NAME.test(name)) return new Response("Invalid name", { status: 400 })
    if (Number(req.headers.get("content-length") ?? 0) > MAX_BYTES) return new Response("Too large", { status: 413 })
    const used = await usedToday(env)
    if (used.objects >= MAX_OBJECTS_PER_DAY || used.bytes + Number(req.headers.get("content-length") ?? 0) > MAX_BYTES_PER_DAY) return new Response("Daily limit reached", { status: 429, headers: { "retry-after": "3600" } })
    const body = await req.arrayBuffer()
    if (body.byteLength > MAX_BYTES || body.byteLength < 32) return new Response("Bad size", { status: 400 })
    const expected = req.headers.get("x-content-sha256")
    const actual = await sha256Hex(body)
    if (expected && expected !== actual) return new Response("Checksum mismatch", { status: 400 })
    if (used.bytes + body.byteLength > MAX_BYTES_PER_DAY) return new Response("Daily limit reached", { status: 429, headers: { "retry-after": "3600" } })
    if (await env.BACKUPS.head(`db/${name}`)) return new Response("Exists", { status: 409 })
    await env.BACKUPS.put(`db/${name}`, body, { customMetadata: { sha256: actual }, httpMetadata: { contentType: "application/octet-stream" } })
    return Response.json({ stored: `db/${name}`, bytes: body.byteLength, sha256: actual }, { status: 201 })
  },
}
