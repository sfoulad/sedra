/**
 * Write-only ingest for encrypted Sedra database backups.
 * The backend authenticates with a shared secret; objects land in a private
 * R2 bucket (14-day lifecycle). There is deliberately no GET/LIST/DELETE:
 * restores are performed by an operator with Cloudflare account access.
 */
export interface Env {
  BACKUPS: R2Bucket
  INGEST_TOKEN: string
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

function authorized(req: Request, env: Env) {
  const got = new TextEncoder().encode(req.headers.get("authorization") ?? "")
  const want = new TextEncoder().encode(`Bearer ${env.INGEST_TOKEN}`)
  return env.INGEST_TOKEN?.length >= 32 && got.byteLength === want.byteLength && crypto.subtle.timingSafeEqual(got, want)
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url)
    if (url.pathname === "/health") return Response.json({ service: "sedra-backup-ingest", ok: true })
    const m = /^\/v1\/backups\/([^/]+)$/.exec(url.pathname)
    if (!m || req.method !== "PUT") return new Response("Not found", { status: 404 })
    if (!authorized(req, env)) return new Response("Unauthorized", { status: 401 })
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
