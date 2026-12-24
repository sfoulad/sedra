import { appRoute } from "../../_route"
import { deletePreview } from "../../../../../lib/foulad/profile"

/**
 * GET /sedra/app/me/delete-preview (legacy /foulad/app alias) - what deleting the signed-in account would do, with no change and no audit row:
 * `blockers` (sole_owner tenant_ids, vendor_ids, kind, reasons; platform_admin), `linked_shopper_account`, what is `erased`, what is
 * `retained_records` and why (stable keys with en and ar text), and what happens to `credentials`. Own data only. Human-only (app session);
 * AI and API credentials are refused by appRoute.
 */
export const GET = appRoute({ limit: 30 }, async (req, _b, ctx) => deletePreview(req.scope, ctx!.actor))
