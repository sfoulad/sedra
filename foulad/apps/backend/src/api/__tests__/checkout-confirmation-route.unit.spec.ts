/** POST /store/sedra/carts/:id/checkout-confirmation (D15 criterion 8): inert with the flag off, signed-in owners only with it on. */
const policyOfCart = jest.fn()
const may = jest.fn()
jest.mock("../../lib/foulad/checkout-policy", () => ({
  checkoutPolicyOfCart: (...a: any[]) => policyOfCart(...a), mayCompleteCart: (...a: any[]) => may(...a),
  signInRefusal: (reason: string) => ({ status: 401, body: { ok: false, code: "sign_in_required", error: { details: { reason } } } }),
}))
const issue = jest.fn()
jest.mock("../../lib/foulad/checkout-confirmation", () => ({ issueConfirmation: (...a: any[]) => issue(...a) }))
import { POST } from "../foulad/../store/foulad/carts/[id]/checkout-confirmation/route"
import { POST as SEDRA_POST } from "../store/sedra/carts/[id]/checkout-confirmation/route"

const FLAG = "SEDRA_CUSTOMER_AUTH_V2"
const saved = process.env[FLAG]
afterAll(() => { if (saved === undefined) delete process.env[FLAG]; else process.env[FLAG] = saved })
const res = () => { const r: any = { headers: {} as any, setHeader: (k: string, v: string) => { r.headers[k] = v }, status: jest.fn(() => r), json: jest.fn() }; return r }
const req = (who: string | null) => ({ params: { id: "cart_1" }, headers: {}, auth_context: who ? { actor_type: "customer", actor_id: who } : undefined, scope: {} }) as any
beforeEach(() => { process.env[FLAG] = "0"; policyOfCart.mockReset(); may.mockReset(); issue.mockReset(); policyOfCart.mockResolvedValue({ sign_in_required: true, sign_in_methods: {}, requiring: [] }) })

it("flag off: 403 checkout_confirmation_not_available, nothing computed", async () => {
  const r = res(); await POST(req("cus_1"), r)
  expect(r.status).toHaveBeenCalledWith(403)
  expect(JSON.stringify(r.json.mock.calls[0][0])).toContain("checkout_confirmation_not_available")
  expect(issue).not.toHaveBeenCalled()
})
it("flag on: a guest or a non-owner is refused with the sign-in error", async () => {
  process.env[FLAG] = "1"; may.mockResolvedValue({ ok: false, reason: "sign_in_required" })
  const r = res(); await POST(req(null), r)
  expect(r.status).toHaveBeenCalledWith(401); expect(issue).not.toHaveBeenCalled()
})
it("flag on: the owner gets the snapshot and token, never cached; the /sedra path is the same handler", async () => {
  process.env[FLAG] = "1"; may.mockResolvedValue({ ok: true })
  issue.mockResolvedValue({ token: "sdr_cc_x", expires_in: 900, can_confirm: true, snapshot: { total: "13.200", currency_code: "bhd" } })
  const r = res(); await SEDRA_POST(req("cus_1"), r)
  expect(issue).toHaveBeenCalledWith({}, "cart_1", "cus_1")
  expect(r.json).toHaveBeenCalledWith({ confirmation: { token: "sdr_cc_x", expires_in: 900, total: "13.200", currency_code: "bhd", can_confirm: true, snapshot: { total: "13.200", currency_code: "bhd" } } })
  expect(r.headers["Cache-Control"]).toBe("no-store")
})
