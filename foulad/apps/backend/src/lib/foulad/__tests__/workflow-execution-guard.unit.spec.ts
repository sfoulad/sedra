import { EventEmitter } from "events"
import * as coreFlows from "@medusajs/medusa/core-flows"
import { refuseWorkflowExecution, WORKFLOW_EXECUTION_REFUSED_METHODS, WORKFLOW_EXECUTION_ROUTE } from "../workflow-execution-guard"

/** `POST /admin/workflows-executions/...` would run any workflow without the per-order lock: it is refused wholesale (workflow-execution-guard.ts). */
const ids = Object.entries(coreFlows as any).filter(([k, v]) => /WorkflowId$/.test(k) && typeof v === "string").map(([, v]) => v as string)
const ORDER_OR_PAYMENT = /(order|payment|return|claim|exchange|refund|capture|complete-cart|credit)/

describe("workflow execution guard", () => {
  it("the installed core-flows expose the order and payment workflow ids that the refusal protects (derived, not typed)", () => {
    const sensitive = ids.filter((i) => ORDER_OR_PAYMENT.test(i))
    expect(sensitive.length).toBeGreaterThan(40)
    for (const must of ["cancel-order", "capture-payment-workflow", "refund-payment-and-recreate-payment-session", "authorize-payment-session-for-order", "confirm-order-edit-request", "confirm-return-request", "confirm-return-receive", "confirm-claim-request", "confirm-exchange-request", "create-order-credit-lines", "create-orders", "complete-cart"]) expect(ids).toContain(must)
  })

  it.each([["run"], ["steps/success"], ["steps/failure"]])("%s: refused 403 workflow_execution_not_allowed for EVERY order or payment workflow id; the handler is never reached", (verb) => {
    for (const id of ids.filter((i) => ORDER_OR_PAYMENT.test(i))) {
      const path = `/admin/workflows-executions/${id}/${verb}`
      expect([path, WORKFLOW_EXECUTION_ROUTE.test(path)]).toEqual([path, true])
    }
    const res: any = new EventEmitter()
    res.status = (n: number) => { res.code = n; return res }
    res.json = (b: any) => { res.body = b }
    let next = 0
    refuseWorkflowExecution({} as any, res, () => { next++ })
    expect([next, res.code, res.body.error.details.reason]).toEqual([0, 403, "workflow_execution_not_allowed"])
  })

  it("the pattern covers the directory itself, case variants and deeper paths, never an unrelated route", () => {
    for (const p of ["/admin/workflows-executions", "/admin/workflows-executions/", "/admin/workflows-executions/x/run", "/ADMIN/Workflows-Executions/x/run", "/admin/workflows-executions/x/y/z"]) expect([p, WORKFLOW_EXECUTION_ROUTE.test(p)]).toEqual([p, true])
    for (const p of ["/admin/workflows-executionsx", "/admin/orders", "/store/returns"]) expect([p, WORKFLOW_EXECUTION_ROUTE.test(p)]).toEqual([p, false])
    expect(WORKFLOW_EXECUTION_REFUSED_METHODS).toEqual(["POST", "PUT", "PATCH", "DELETE"])
  })
})
