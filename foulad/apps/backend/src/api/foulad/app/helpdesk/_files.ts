import type { MedusaResponse } from "@medusajs/framework/http"

/** Sends a private Helpdesk file: never cached, never sniffed, always a download. */
export function sendFile(res: MedusaResponse, f: { content_type: string; filename: string; body: Buffer }) {
  res.setHeader("Cache-Control", "private, no-store")
  res.setHeader("Content-Type", f.content_type)
  res.setHeader("X-Content-Type-Options", "nosniff")
  res.setHeader("Content-Disposition", `attachment; filename="${(f.filename || "file").replace(/[^\w.\- ]/g, "_")}"`)
  res.status(200).send(f.body)
}
