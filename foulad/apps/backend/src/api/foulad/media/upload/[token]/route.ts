import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { redeemUploadToken, ingestImage, MAX_INPUT_BYTES } from "../../../../../lib/foulad/media-library"
import { audit } from "../../../../../lib/foulad/admin-audit"
import { FouladError } from "../../../../../lib/foulad/errors"
import { sendError } from "../../../../../lib/foulad/http"

/**
 * PUT /sedra/media/upload/:token — raw image bytes, with a single-use link from media.upload_url.create (15 minutes).
 * The link carries the business and the person or assistant it was issued to; the file is optimised and deduplicated.
 */
async function readBody(req: any): Promise<Buffer> {
  if (Buffer.isBuffer(req.body)) return req.body
  if (req.body && typeof req.body === "object" && typeof req.body.data_base64 === "string") {
    // Decoded size is known from the string length: refuse before allocating.
    if (Math.floor(req.body.data_base64.length * 0.75) > MAX_INPUT_BYTES) throw new FouladError("invalid_input", "The image is larger than 15 MB", { reason: "too_large", max_bytes: MAX_INPUT_BYTES })
    return Buffer.from(req.body.data_base64, "base64")
  }
  const chunks: Buffer[] = []
  let n = 0
  for await (const ch of req) {
    n += ch.length
    if (n > MAX_INPUT_BYTES) throw new FouladError("invalid_input", "The image is larger than 15 MB", { reason: "too_large" })
    chunks.push(Buffer.from(ch))
  }
  return Buffer.concat(chunks)
}

export const PUT = async (req: MedusaRequest, res: MedusaResponse) => {
  try {
    const { tenantId, actor, staging } = redeemUploadToken(req.params.token)
    const body = await readBody(req)
    // Assistant uploads are candidates (docs/media-artwork.md): in the library, not on the website until selected.
    const declared = typeof req.headers["content-type"] === "string" ? req.headers["content-type"] : null
    const r = await ingestImage(req.scope, actor, tenantId, body, { source: actor.type === "api_client" ? "assistant_upload" : "upload", staging, declaredType: declared && !declared.startsWith("application/json") ? declared : null })
    await audit(req.scope, actor as any, tenantId, "media.upload", "write", { bytes: body.length, via: "upload_url" }, { asset_id: r.asset.id, deduplicated: r.deduplicated })
    res.setHeader("Cache-Control", "no-store")
    res.json({ ok: true, ...r })
  } catch (e) {
    sendError(res, e)
  }
}
export const POST = PUT
