import { z } from "zod"
import { appRoute } from "../../_route"
import { audit } from "../../../../../lib/foulad/admin-audit"
import { fetchExternalImage } from "../../../../../lib/foulad/media-library"
import { addPlatformImage, validateLicence } from "../../../../../lib/foulad/platform-media"

const Alt = z.object({ en: z.string().max(200).optional(), ar: z.string().max(200).optional() }).strict()

/**
 * POST /sedra/app/admin/media-library — add a licensed image to the platform library (platform administrators only;
 * never offered to merchants or AI connections). Downloads a public https image and stores it once with its licence record.
 */
export const POST = appRoute({
  superAdmin: true,
  body: z.object({
    url: z.string().url().max(2000), licence_id: z.string().max(40), licence_url: z.string().url().max(500), author: z.string().max(200), source_url: z.string().url().max(500),
    verified_at: z.string().max(40), attribution_text: z.string().max(300).nullable().optional(), title: Alt.optional(), alt: Alt.optional(),
    tags: z.array(z.string().max(40)).max(10).optional(), collection: z.string().max(60).optional(),
  }).strict(),
}, async (req, b, ctx) => {
  const { url, ...rec } = b
  validateLicence(rec)
  const f = await fetchExternalImage(url)
  const r = await addPlatformImage(req.scope, ctx!.actor, f.body, rec)
  await audit(req.scope, ctx!.actor, null, "admin.media_library.add", "write", { licence_id: b.licence_id, source_url: b.source_url }, { id: r.asset.id, deduplicated: r.deduplicated })
  return r
})
