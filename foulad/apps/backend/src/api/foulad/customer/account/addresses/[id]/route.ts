import { z } from "zod"
import { route } from "../../../_lib"
import * as A from "../../../../../../lib/foulad/account-center"
import * as Auth from "../../../../../../lib/foulad/customer-auth"
import { FouladError } from "../../../../../../lib/foulad/errors"
void z; void A; void Auth; void FouladError

const Addr = z.object({
  label: z.string().max(40).nullable().optional(), first_name: z.string().max(80).nullable().optional(), last_name: z.string().max(80).nullable().optional(), phone: z.string().max(30).nullable().optional(),
  country_code: z.string().length(2), city: z.string().max(80).nullable().optional(), area: z.string().max(80).nullable().optional(), block: z.string().max(20).nullable().optional(),
  road: z.string().max(40).nullable().optional(), building: z.string().max(40).nullable().optional(), flat: z.string().max(20).nullable().optional(), address_1: z.string().max(200).nullable().optional(),
  address_2: z.string().max(200).nullable().optional(), postal_code: z.string().max(20).nullable().optional(), province: z.string().max(80).nullable().optional(), instructions: z.string().max(300).nullable().optional(),
  lat: z.number().min(-90).max(90).nullable().optional(), lng: z.number().min(-180).max(180).nullable().optional(), is_default: z.boolean().optional(),
  recipient_name: z.string().max(120).nullable().optional(), floor: z.string().max(10).nullable().optional(),
  location: z.object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180), source: z.enum(["pin", "device_gps"]).optional(), confirmed: z.boolean().optional() }).strict().nullable().optional(),
}).strict()
/** POST (update) / DELETE /sedra/customer/account/addresses/:id. */
export const POST = route({ limit: 30, stepUp: { table: "customer_address", param: "id" }, body: Addr.partial() }, async (req, b, id) => ({ address: await A.updateAddress(req.scope, id!, req.params.id, b as any) }))
export const DELETE = route({ limit: 30, stepUp: { table: "customer_address", param: "id" } }, async (req, _b, id) => A.removeAddress(req.scope, id!, req.params.id))
