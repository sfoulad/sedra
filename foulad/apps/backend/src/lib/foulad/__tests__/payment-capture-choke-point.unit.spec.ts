import fs from "fs"
import path from "path"

/**
 * Every capture goes through payment-capture-guard.ts (docs/contracts/payments.md, "Capture"). This fails when new code calls Medusa's capture
 * directly, so a new entry point cannot skip the guard unnoticed. Provider implementations (`async capturePayment(` in a payment provider class)
 * are not calls and are not matched.
 */
const SRC = path.resolve(__dirname, "../../..")
const walk = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => {
  const p = path.join(d, e.name)
  if (e.isDirectory()) return e.name === "__tests__" || e.name === "migrations" ? [] : walk(p)
  return /\.ts$/.test(e.name) ? [p] : []
})
const rel = (f: string) => path.relative(SRC, f).split(path.sep).join("/")
const files = walk(SRC).map((f) => ({ f: rel(f), s: fs.readFileSync(f, "utf8") }))

describe("capture choke point", () => {
  it("only the guard runs Medusa's capture workflow", () => {
    expect(files.filter((x) => /capturePaymentWorkflow\(/.test(x.s)).map((x) => x.f)).toEqual(["lib/foulad/payment-capture-guard.ts"])
  })

  it("the payment module's capturePayment is called only by the guard, and by the booking deposit inside the guard's callback", () => {
    const callers = files.filter((x) => /\.capturePayment\(/.test(x.s)).map((x) => x.f).sort()
    expect(callers).toEqual(["lib/foulad/booking/engine.ts", "lib/foulad/payment-capture-guard.ts"])
    const booking = files.find((x) => x.f === "lib/foulad/booking/engine.ts")!.s
    expect(booking).toMatch(/capturePaymentGuarded\([\s\S]{0,700}pay\.capturePayment\(/)
  })

  it("the Sedra entry points call the guard", () => {
    const uses = (f: string) => files.find((x) => x.f === f)!.s.includes("capturePaymentGuarded(")
    for (const f of ["lib/foulad/devices.ts", "lib/foulad/offline-payments.ts", "lib/foulad/booking/engine.ts"]) expect({ f, guarded: uses(f) }).toEqual({ f, guarded: true })
  })

  it("Medusa's own routes are covered by the module wrapper, installed by the API middleware", () => {
    const mw = files.find((x) => x.f === "api/middlewares.ts")!.s
    expect(mw).toMatch(/installPaymentCaptureGuard\(req\.scope\)/)
    expect(mw).toMatch(/\/admin\/payments\/:id\/capture/)
    const hook = files.find((x) => x.f === "subscribers/payment-webhook-locked.ts")!.s
    expect(hook).toMatch(/installPaymentCaptureGuard\(container\)/)
    expect(hook).toMatch(/entryPoint: "webhook"/)
  })

  it("authorizePaymentSession (which can auto-capture a session the provider already captured) is used only where its payment row is created in that call", () => {
    expect(files.filter((x) => /\.authorizePaymentSession\(/.test(x.s)).map((x) => x.f).sort()).toEqual(["lib/foulad/booking/engine.ts", "lib/foulad/offline-payments.ts"])
  })
})
