/**
 * Sedra media: public delivery of images from R2, plus one narrow write path for profile photos.
 * Reads: GET/HEAD of allowed keys only; never lists publicly. The one listing is the backup read path (/_backup/...), which
 * does not exist (404) unless the BACKUP_READ_TOKEN secret is set, and is read-only (Core's encrypted file backup).
 * Platform theme photographs (media/platform/sedra-theme/) are written the same way, by the operator script only.
 * Writes: PUT/DELETE /_ingest/media/avatars/<user>/<hash>.<ext> (profile photos, at most 2 MB) and
 * /_ingest/media/<business>/uploads/<hash>.<ext> (merchant logos and product photos, at most 5 MB), only with
 * the backend's ingest token (UPLOAD_TOKEN secret), only image types (checked by magic bytes).
 *
 * Cost limits: no per-day request or byte ceiling here, on purpose. The Worker has no store of its own; a counter would
 * need a new billable resource (KV, Durable Object) or an R2 write per request on the public read path. What bounds
 * cost instead: long client cache lifetimes (cache-control below), the CPU limit
 * (wrangler.jsonc), the per-file size caps above, token-only writes, and key allow-lists. Revisit with measured traffic.
 */
export interface Env {
  MEDIA: R2Bucket
  UPLOAD_TOKEN?: string
  /** Read-only token for the file backup (at least 32 characters). Unset: the backup routes do not exist. */
  BACKUP_READ_TOKEN?: string
}

const ALLOWED = /^(demo|media)\/[A-Za-z0-9/_.-]{1,200}\.(svg|png|jpe?g|webp|avif)$/
const AVATAR = /^media\/avatars\/[a-z0-9_]{6,64}\/[a-f0-9]{16,64}\.(png|jpg|webp)$/
// Media library: <sha>.<ext> (legacy), <sha>-o.<ext> (optimised original), <sha>-w480|960|1600.webp (responsive sizes).
const MERCHANT = /^media\/[a-z0-9][a-z0-9-]{1,62}\/uploads\/[a-f0-9]{16,64}(-o|-w(480|960|1600))?\.(png|jpg|webp)$/
// Responsive WebP sizes made next to imported catalog photos (scripts/optimise-catalog-images.ts). Only the sizes are
// writable; the originals (products/<name>.<png|jpg>) can never be written or deleted through ingest.
const PRODUCT_VARIANT = /^media\/[a-z0-9][a-z0-9-]{1,62}\/products\/[A-Za-z0-9_-]{1,120}-w(480|960|1600)\.webp$/
// The Sedra theme's default photographs (platform-owned, uploaded by tools/media/upload-sedra-theme-photos.mjs):
// media/platform/sedra-theme/<preset>-<hero|banner-1|banner-2>-<m|d>-w<480|960|1600>.webp. Only these keys, only WebP.
const PLATFORM_THEME = /^media\/platform\/sedra-theme\/(retail|cafe|beauty|services|fashion)-(hero|banner-1|banner-2)-(m|d)-w(480|960|1600)\.webp$/
const maxFor = (key: string) => (AVATAR.test(key) ? 2 * 1024 * 1024 : 5 * 1024 * 1024)
const TYPES: Record<string, string> = { png: "image/png", jpg: "image/jpeg", webp: "image/webp" }

function sniff(b: Uint8Array): string | null {
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "png"
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpg"
  if (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50) return "webp"
  return null
}

async function safeEqual(a: string, b: string) {
  const enc = new TextEncoder()
  const [x, y] = await Promise.all([crypto.subtle.digest("SHA-256", enc.encode(a)), crypto.subtle.digest("SHA-256", enc.encode(b))])
  const u = new Uint8Array(x), v = new Uint8Array(y)
  let d = 0
  for (let i = 0; i < u.length; i++) d |= u[i] ^ v[i]
  return d === 0
}

async function ingest(req: Request, env: Env, key: string): Promise<Response> {
  if (!env.UPLOAD_TOKEN || env.UPLOAD_TOKEN.length < 32) return new Response("Not found", { status: 404 })
  const auth = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? ""
  if (!(await safeEqual(auth, env.UPLOAD_TOKEN))) return new Response("Unauthorized", { status: 401 })
  if (!(AVATAR.test(key) || MERCHANT.test(key) || PRODUCT_VARIANT.test(key) || PLATFORM_THEME.test(key)) || key.includes("..")) return new Response("Key not allowed", { status: 400 })
  if (req.method === "DELETE") { await env.MEDIA.delete(key); return Response.json({ ok: true, deleted: key }) }
  if (req.method !== "PUT") return new Response("Method not allowed", { status: 405 })
  const len = Number(req.headers.get("content-length") ?? 0)
  if (len > maxFor(key)) return new Response("Too large", { status: 413 })
  const body = new Uint8Array(await req.arrayBuffer())
  if (!body.length || body.length > maxFor(key)) return new Response("Too large or empty", { status: 413 })
  const ext = key.split(".").pop()!
  if (sniff(body) !== ext) return new Response("Content does not match type", { status: 415 })
  await env.MEDIA.put(key, body, { httpMetadata: { contentType: TYPES[ext], cacheControl: "public, max-age=31536000, immutable" } })
  return Response.json({ ok: true, key, size: body.length })
}

/** GET /_backup/list?cursor= and GET /_backup/object/<key>: every object, for the encrypted file backup. Read-only. */
async function backupRead(req: Request, env: Env, url: URL, rest: string): Promise<Response> {
  if (!env.BACKUP_READ_TOKEN || env.BACKUP_READ_TOKEN.length < 32) return new Response("Not found", { status: 404 })
  const auth = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? ""
  if (!(await safeEqual(auth, env.BACKUP_READ_TOKEN))) return new Response("Unauthorized", { status: 401 })
  if (req.method !== "GET") return new Response("Method not allowed", { status: 405 })
  if (rest === "list") {
    const page = await env.MEDIA.list({ limit: 500, cursor: url.searchParams.get("cursor") || undefined, include: ["httpMetadata"] })
    return Response.json(
      { objects: page.objects.map((o) => ({ key: o.key, size: o.size, etag: o.etag, content_type: o.httpMetadata?.contentType ?? null })), cursor: page.truncated ? page.cursor : null },
      { headers: { "cache-control": "no-store" } }
    )
  }
  if (!rest.startsWith("object/")) return new Response("Not found", { status: 404 })
  const obj = await env.MEDIA.get(rest.slice("object/".length))
  if (!obj) return new Response("Not found", { status: 404 })
  return new Response(obj.body, { headers: { "cache-control": "no-store", "content-type": "application/octet-stream", "x-object-etag": obj.etag } })
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url)
    const path = decodeURIComponent(url.pathname.slice(1))
    if (path.startsWith("_backup/")) return backupRead(req, env, url, path.slice("_backup/".length))
    if (path.startsWith("_ingest/")) return ingest(req, env, path.slice("_ingest/".length))
    if (req.method !== "GET" && req.method !== "HEAD") return new Response("Method not allowed", { status: 405 })
    const key = path
    if (key === "health") return Response.json({ service: "sedra-media", ok: true })
    if (!ALLOWED.test(key) || key.includes("..")) return new Response("Not found", { status: 404 })
    let obj = await env.MEDIA.get(key, { onlyIf: req.headers, range: req.headers })
    let fallback = false
    if (!obj && req.method === "GET" && PRODUCT_VARIANT.test(key)) {
      // A catalog size that was not made yet: serve the original so a storefront srcset never shows a broken image.
      // GET only: HEAD still answers 404, which is how the size script finds the sizes it must make.
      const stem = key.replace(/-w(480|960|1600)\.webp$/, "")
      for (const ext of ["jpg", "png", "jpeg", "JPG", "PNG", "JPEG"]) {
        obj = await env.MEDIA.get(`${stem}.${ext}`, { onlyIf: req.headers, range: req.headers })
        if (obj) { fallback = true; break }
      }
    }
    if (!obj) return new Response("Not found", { status: 404 })
    const headers = new Headers()
    obj.writeHttpMetadata(headers)
    headers.set("etag", obj.httpEtag)
    // A fallback is cached briefly, so the real size takes over soon after it is made.
    headers.set("cache-control", fallback ? "public, max-age=300" : "public, max-age=86400, stale-while-revalidate=604800")
    if (fallback) headers.set("x-sedra-size-fallback", "original")
    headers.set("access-control-allow-origin", "*")
    headers.set("x-content-type-options", "nosniff")
    // SVGs are served with a locked-down CSP so embedded scripts can never run.
    if (key.endsWith(".svg")) headers.set("content-security-policy", "default-src 'none'; style-src 'unsafe-inline'; sandbox")
    if (!("body" in obj)) return new Response(null, { status: 304, headers })
    return new Response(req.method === "HEAD" ? null : (obj as R2ObjectBody).body, { headers })
  },
}
