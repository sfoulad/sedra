jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
import "../capabilities"
import { BUSINESS_MEMORY_MODULE } from "../../../modules/business-memory"
import { assistant as connected, ctxOf, fakeClock, fakeContainer, person, run } from "./business-memory-fakes"
import { minimiseForAssistant } from "../assistant-minimise"
import { activityView, assignmentView, decisionView, recommendationView } from "../business-memory"
import { officeAssignmentView, officeEvent } from "../office"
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

describe("titles copied or written by the engine", () => {
  const WORKFORCE = "sedra_workforce:ten_a:finance"
  const assistant = actor("api_client", "owner", "*", "cli_1")
  const task = (extra: Record<string, unknown> = {}) => ({
    id: "asg_1", title: `Review credit for ${NAMES[0]}`, detail: `Call ${NAMES[0]}`, executor: "person", status: "blocked", refs: [],
    source_type: "person", source_actor_id: "usr_1", source_channel: "app", created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z", ...extra,
  })
  const activity = (entity_type: string, action: string, summary: string) => ({ id: "act_2", created_at: "2026-01-01T00:00:00Z", entity_type, entity_id: "asg_1", action, summary, actor_type: "person", actor_id: "usr_1", channel: "app" })
  const read = (cap: string, data: unknown) => JSON.stringify(minimiseForAssistant(cap, assistant, data))

  it.each(["team_blocked", "team_overdue"])("gives a %s alert an id label", (kind) => {
    const data = { open_alerts: [alert("assignment", "asg_1", `${kind}:asg_1`, `Review credit for ${NAMES[0]}`)] }
    expect(minimiseForAssistant("workforce.specialists.status", assistant, data).open_alerts[0].subject.label).toBe("assignment asg_1")
    const row = opened("assignment", "asg_1", `Review credit for ${NAMES[0]}`)
    expect(read("memory.activity.list", { activity: [activityView(row)] })).not.toContain(NAMES[0])
  })

  it("withholds task title and detail written by the engine or prepared for a person", () => {
    const tasks = [
      task(), // a prepared action run by a person
      task({ source_type: "system", source_actor_id: WORKFORCE, executor: "assistant" }),
      task({ executor: "assistant", refs: [{ type: "recommendation", id: "rec_1" }] }),
    ]
    for (const a of tasks) {
      for (const view of [assignmentView(a), officeAssignmentView(a, Date.parse("2026-01-02"))]) {
        expect(read("memory.assignments.list", { assignments: [view] })).not.toContain(NAMES[0])
      }
    }
    expect(minimiseForAssistant("memory.assignments.list", assistant, { assignments: [assignmentView(tasks[0])] }).assignments[0]).toMatchObject({ id: "asg_1", title: "Task asg_1", detail: null })
  })

  it("keeps the words of work a person assigned to this assistant and of the assistant's own tasks", () => {
    for (const a of [task({ executor: "assistant", assignee_type: "assistant", assignee_id: "cli_1" }), task({ source_actor_id: "cli_1", source_type: "assistant" })]) {
      expect(minimiseForAssistant("memory.assignments.list", assistant, { assignments: [assignmentView(a)] }).assignments[0].title).toBe(a.title)
    }
  })

  it("rebuilds activity summaries that copy a title", () => {
    const rows = [
      activity("assignment", "created", `Task: Review credit for ${NAMES[0]}`),
      activity("recommendation", "proposed", `Recommendation: Chase ${NAMES[0]}`),
      activity("decision", "decided", `Decided: Accepted recommendation: Chase ${NAMES[0]}`),
      activity("alert", "occurrence_skipped", `Skipped a scheduled run of "Chase ${NAMES[0]}"`),
    ]
    expect(read("memory.activity.list", { activity: rows.map(activityView) })).not.toContain(NAMES[0])
    expect(read("office.feed", { events: rows.map(officeEvent) })).not.toContain(NAMES[0])
    expect(read("office.feed", { specialists: [{ upcoming: [{ id: "asg_1", title: `Chase ${NAMES[0]}`, next_run_at: "2026-01-02" }] }] })).not.toContain(NAMES[0])
  })

  it("withholds the engine's recommendation text and the decision that copies it", () => {
    const rec = recommendationView({ id: "rec_1", title: `Chase ${NAMES[0]}`, body: NAMES[0], evidence: [{ source: "ledger", summary: NAMES[0] }], proposed_action: { capability: "customers.notes.update", input: { notes: NAMES[0] } }, source_type: "system", source_actor_id: WORKFORCE })
    const dec = decisionView({ id: "dec_1", title: `Accepted recommendation: Chase ${NAMES[0]}`, statement: NAMES[0], subject_type: "recommendation", subject_id: "rec_1", proposed_by_type: "person", proposed_by_id: "usr_1" })
    expect(read("memory.recommendations.list", { recommendations: [rec], decisions: [dec] })).not.toContain(NAMES[0])
  })
})

describe("who reads a task's words", () => {
  const setup = () => {
    const { c } = fakeContainer({ clock: fakeClock() })
    return { ai: ctxOf(c, connected), owner: ctxOf(c, person) }
  }
  const prepared = { title: `Review credit for ${NAMES[0]}`, detail: `Call ${NAMES[0]}`, executor: "person" }

  it("an assistant cannot open a person's task by changing who carries it out", async () => {
    const { ai, owner } = setup()
    const { assignment: a } = await run("memory.assignments.save", owner, prepared)
    for (const change of [{ executor: "assistant" }, { assignee: { type: "assistant", id: connected.id } }]) {
      await expect(run("memory.assignments.save", ai, { id: a.id, if_version: a.version, ...change })).rejects.toMatchObject({ details: { reason: "person_required" } })
    }
    const updated = await run("memory.assignments.save", ai, { id: a.id, if_version: a.version, progress: 10 })
    for (const data of [updated, await run("memory.assignments.list", ai, {})]) {
      expect(JSON.stringify(minimiseForAssistant("memory.assignments.list", connected, data))).not.toContain(NAMES[0])
    }
  })

  it("a brief search does not match words the assistant is not shown", async () => {
    const { ai, owner } = setup()
    await run("memory.assignments.save", owner, prepared)
    await run("memory.decisions.propose", owner, { title: "Keep hours", statement: "Open late" })
    const found = async (ctx: any, q: string) => {
      const r = await run("memory.context", ctx, { sections: ["assignments", "decisions", "recommendations"], focus: { q } })
      return r.assignments.items.length
    }
    expect(await found(ai, "Fatima")).toBe(0)
    expect(await found(owner, "Fatima")).toBe(1)
    expect((await run("memory.context", ai, { sections: ["decisions"], focus: { q: "hours" } })).decisions.pending.items).toHaveLength(1)
  })

  it("a brief search does not match the engine's recommendation or the decision copying it", async () => {
    const { c } = fakeContainer({ clock: fakeClock() })
    const ai = ctxOf(c, connected)
    const memory: any = c.resolve(BUSINESS_MEMORY_MODULE)
    await memory.createBusinessRecommendations({ tenant_id: "ten_a", title: `Chase ${NAMES[0]}`, body: NAMES[0], status: "proposed", source_type: "system", source_actor_id: "sedra_workforce:ten_a:finance", proposed_action: null })
    await memory.createBusinessDecisions({ tenant_id: "ten_a", title: `Accepted recommendation: Chase ${NAMES[0]}`, statement: NAMES[0], status: "decided", subject_type: "recommendation", subject_id: "rec_1" })
    const r = await run("memory.context", ai, { sections: ["decisions", "recommendations"], focus: { q: "Fatima" } })
    expect([...r.recommendations.items, ...r.decisions.recent.items]).toEqual([])
  })
})
