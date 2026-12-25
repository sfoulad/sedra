import { NO_PLANS } from "./plan-fakes"
jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
import fs from "fs"
import path from "path"
import { Modules } from "@medusajs/framework/utils"
import "../capabilities"
import { describeCapability, getCapability, listCapabilities, type ApprovalClass, type Capability, type RiskTag } from "../registry"
import { APPROVAL_POLICIES, approvalClassDenial, machineApprovalClass, resolveApprovalDecision } from "../approval-policy"
import { PENDING_OWNER_DECISION } from "../approval-policy-pending"
import { classifyCapability } from "../mcp-reconcile"
import { DOC_ENV, accessActor } from "../mcp-coverage-doc"
import { decideApproval, invoke } from "../pipeline"
import { machineRefused, usableBy } from "../merchant-only"
import { GRANTABLE_SCOPES, type Actor, type Role, type Scope } from "../authz"
import { TENANT_MODULE } from "../../../modules/tenant"
import { AGENT_GOVERNANCE_MODULE } from "../../../modules/agent-governance"

/**
 * Approval-policy floor (owner directive 2026-12-25: implement the undisputed permission classifications). A NEW gate next to
 * capability-scope-gate.unit.spec.ts, which it does not extend. Section 8 of the classification report names its tests U1..U15;
 * this file implements the ones that need no open owner decision:
 *   U1 declared, U2 floors, U3 baseline monotonic, U4 legacy parity (never weaker than today), U5 money list, U6 consent fields
 *   (as an open-gap ratchet, decision 7), U8 no approve capability, U9 approval-creation allowlist, U10 approved-execution origin,
 *   U12 decide refuses non-persons, U14 escalation only raises, U15 coverage classes from the policy.
 * Not here, on purpose: class confirm and tokens (decision 2: U13), thresholds (5), velocity budgets (11), payload hash and
 * state check (10: U3's namesake in the integration series I3/I4), preview purity (U11, needs a mutation-detecting container).
 * Ratchets follow capability-scope-gate: an entry that no longer holds must be removed (the test says so); nothing is added
 * without an owner decision reference in the PR.
 */
const caps = listCapabilities()
const writes = caps.filter((c) => c.action !== "read")
const expectNone = (list: string[]) => expect(list.join("\n")).toBe("")
const problems = (list: Capability<any>[], check: (c: Capability<any>) => string | null) => list.map((c) => { const p = check(c); return p ? `${c.name}: ${p}` : null }).filter(Boolean) as string[]

const RANK: Record<ApprovalClass, number> = { direct: 0, approval: 1, human_only: 2, prohibited_ai: 3 }
/** What a machine can do: execute (0), only propose (1), nothing (2). human_only and prohibited_ai both mean "never a machine". */
const REACH: Record<ApprovalClass, number> = { direct: 0, approval: 1, human_only: 2, prohibited_ai: 2 }

/** True only for a part gate that is true for every input (campaigns.cancel/retry, finance.quotations.convert/send). */
function alwaysGated(c: Capability<any>): boolean {
  if (!c.apiClientApproval) return false
  try {
    const r: any = c.apiClientApproval.when({} as any, {} as any)
    if (r && typeof r.then === "function") { r.catch(() => undefined); return false }
    return r === true
  } catch {
    return false
  }
}
/** What today's flags give a machine, derived from the legacy declaration alone (never from the policy). */
function legacyReach(c: Capability<any>): number {
  if (c.humanOnly || c.platformOnly || machineRefused(c)) return 2
  if (c.action === "sensitive" || c.humanApproval || alwaysGated(c)) return 1
  return 0
}
const LEGACY_CLASS: Record<number, ApprovalClass> = { 0: "direct", 1: "approval", 2: "human_only" }

describe("U1 approvalPolicy is declared for every capability that is not a read", () => {
  it("every non-read capability has a policy with a known class, a reason and tags; reads have none", () => {
    expectNone(problems(writes, (c) => {
      const p = c.approvalPolicy
      if (!p) return "no approvalPolicy (add it to approval-policy.ts)"
      if (!(p.class in RANK)) return `unknown class ${p.class}`
      if (!p.reason || p.reason.length < 3) return "no reason"
      if (!Array.isArray(p.tags)) return "no tags"
      return null
    }))
    expectNone(problems(caps.filter((c) => c.action === "read"), (c) => (c.approvalPolicy ? "a read carries an approvalPolicy" : null)))
  })

  it("the table has no entry for an unknown capability or for a read, and the registry hands out the table's object", () => {
    const names = new Set(caps.map((c) => c.name))
    expect(Object.keys(APPROVAL_POLICIES).filter((n) => !names.has(n))).toEqual([])
    expect(Object.keys(APPROVAL_POLICIES).filter((n) => getCapability(n)?.action === "read")).toEqual([])
    for (const c of writes) expect(c.approvalPolicy).toBe(APPROVAL_POLICIES[c.name])
  })

  it("class confirm does not exist yet (decision 2): no declaration, and nothing resolves to a confirmation step", () => {
    expect(Object.values(APPROVAL_POLICIES).filter((p) => !(p.class in RANK))).toEqual([])
    expect(JSON.stringify(PENDING_OWNER_DECISION)).toContain('"proposed":"confirm"') // the nine rows wait; none is declared
    expect(writes.filter((c) => (c.approvalPolicy?.class as string) === "confirm")).toEqual([])
  })
})

/** Capabilities below a tag's floor today, each with the owner decision or review that keeps it there. A ratchet. */
const FLOOR_EXCEPTIONS: Record<string, string> = {
  "bookings.exceptions.remove": "removes a closure and restores availability; reversible (decision 13)",
  "calendar.events.delete": "business-own calendar entry, no customer impact (decision 13)",
  "customers.kind.set": "a kind switch alone is low-risk typing; the business fields escalate once decision 2 and 9 are answered",
  "delivery.options.delete": "existing apiClientApproval part gate is kept; the unguarded branch is direct (decision 13)",
  "finance.vat.close_period": "stays a proposal (class approval) until decision 3 makes it human-only",
  "media.delete": "single-asset delete, media can be imported again (decision 13)",
  "participation.listings.unpublish": "withdraws the business's own listing, reversible (decisions 13 and 14)",
  "website.discard_draft": "destroys unpublished work only; class confirm is decision 2 (decisions 13 and 19)",
  "website.schedule.cancel": "cancelling a scheduled publish is the safe direction (decision 13)",
}
const FLOORS: Array<[RiskTag, ApprovalClass]> = [
  ["money", "approval"], ["ledger", "approval"], ["billing", "approval"], ["publish", "approval"], ["pii_change", "approval"], ["destructive", "approval"],
  ["privilege", "human_only"], ["declaration", "human_only"], ["consent", "human_only"],
]
const NAME_RISK = /refund|reverse|payment|delete|cancel|publish|consent|team|permission|vat|subscription|billing|invite/

describe("U2 class floors: a tag sets the weakest class a capability may have", () => {
  it("each tag's floor holds, except the reviewed exceptions", () => {
    expectNone(problems(writes, (c) => {
      if (c.name in FLOOR_EXCEPTIONS) return null
      const p = c.approvalPolicy!
      for (const [tag, floor] of FLOORS) if (p.tags.includes(tag) && RANK[p.class] < RANK[floor]) return `tagged ${tag} needs at least ${floor}, declared ${p.class}`
      return null
    }))
  })

  it("the exceptions ratchet: each is still below a floor it is tagged for (else remove the entry)", () => {
    for (const name of Object.keys(FLOOR_EXCEPTIONS)) {
      const p = getCapability(name)!.approvalPolicy!
      expect(FLOORS.some(([tag, floor]) => p.tags.includes(tag) && RANK[p.class] < RANK[floor])).toBe(true) // fixed: remove the entry
    }
  })

  it("a name that sounds risky is tagged, gated or a reviewed exception: tags cannot simply be left off", () => {
    expectNone(problems(writes, (c) => {
      if (!NAME_RISK.test(c.name)) return null
      const p = c.approvalPolicy!
      return p.tags.length > 0 || RANK[p.class] >= RANK.approval || c.name in FLOOR_EXCEPTIONS ? null : "risky name, direct class and no tag"
    }))
  })

  it("privilege, consent and platform-ledger capabilities never reach a machine at all", () => {
    expectNone(problems(writes.filter((c) => c.approvalPolicy!.tags.some((t) => t === "privilege" || t === "consent")), (c) => (REACH[c.approvalPolicy!.class] === 2 ? null : `${c.approvalPolicy!.tags.join("/")} but class ${c.approvalPolicy!.class} is reachable`)))
  })
})

describe("U3 baseline monotonic: a declared class can only get stricter", () => {
  const baseline = JSON.parse(fs.readFileSync(path.join(__dirname, "approval-policy-baseline.json"), "utf8")).classes as Record<string, ApprovalClass>

  it("every non-read capability is in the baseline and none is declared less strict than it", () => {
    expectNone(problems(writes, (c) => {
      const b = baseline[c.name]
      if (!b) return "missing from approval-policy-baseline.json (a new capability needs a reviewed baseline entry)"
      return RANK[c.approvalPolicy!.class] >= RANK[b] ? null : `declared ${c.approvalPolicy!.class} is LESS strict than the baseline ${b}; loosening needs a baseline edit and an owner decision reference`
    }))
  })

  it("the baseline names no capability that no longer exists", () => {
    expect(Object.keys(baseline).filter((n) => getCapability(n)?.action === undefined || getCapability(n)?.action === "read")).toEqual([])
  })
})

describe("U4 legacy parity: never weaker than today's behaviour", () => {
  /** Declared stricter than the legacy flags give today. Each entry needs its owner or policy reference; a ratchet. */
  const STRICTER_THAN_TODAY: Record<string, string> = {
    "domains.add": "binding a public hostname has cost and takeover risk; the sedra-mcp human-only list; only the role floor (owner) kept assistants out so far",
  }

  it("what a machine can reach under the declared class is never more than the legacy flags allow", () => {
    expectNone(problems(writes, (c) => {
      const declared = REACH[c.approvalPolicy!.class], legacy = legacyReach(c)
      if (declared > legacy) return c.name in STRICTER_THAN_TODAY ? null : `declared ${c.approvalPolicy!.class} is stricter than today's flags (reach ${legacy}) and is not a listed change`
      if (declared < legacy) return `declared ${c.approvalPolicy!.class} is WEAKER than today's flags (reach ${legacy})`
      return null
    }))
  })

  it("the stricter-than-today list ratchets: each is still stricter (else remove the entry)", () => {
    for (const name of Object.keys(STRICTER_THAN_TODAY)) expect(REACH[getCapability(name)!.approvalPolicy!.class]).toBeGreaterThan(legacyReach(getCapability(name)!)) // fixed: remove the entry
  })

  it("the four always-gated part gates are declared approval (finding F11) and exactly those are always-gated", () => {
    const always = writes.filter(alwaysGated).map((c) => c.name).sort()
    expect(always).toEqual(["campaigns.cancel", "campaigns.retry", "finance.quotations.convert", "finance.quotations.send"])
    for (const n of always) {
      const c = getCapability(n)!
      expect(c.approvalPolicy!.class).toBe("approval")
      // legacy flags stay: people call them directly, requires_approval stays false, assistant_approval stays published
      expect(describeCapability(c).requires_approval).toBe(false)
      expect(describeCapability(c).assistant_approval).toBeDefined()
      expect(describeCapability(c).approval_class).toBe("approval")
    }
  })

  it("pending decisions: a withheld class or escalation changes nothing (declared at today's class), and each entry is still open", () => {
    const decisions = new Set(Array.from({ length: 21 }, (_, i) => i + 1))
    for (const [name, row] of Object.entries(PENDING_OWNER_DECISION)) {
      const c = getCapability(name)
      expect(c).toBeDefined()
      expect(row.decisions.length).toBeGreaterThan(0)
      for (const d of row.decisions) expect(decisions.has(d)).toBe(true)
      expect(new Set(row.decisions).size).toBe(row.decisions.length)
      const declared = c!.approvalPolicy!.class
      if (row.withheld === "class") {
        expect(declared).toBe(LEGACY_CLASS[legacyReach(c!)]) // withheld: still exactly today's class
        expect(row.proposed).not.toBe(declared) // fixed (the proposal is now declared): remove the entry
      } else {
        expect(row.proposed).toBe(declared) // the base class is implemented; only an escalation or an answer is open
      }
    }
  })
})

/** Capabilities that touch money, the ledger or billing by an independent signal (scope, permission key, name, domain), not by tag. */
const moneyish = (c: Capability<any>) =>
  c.scope === "payments:sensitive" ||
  /^(payments|banking|purchasing|invoices|vat|expenses|accounting|billing)\./.test(c.permission ?? "") ||
  /(^|[._])(refund|reverse|payment|payments|vat|invoice|invoices|payout|payouts|commission)([._]|$)/.test(c.name) ||
  ["finance", "payments", "accounting", "subscription"].includes(c.name.split(".")[0])
/** Money-adjacent capabilities that stay direct for a machine, each with its reason. Documented rows of docs/mcp-coverage.md. A ratchet. */
const MONEYISH_DIRECT: Record<string, string> = {
  "finance.quotations.save": "quotation drafts post nothing; sending and converting are approvals (capability-scope-gate DIRECT_FINANCIAL_FOR_AI)",
  "finance.quotations.lost": "recording a lost quotation posts nothing (capability-scope-gate DIRECT_FINANCIAL_FOR_AI)",
}

describe("U5 money stays proposal-only for AI", () => {
  it("every money-adjacent capability is approval, human-only or prohibited for a machine, except the reviewed direct ones", () => {
    expectNone(problems(writes.filter(moneyish), (c) => (RANK[c.approvalPolicy!.class] >= RANK.approval || c.name in MONEYISH_DIRECT ? null : "money-adjacent and declared direct")))
  })

  it("the money-direct list ratchets: each is still money-adjacent and direct (else remove the entry)", () => {
    for (const name of Object.keys(MONEYISH_DIRECT)) {
      const c = getCapability(name)!
      expect(moneyish(c) && c.approvalPolicy!.class === "direct").toBe(true) // fixed: remove the entry
    }
  })

  it("no capability tagged money, ledger or billing is direct, and no money capability can be executed by a machine", () => {
    expectNone(problems(writes.filter((c) => c.approvalPolicy!.tags.some((t) => t === "money" || t === "ledger" || t === "billing")), (c) => (c.approvalPolicy!.class === "direct" ? "tagged money/ledger/billing but declared direct" : null)))
  })
})

describe("U6 consent: assistants never record a customer's consent (open gap, decision 7)", () => {
  const CONSENT_KEY = /consent|accept_policy|opt_?in|terms_accepted|preference/i
  /**
   * Open gap: a customer-consent input that an assistant can still send. Decision 7 (not decided) would make these machine-forbidden
   * fields; until then nothing is implemented. Each entry names the fields and why it is still reachable. A ratchet: when the
   * decision is implemented the entry stops being a gap and must be removed.
   */
  const OPEN_CONSENT_GAPS: Record<string, { fields: string[]; why: string }> = {
    "bookings.confirm": { fields: ["accept_policy"], why: "an assistant can record a customer's acceptance of the cancellation fee policy for an identified customer's held booking (finding F1)" },
    "customers.relationship.set": { fields: ["marketing_consent", "communication_preferences"], why: "withdraw-only (false literals) and an approval for assistants today, but not machine-forbidden (decision 7)" },
  }
  const paths = (schema: any, prefix = "", depth = 0): string[] => {
    if (!schema || typeof schema !== "object" || depth > 6) return []
    const out: string[] = []
    for (const [k, v] of Object.entries<any>(schema.properties ?? {})) out.push(`${prefix}${k}`, ...paths(v, `${prefix}${k}.`, depth + 1))
    for (const key of ["items", "additionalProperties"]) if (schema[key] && typeof schema[key] === "object") out.push(...paths(schema[key], prefix, depth + 1))
    for (const key of ["anyOf", "oneOf", "allOf"]) for (const v of schema[key] ?? []) out.push(...paths(v, prefix, depth + 1))
    return out
  }
  const consentKeys = (c: Capability<any>) => paths(describeCapability(c).input_schema).filter((p) => CONSENT_KEY.test(p.split(".").pop()!))

  it("a capability whose input mentions consent is never machine-reachable, or is a listed open gap, or is not customer consent", () => {
    expectNone(problems(writes, (c) => {
      const keys = consentKeys(c)
      if (!keys.length || c.name in OPEN_CONSENT_GAPS) return null
      return REACH[c.approvalPolicy!.class] === 2 ? null : `input ${keys.join(", ")} mentions consent but a machine can reach the capability (class ${c.approvalPolicy!.class})`
    }))
  })

  it("the open gaps are real: each field exists and a machine can still reach the capability (fixed: remove the entry)", () => {
    for (const [name, gap] of Object.entries(OPEN_CONSENT_GAPS)) {
      const c = getCapability(name)!
      const keys = consentKeys(c)
      for (const f of gap.fields) expect(keys).toContain(f)
      expect(REACH[c.approvalPolicy!.class]).toBeLessThan(2) // fixed: the capability or the fields became machine-forbidden; remove the entry
    }
  })
})

describe("U8 no capability approves, and nothing that is never for machines is offered to one", () => {
  const fullyGranted: Actor = { type: "api_client", id: "apic_all", scopes: [...GRANTABLE_SCOPES] as Scope[], platformAdmin: false, memberships: { ten_a: "owner" } }

  it("no capability name decides, approves, rejects or executes an approval (or an approval's execution)", () => {
    expect(caps.map((c) => c.name).filter((n) => n !== "approvals.list" && n !== "approvals.revise" && /^approvals?\.|approv(e|als?)\.(decide|approve|reject|execute|run)|self_approve/.test(n))).toEqual([])
    expect(caps.filter((c) => c.approvalPolicy && c.approvalPolicy.tags.includes("privilege") && c.approvalPolicy.class !== "prohibited_ai" && c.approvalPolicy.class !== "human_only")).toEqual([])
  })

  it("a machine is refused every human_only and prohibited_ai capability, and the class floor alone is enough (people and approved runs are unaffected)", () => {
    for (const c of writes.filter((x) => REACH[x.approvalPolicy!.class] === 2)) {
      for (const type of ["api_client", "device", "system"] as const) {
        expect(approvalClassDenial(c, { type }, false)).not.toBeNull()
        expect(approvalClassDenial(c, { type }, true)).toBeNull()
      }
      expect(approvalClassDenial(c, { type: "user" }, false)).toBeNull()
    }
    for (const c of writes.filter((x) => REACH[x.approvalPolicy!.class] < 2)) for (const type of ["api_client", "device", "system", "user"] as const) expect(approvalClassDenial(c, { type }, false)).toBeNull()
  })

  /** Refused by the pipeline's older checks too (humanOnly, platformOnly, a people permission); these are the only classes with a second barrier. */
  it("every human_only or prohibited_ai capability is also refused by an older, independent rule, except the one listed change", () => {
    expectNone(problems(writes.filter((c) => REACH[c.approvalPolicy!.class] === 2), (c) => (legacyReach(c) === 2 || c.name === "domains.add" ? null : "refused only by the class floor")))
  })

  it("a fully granted credential is never listed a prohibited_ai capability; the only listed human_only ones are published-baseline or the role-floor case", () => {
    const LISTED_ALTHOUGH_REFUSED = new Set(["customers.notes.update", "domains.add"]) // baseline compatibility (merchant-only.ts) and the listed change (U4)
    expectNone(problems(writes.filter((c) => REACH[c.approvalPolicy!.class] === 2), (c) => {
      if (!usableBy(fullyGranted, c)) return null
      return LISTED_ALTHOUGH_REFUSED.has(c.name) ? null : `listed as usable to a fully granted credential although class ${c.approvalPolicy!.class}`
    }))
  })

  it("every human_only or prohibited_ai capability has no machine path declared (no machineAccess, humanApproval or part gate)", () => {
    expectNone(problems(writes.filter((c) => REACH[c.approvalPolicy!.class] === 2), (c) => (c.machineAccess || c.apiClientApproval ? "declares a machine path" : null)))
  })
})

describe("U9 and U10 approval rows and approved execution have one origin each", () => {
  const SRC = path.resolve(__dirname, "..")
  const sourcesUnder = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? (e.name === "__tests__" ? [] : sourcesUnder(path.join(dir, e.name))) : e.name.endsWith(".ts") ? [path.join(dir, e.name)] : []))
  const backendSrc = path.resolve(__dirname, "../../..")
  const files = sourcesUnder(backendSrc)

  it("createApprovalRequests( is called only from the pipeline, marketplace participation and the native-AI run start", () => {
    const callers = files.filter((f) => /\.createApprovalRequests\(/.test(fs.readFileSync(f, "utf8"))).map((f) => path.relative(backendSrc, f)).sort()
    expect(callers).toEqual(["lib/foulad/native-ai/run-assignment.ts", "lib/foulad/participation.ts", "lib/foulad/pipeline.ts"])
  })

  it("approvedExecution is set only inside the pipeline (decideApproval); InvokeRequest has no such field", () => {
    const setters = files.filter((f) => /approvedExecution\s*:\s*\{/.test(fs.readFileSync(f, "utf8"))).map((f) => path.relative(backendSrc, f)).sort()
    expect(setters).toEqual(["lib/foulad/pipeline.ts"])
    const pipeline = fs.readFileSync(path.join(SRC, "pipeline.ts"), "utf8")
    const req = pipeline.slice(pipeline.indexOf("export type InvokeRequest"), pipeline.indexOf("export type InvokeResult"))
    expect(req).not.toMatch(/approved/i)
    // the only caller that passes it: decideApproval
    expect((pipeline.match(/approvedExecution: \{ approvalId/g) ?? []).length).toBe(1)
  })

  it("the pipeline decides propose or execute in one place: it reads no approval flag itself", () => {
    const pipeline = fs.readFileSync(path.join(SRC, "pipeline.ts"), "utf8")
    const invokeBody = pipeline.slice(pipeline.indexOf("export async function invoke("), pipeline.indexOf("function summarize("))
    expect(invokeBody).not.toMatch(/\.(humanApproval|apiClientApproval)\b/)
    expect(invokeBody).not.toMatch(/action === "sensitive"/)
    expect((invokeBody.match(/resolveApprovalDecision\(/g) ?? []).length).toBe(1)
  })
})

describe("U12 only a person decides an approval", () => {
  const apr = { id: "apr_1", tenant_id: "ten_a", status: "pending", capability: "promotions.delete", input: {}, requested_by_type: "api_client", requested_by_id: "apic_1", vendor_id: null, expires_at: new Date(Date.now() + 3600_000) }
  const container = () => {
    const gov = { listApprovalRequests: jest.fn(async () => [apr]), updateApprovalRequests: jest.fn(), createAuditLogs: jest.fn(async () => ({ id: "aud" })), listIdempotencyRecords: jest.fn(async () => []) }
    const tenants = { listTenants: jest.fn(async () => [{ id: "ten_a", handle: "shop", status: "active", settings: {} }]), retrieveTenant: jest.fn(async () => ({ id: "ten_a", settings: {} })) }
    return { c: { resolve: (k: string) => (({ [TENANT_MODULE]: tenants, [AGENT_GOVERNANCE_MODULE]: gov, logger: { error: () => undefined } } as any)[k]) }, gov }
  }
  const machine = (type: Actor["type"]): Actor => ({ type, id: `${type}_1`, scopes: "*", platformAdmin: false, memberships: { ten_a: "owner" } })

  it.each(["api_client", "device", "system"] as const)("a %s with an owner seat cannot approve, reject or request changes: forbidden, nothing executed or updated", async (type) => {
    for (const decision of ["approve", "reject", "request_changes"] as const) {
      const w = container()
      await expect(decideApproval(w.c, machine(type), "apr_1", decision)).rejects.toMatchObject({ code: "forbidden" })
      expect(w.gov.updateApprovalRequests).not.toHaveBeenCalled()
    }
  })

  it("an administrator acting as the business cannot decide either", async () => {
    const w = container()
    const acting = { ...machine("user"), actingAs: { grantId: "g", tenantId: "ten_a" } } as unknown as Actor
    await expect(decideApproval(w.c, acting, "apr_1", "approve")).rejects.toMatchObject({ code: "forbidden" })
    expect(w.gov.updateApprovalRequests).not.toHaveBeenCalled()
  })
})

describe("U14 the resolver only raises: strictest wins, never weaker than the legacy flags", () => {
  const ctx = { container: {}, actor: {}, tenantId: "ten_a", vendorId: null, channel: "mcp", requestId: "r" } as any
  const TYPES = ["api_client", "device", "system", "user"] as const
  /** The legacy decision, written out independently of the resolver. */
  const legacy = async (c: Capability<any>, type: Actor["type"]) => c.action === "sensitive" || (!!c.humanApproval && type !== "user") || (type !== "user" && !!c.apiClientApproval && (await c.apiClientApproval.when(ctx, {})))

  it.each([true, false])("for every capability and actor, part gate %s: whatever the legacy flags gate stays gated (or refused), people keep legacy behaviour, a class floor only adds", async (gate) => {
    const spies = writes.filter((c) => c.apiClientApproval).map((c) => jest.spyOn(c.apiClientApproval!, "when").mockResolvedValue(gate))
    try {
      const bad: string[] = []
      for (const c of writes) for (const type of TYPES) {
        const d = await resolveApprovalDecision({ cap: c, actor: { type }, ctx, input: {}, approved: false })
        const l = await legacy(c, type)
        if (type === "user") { if (d.mode === "deny" || (d.mode === "propose") !== (c.action === "sensitive")) bad.push(`${c.name}/user: ${d.mode} (people must keep legacy behaviour)`) ; continue }
        if (l && d.mode === "execute") bad.push(`${c.name}/${type}: legacy gates it but the resolver executes`)
        if (!l && d.mode === "execute" && REACH[c.approvalPolicy!.class] > 0) bad.push(`${c.name}/${type}: class ${c.approvalPolicy!.class} but the resolver executes`)
        if (d.mode === "deny" && REACH[c.approvalPolicy!.class] !== 2) bad.push(`${c.name}/${type}: denied but class ${c.approvalPolicy!.class}`)
        if (REACH[c.approvalPolicy!.class] === 2 && d.mode !== "deny") bad.push(`${c.name}/${type}: never-for-machines but ${d.mode}`)
        if (c.approvalPolicy!.class === "approval" && d.mode === "execute") bad.push(`${c.name}/${type}: class approval but executes`)
      }
      expectNone(bad)
    } finally {
      spies.forEach((s) => s.mockRestore())
    }
  })

  it("an approved execution (the approver's run) is never gated again, for any class", async () => {
    for (const c of writes) expect((await resolveApprovalDecision({ cap: c, actor: { type: "user" }, ctx, input: {}, approved: true })).mode).toBe("execute")
  })

  it("the part gate runs lazily: never for a person, never when something stricter already decided", async () => {
    const partGated = writes.filter((c) => c.apiClientApproval && c.action !== "sensitive" && !c.humanApproval && c.approvalPolicy!.class === "direct")
    expect(partGated.length).toBeGreaterThan(5)
    for (const c of partGated) {
      const when = jest.spyOn(c.apiClientApproval!, "when").mockResolvedValue(false)
      await resolveApprovalDecision({ cap: c, actor: { type: "user" }, ctx, input: {}, approved: false })
      await resolveApprovalDecision({ cap: c, actor: { type: "api_client" }, ctx, input: {}, approved: true })
      expect(when).not.toHaveBeenCalled()
      await resolveApprovalDecision({ cap: c, actor: { type: "api_client" }, ctx, input: {}, approved: false })
      expect(when).toHaveBeenCalledTimes(1)
      when.mockRestore()
    }
    for (const n of ["campaigns.cancel", "finance.quotations.send"]) {
      const c = getCapability(n)!
      const when = jest.spyOn(c.apiClientApproval!, "when")
      expect((await resolveApprovalDecision({ cap: c, actor: { type: "api_client" }, ctx, input: {}, approved: false })).mode).toBe("propose")
      expect(when).not.toHaveBeenCalled() // the declared class already decided
      when.mockRestore()
    }
  })
})

describe("U15 the coverage classes come from the policy", () => {
  const asst = accessActor("assistant")
  it("a capability declared approval is never classified direct for an assistant, and one declared direct is never an approval", () => {
    expectNone(problems(writes, (c) => {
      const k = classifyCapability(asst, c, DOC_ENV).class
      const declared = c.approvalPolicy!.class
      if (declared === "approval" && k === "direct") return "declared approval but classified direct (finding F11)"
      if (declared === "direct" && k === "approval") return "declared direct but classified approval"
      return null
    }))
    expect(machineApprovalClass(getCapability("campaigns.cancel")!)).toBe("approval")
    expect(classifyCapability(asst, getCapability("campaigns.cancel")!, DOC_ENV).class).toBe("approval")
  })
})

/** The pipeline, end to end on the real registry, with stubbed handlers: what changed and what must not have. */
describe("pipeline behaviour", () => {
  let n = 0
  const key = () => `policy-key-${++n}-abcdefgh`
  const handlers = new Map(caps.map((c) => [c.name, jest.spyOn(c, "handler").mockResolvedValue({ stubbed: true })]))
  beforeEach(() => handlers.forEach((h) => h.mockClear()))
  function world(client?: any) {
    const audits: any[] = []
    const gov = {
      createAuditLogs: jest.fn(async (r: any) => { audits.push(r); return { id: `aud_${audits.length}`, ...r } }),
      listIdempotencyRecords: jest.fn(async () => []),
      createIdempotencyRecords: jest.fn(async (r: any) => r),
      createApprovalRequests: jest.fn(async (r: any) => ({ id: "apr_1", ...r })),
    }
    const tenants = {
      listTenants: async () => [{ id: "ten_a", handle: "shop", status: "active", settings: {} }],
      retrieveTenant: async (id: string) => ({ id, settings: {} }),
      listApiClients: async () => (client ? [client] : []),
      updateApiClients: async () => undefined,
      listTenantMembers: async () => [],
    }
    const business = { ...NO_PLANS, listPlans: async () => [], listEntitlementOverrides: async () => [] }
    const c = { resolve: (k: string) => (({ [TENANT_MODULE]: tenants, [AGENT_GOVERNANCE_MODULE]: gov, foulad_business: business, [Modules.EVENT_BUS]: { emit: async () => undefined }, logger: { error: () => undefined, info: () => undefined } } as any)[k]) }
    return { c, gov, audits }
  }
  const machine = (type: "api_client" | "device" | "system", scopes: Scope[] | "*", role: Role = "owner"): Actor => ({ type, id: `${type}_${++n}`, scopes, platformAdmin: false, memberships: { ten_a: role } })
  const person = (role: Role): Actor => ({ type: "user", id: `user_${++n}`, scopes: "*", platformAdmin: false, memberships: { ten_a: role } })
  const call = (c: any, actor: Actor, name: string, extra: Record<string, any> = {}) => invoke(c, actor, { capability: name, tenant: "ten_a", input: {}, idempotency_key: key(), ...extra }, { channel: "mcp" })

  it("domains.add (the one listed stricter row): a machine with every scope and an owner seat is refused by the class floor, a person is not", async () => {
    for (const type of ["api_client", "device", "system"] as const) {
      const w = world()
      const res: any = await call(w.c, machine(type, "*"), "domains.add", { input: { hostname: "shop.example.com" } })
      expect(res.ok).toBe(false)
      expect(res.error.code).toBe("forbidden")
      expect(res.error.details?.reason).toBe("human_only")
      expect(handlers.get("domains.add")).not.toHaveBeenCalled()
      expect(w.gov.createApprovalRequests).not.toHaveBeenCalled()
      expect(w.gov.createIdempotencyRecords).not.toHaveBeenCalled()
    }
    const w = world()
    const ok: any = await call(w.c, person("owner"), "domains.add", { input: { hostname: "shop.example.com" } })
    expect(ok.status).toBe("success")
    expect(handlers.get("domains.add")).toHaveBeenCalledTimes(1)
  })

  it("dry run is refused the same way (a refused class never previews either)", async () => {
    const w = world()
    const res: any = await call(w.c, machine("api_client", "*"), "domains.add", { input: { hostname: "shop.example.com" }, dry_run: true })
    expect(res.ok).toBe(false)
    expect(res.error.details?.reason).toBe("human_only")
  })

  it("rows that were already refused keep their own, older refusal (the floor never changes a reason)", async () => {
    for (const name of ["team.members.set_role", "orders.returns.confirm_receipt", "customers.notes.update", "support.drafts.send", "subscription.cancel"]) {
      const w = world()
      const res: any = await call(w.c, machine("api_client", "*", "manager"), name)
      expect(res.ok).toBe(false)
      expect(res.error.details?.reason).not.toBe("ai_prohibited")
      expect(handlers.get(name)).not.toHaveBeenCalled()
      expect(w.gov.createApprovalRequests).not.toHaveBeenCalled()
    }
  })

  it("an always-gated capability (campaigns.cancel) is an approval request for a machine and a direct call for a person, as before", async () => {
    jest.spyOn(getCapability("campaigns.cancel")!, "preview").mockResolvedValue({ would_become: "cancelled" })
    const w = world()
    const res: any = await call(w.c, machine("api_client", "*", "manager"), "campaigns.cancel", { input: { id: "camp_1", reason: "no longer needed" } })
    expect(res.error).toBeUndefined()
    expect(res.status).toBe("pending_approval")
    expect(res.data.message).toMatch(/manager or owner role must approve/) // not the humanApproval text
    expect(handlers.get("campaigns.cancel")).not.toHaveBeenCalled()
    expect(w.gov.createApprovalRequests).toHaveBeenCalledTimes(1)
    const w2 = world()
    const direct: any = await call(w2.c, person("manager"), "campaigns.cancel", { input: { id: "camp_1", reason: "no longer needed" } })
    expect(direct.status).toBe("success")
    expect(w2.gov.createApprovalRequests).not.toHaveBeenCalled()
  })

  it("a humanApproval capability keeps its own proposal text, and a sensitive one is an approval request for people too", async () => {
    const w = world()
    const hm = writes.find((c) => c.humanApproval && !c.permission && c.scope.endsWith(":write") && !c.humanOnly && !c.platformOnly && !c.feature && c.approvalPolicy!.class === "approval")!
    const res: any = await call(w.c, machine("api_client", "*", "owner"), hm.name)
    expect(["pending_approval", "error"]).toContain(res.status)
    if (res.status === "pending_approval") expect(res.data.message).toMatch(/^Proposed only/)
    const sens = writes.find((c) => c.action === "sensitive" && !c.permission && c.scope.endsWith(":write") && !c.humanOnly && !c.platformOnly && !c.feature && c.name !== "accounting.release_held")
    if (sens) {
      const w2 = world()
      const r2: any = await call(w2.c, person("owner"), sens.name)
      expect(["pending_approval", "error"]).toContain(r2.status)
      expect(handlers.get(sens.name)).not.toHaveBeenCalled()
    }
  })

  it("the part gate is evaluated once for a write-scoped call and not at all for a dry run", async () => {
    const c = getCapability("calendar.preferences.set")!
    const when = jest.spyOn(c.apiClientApproval!, "when").mockResolvedValue(false)
    const w = world()
    const ok: any = await call(w.c, machine("api_client", ["storefront:write"] as Scope[], "manager"), "calendar.preferences.set", { input: { max_discount_pct: 10 } })
    expect(ok.error).toBeUndefined()
    expect(when).toHaveBeenCalledTimes(1)
    when.mockClear()
    await call(w.c, machine("api_client", ["storefront:write"] as Scope[], "manager"), "calendar.preferences.set", { input: { max_discount_pct: 10 }, dry_run: true })
    expect(when).not.toHaveBeenCalled()
    when.mockRestore()
  })
})
