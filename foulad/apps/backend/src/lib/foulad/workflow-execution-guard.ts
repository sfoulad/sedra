import type { MedusaNextFunction, MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { FouladError } from "./errors"
import { sendError } from "./http"

/**
 * Medusa's `/admin/workflows-executions` API runs ANY registered workflow by id with a caller-supplied input
 * (`POST /:workflow_id/run`), and resumes or fails a pending async step of one (`POST /:workflow_id/steps/success`, `/steps/failure`).
 * Through it a platform administrator can run `cancel-order`, `refund-payment`, `capture-payment`, `mark-payment-collection-as-paid`,
 * `confirm-order-edit-request`, `receive-return`, the claim/exchange/return request workflows, `complete-cart` and `create-order`
 * (every order- or payment-mutating workflow of @medusajs/core-flows) WITHOUT the route middleware that takes the per-order credit lock
 * (order-mutation-lock.ts), the lock being keyed on the order and the order not being named in the path.
 *
 * Decision (fail-closed, least invasive): the whole mutating surface of that directory is refused, for every workflow id and every caller,
 * with 403 `workflow_execution_not_allowed`. No allow-list: a workflow id is not a stable, reviewable contract (a Medusa upgrade or a
 * plugin adds ids), nothing in Sedra or the Medusa admin dashboard calls these routes, and a "safe" id today is not one after an upgrade.
 * The read routes (GET: list, details, subscribe) are untouched. A workflow that must be started by an operator is exposed as a Sedra
 * capability (which takes the lock), not through this generic API.
 */

export const WORKFLOW_EXECUTION_ROUTE = /^\/admin\/workflows-executions(\/|$)/i
export const WORKFLOW_EXECUTION_MATCHER = "/admin/workflows-executions*"
export const WORKFLOW_EXECUTION_REFUSED_METHODS = ["POST", "PUT", "PATCH", "DELETE"]

export function refuseWorkflowExecution(_req: MedusaRequest, res: MedusaResponse, _next: MedusaNextFunction) {
  return sendError(res, new FouladError("forbidden", "Workflows cannot be run or resumed through the generic workflow execution API. Use the dedicated order and payment operations.", { reason: "workflow_execution_not_allowed" }))
}
