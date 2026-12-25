import { appRoute } from "../../../_route"
import { assertNotVendorSeat, tenantFor } from "../../../../../../lib/foulad/tenant-access"
import { draftRevision, themeOf } from "../../../../../../lib/foulad/website"
import { availabilityView } from "../../../../../../lib/foulad/website-availability"
import { addressUrl, ensureAddress, websiteUrl } from "../../../../../../lib/foulad/website-address"
import { publicChangedBy } from "../../../../../../lib/foulad/website-history"

/** GET /sedra/app/businesses/:tenant/website — theme, draft and published state (members). */
export const GET = appRoute({}, async (req, _b, ctx) => {
  const t = await tenantFor(req.scope, ctx!.actor, req.params.tenant)
  assertNotVendorSeat(ctx!.actor, t.id)
  const s = await ensureAddress(req.scope, t.id)
  return {
    website: {
      theme: themeOf(s.theme_id), draft: s.draft, draft_revision: draftRevision(s.draft), draft_changed_by: publicChangedBy(s.draft_changed_by), published_version: s.published_version, published_at: s.published_at, has_unpublished_changes: JSON.stringify(s.draft) !== JSON.stringify(s.published),
      // Additive: the free sedra.one address and the canonical public URL (primary custom domain when active).
      address: s.address, address_url: s.address ? addressUrl(s.address) : null, url: await websiteUrl(req.scope, t.id),
      // Additive: published_state (live | unpublished | never_published), unpublished_at, unpublished_by.
      ...availabilityView(s),
    },
  }
})
