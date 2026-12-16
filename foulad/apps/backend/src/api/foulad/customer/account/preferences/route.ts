import { z } from "zod"
import { route } from "../../_lib"
import * as A from "../../../../../lib/foulad/account-center"
import * as Auth from "../../../../../lib/foulad/customer-auth"
import { FouladError } from "../../../../../lib/foulad/errors"
void z; void A; void Auth; void FouladError

/** GET/POST /sedra/customer/account/preferences — marketing consent per business, given or withdrawn by you. Transactional messages are separate. */
export const GET = route({ stepUp: "history" }, async (req, _b, id) => A.getPreferences(req.scope, id!))
export const POST = route({ limit: 30, stepUp: "history", body: z.object({ tenant_id: z.string().max(64), marketing_consent: z.boolean(), channels: z.record(z.string().max(20), z.boolean()).optional() }).strict() }, async (req, b, id) => A.setMarketingConsent(req.scope, id!, b.tenant_id, b.marketing_consent, b.channels))
