import { z } from "zod"
import { appRoute } from "../../../../../_route"
import { inputOf, invokeForApp } from "../../../../../../../../lib/foulad/app-invoke"

/**
 * PUT/POST /sedra/app/businesses/{tenant}/customers/{id}/kind — classify a customer of this business (retail | business | both) and
 * optionally set its business details (company_name, cr_number, vat_number, billing_address, payment_terms). Owners and managers only
 * (capability customers.kind.set). The customer keeps one identity; no second profile is created.
 */
const set = appRoute({ limit: 60, body: z.record(z.string(), z.unknown()) }, async (req, b, ctx) => invokeForApp(req, ctx!, "customers.kind.set", { customer_id: String(req.params.id), ...inputOf(b) }, b))
export const PUT = set
export const POST = set
