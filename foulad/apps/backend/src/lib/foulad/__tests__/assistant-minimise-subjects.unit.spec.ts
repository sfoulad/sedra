jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
import { minimiseForAssistant } from "../assistant-minimise"
import { activityView } from "../business-memory"
import { officeEvent } from "../office"
import { ALL_SCOPES, type Actor, type Scope } from "../authz"

/** Structured subjects in specialist and memory reads never carry a party's name to an assistant. */
const NAMES = ["Fatima Ali", "Gulf Supplies", "gulf supplies", "Walk In Person"]
const actor = (type: string, role: string, scopes: Scope[] | "*", id = `${type}_1`): Actor => ({ type: type as any, id, scopes, platformAdmin: false, memberships: { ten_a: role as any } })
const alert = (type: string, id: string, key: string, label: string) => ({ episode_id: "wfep_1", subject_key: key, subject: { type, id, label } })

const status = () => ({
  specialists: [{ key: "finance", needs_attention: { open_alerts: [
    alert("customer", "cus_01ABC", "credit_exposure:cus_01ABC", NAMES[0]),
    alert("customer", NAMES[3], `finance.credit_risk:${NAMES[3]}`, NAMES[3]),
    alert("customer", "cus_01DEF", "support.repeat_contact:customer:cus_01DEF", "Repeat contact"),
    alert("recurring_expense", `s:${NAMES[2]}`, `finance.recurring:s:${NAMES[2]}:2026-01-01`, NAMES[1]),
    alert("recurring_expense", "c:rent", "finance.recurring:c:rent:2026-01-01", "Rent"),
    alert("product", "prod_1", "ops.hide_oos:prod_1", "Blue mug"),
  ] } }],
})
const runs = () => ({ runs: [{ actions: [{ type: "dry_run", would_open: [`finance.recurring:s:${NAMES[2]}:2026-01-01`, `credit_exposure:${NAMES[0]}`, "order_check:order_1"] }] }] })
const tasks = () => ({ assignments: [{ title: "Review", refs: [{ type: "customer", id: NAMES[3] }, { type: "recurring_expense", id: `s:${NAMES[2]}` }, { type: "customer", id: "cus_01ABC" }] }] })

/** The continuity row the engine writes when an alert opens (workforce/engine.ts). */
const opened = (type: string, id: string, label: string) => ({
  id: "act_1", created_at: "2026-01-01T00:00:00Z", entity_type: "alert", entity_id: "wfep_1", action: "workforce_alert_opened",
  summary: `Credit follow-up: ${type} ${label}`, details: { specialist: "finance", title: { en: "Credit follow-up", ar: "متابعة" }, refs: [{ type, id }] },
  actor_type: "system", actor_id: "sedra_workforce:finance", actor_label: "Sedra workforce", channel: "workflow",
})
const rows = () => [opened("customer", "cus_01ABC", NAMES[0]), opened("customer", NAMES[3], NAMES[3]), opened("recurring_expense", `s:${NAMES[2]}`, NAMES[1]), opened("product", "prod_1", "Blue mug")]
const reads = () => [["memory.activity.list", { activity: rows().map(activityView) }], ["office.feed", { events: rows().map(officeEvent) }]] as const

describe("specialist and memory subjects", () => {
  const assistants = ["api_client", "sedra_ai"].flatMap((type) => ["viewer", "operator", "manager", "owner"].flatMap((role) =>
    (["*", ALL_SCOPES as unknown as Scope[], ["operations:read"] as Scope[]] as const).map((scopes) => actor(type, role, scopes as any))))

  it("withholds names from every assistant role and connection permission", () => {
    for (const a of assistants) for (const [cap, data] of [["workforce.specialists.status", status()], ["workforce.runs.list", runs()], ["memory.assignments.list", tasks()]] as const) {
      const text = JSON.stringify(minimiseForAssistant(cap, a, data))
      for (const n of NAMES) expect(text).not.toContain(n)
    }
  })

  it("keeps opaque ids and non-party labels", () => {
    const out = minimiseForAssistant("workforce.specialists.status", assistants[0], status())
    const [credit, , repeat, , rent, product] = out.specialists[0].needs_attention.open_alerts
    expect(credit).toEqual({ episode_id: "wfep_1", subject_key: "credit_exposure:cus_01ABC", subject: { type: "customer", id: "cus_01ABC", label: null } })
    expect(repeat.subject.label).toBe("Repeat contact")
    expect(rent.subject).toEqual({ type: "recurring_expense", id: "c:rent", label: "Rent" })
    expect(product.subject.label).toBe("Blue mug")
  })

  it("is unchanged for a person and for a specialist", () => {
    for (const a of [actor("user", "viewer", "*"), actor("system", "manager", "*", "sedra_workforce:ten_a:finance")]) {
      expect(minimiseForAssistant("workforce.specialists.status", a, status())).toEqual(status())
    }
  })

  it("rebuilds an opened alert's summary from ids when the subject is a party", () => {
    for (const a of assistants) for (const [cap, data] of reads()) {
      const text = JSON.stringify(minimiseForAssistant(cap, a, data))
      for (const n of NAMES) expect(text).not.toContain(n)
    }
    const list = minimiseForAssistant("memory.activity.list", assistants[0], reads()[0][1]).activity
    expect(list.map((x: any) => x.summary)).toEqual(["Credit follow-up: customer cus_01ABC", "Credit follow-up: customer", "Credit follow-up: recurring_expense", "Credit follow-up: product Blue mug"])
    const feed = minimiseForAssistant("office.feed", assistants[0], reads()[1][1]).events
    expect(feed[0].summary).toBe("Alert opened: customer cus_01ABC")
    const person = actor("user", "owner", "*")
    for (const [cap, data] of reads()) expect(minimiseForAssistant(cap, person, data)).toEqual(data)
  })
})
