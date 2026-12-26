import { FouladError } from "./errors"
import { MAX_IMAGE_BYTES } from "./image-validation"
import { isProductionRuntime } from "./runtime-env"
import { fetchPublicHttps } from "./ssrf-guard"

/**
 * Reads back an image this system stored (needed to make a cropped copy). Only the business-media origin is readable
 * (production), plus the local development file server; any other URL is refused, so this can never be pointed at an
 * arbitrary address. Same size, time and address checks as import (ssrf-guard.ts).
 */
export async function readStoredImage(url: string, max = MAX_IMAGE_BYTES): Promise<Buffer> {
  const refuse = () => new FouladError("conflict", "The original image could not be read. Try again.", { reason: "original_unavailable" })
  let u: URL
  try { u = new URL(url) } catch { throw refuse() }
  const pub = new URL((process.env.MEDIA_PUBLIC_URL || "https://media.sedra.one").replace(/\/$/, ""))
  if (u.protocol === "https:" && u.origin === pub.origin) return (await fetchPublicHttps(url, { maxBytes: max })).body
  if (!isProductionRuntime() && u.protocol === "http:" && ["localhost", "127.0.0.1"].includes(u.hostname)) {
    const r = await fetch(url, { signal: AbortSignal.timeout(10_000) }).catch(() => null)
    if (!r?.ok) throw refuse()
    const b = Buffer.from(await r.arrayBuffer())
    if (b.length > max) throw refuse()
    return b
  }
  throw refuse()
}

/** Stores one derived file (same storage as uploads: the ingest Worker in production, the file provider in development). */
export async function storeImage(c: any, key: string, body: Buffer, type: string): Promise<string> {
  return (require("./profile") as typeof import("./profile")).storeObject(c, key, body, type)
}
