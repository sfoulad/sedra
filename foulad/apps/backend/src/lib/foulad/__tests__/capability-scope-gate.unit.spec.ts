jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
import path from "path"
import "../capabilities"
import { describeCapability, listCapabilities, type Capability } from "../registry"
import { ALL_SCOPES, GRANTABLE_SCOPES, PEOPLE_ONLY_SCOPES, READ_ONLY_SCOPES, ROLE_RANK, type Actor, type Scope } from "../authz"
import { PERMISSIONS } from "../permissions"
import { usableBy } from "../merchant-only"
import { actAsBlocksCapability } from "../act-as-audit"
import { PROPOSE_SCOPE, declarationProblem, mayPropose, scopeClassOf, scopeVerdict } from "../scope-policy"

// Loaded by path at run time (not an import) so the backend tsc project does not compile the gateway's sources.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { toMcpTool } = require(path.join(__dirname, "../../../../../mcp-gateway/src/tools.ts")) as any

/**
 * Registry consistency gate (docs/capability-scopes.md). Runs in CI as a unit test over every registered capability
 * and fails with the capability name and the mismatch. It checks internal consistency and that scope, permission and
 * role are not weaker than the action type. It does NOT decide which capabilities need approval (another workstream
 * classifies those); it only verifies the approval metadata that exists is consistent with the rest of the declaration.
 */
const caps = listCapabilities()
const problems = (check: (c: Capability<any>) => string | null) => caps.map((c) => { const p = check(c); return p ? `${c.name}: ${p}` : null }).filter(Boolean) as string[]
const expectNone = (list: string[]) => expect(list.join("\n")).toBe("")

const actorWith = (scopes: Scope[]): Actor => ({ type: "api_client", id: "apic_gate", scopes, platformAdmin: false, memberships: { ten_a: "owner" } })

/**
 * Known, documented gaps the gate tolerates today. A ratchet: an entry that no longer fails must be removed (the test
 * says so), and nothing may be added without an owner decision recorded in the PR.
 */
const ROLE_ABOVE_PERMISSION_DEFAULT: Record<string, string> = {
  "finance.bank.allocation.reverse": "reversing a bank allocation needs the owner by default (permissions.ts banking.reconcile description); a per-person grant cannot lower it",
}
/**
 * Financial writes (as act-as-audit.ts defines them) that an AI connection can still run directly today. Documented rows of
 * docs/mcp-coverage.md; whether they must become proposals belongs to the approval classification workstream, not to this gate.
 */
const DIRECT_FINANCIAL_FOR_AI: Record<string, string> = {
  "orders.create": "manual orders are a direct write for assistants (machine role floor applies)",
  "finance.quotations.save": "quotation drafts are a direct write (machine role floor operator); sending and converting are approvals",
  "finance.quotations.lost": "recording a lost quotation is a direct write (machine role floor operator)",
}
const KNOWN_GAPS: Record<string, string> = {
  "customers.notes.update": "uses the general customers.manage permission; dedicated customers.notes.read / customers.notes.write keys are a follow-up (permission_overrides migration)",
}

describe("capability registry consistency gate", () => {
  it("the registry is not empty and every capability name is unique and dotted", () => {
    expect(caps.length).toBeGreaterThan(300)
    expect(new Set(caps.map((c) => c.name)).size).toBe(caps.length)
    expectNone(problems((c) => (/^[a-z0-9_]+(\.[a-z0-9_]+)+$/.test(c.name) ? null : "name is not a dotted lowercase name")))
  })

  it("scope: declared action type agrees with the declared scope class (read = :read; write and sensitive = :write, :create or payments:sensitive)", () => {
    expectNone(problems((c) => declarationProblem(c)))
  })

  it("no capability that is not a read declares a read scope, so a read-only connection can never reach it", () => {
    expectNone(problems((c) => (c.action !== "read" && scopeClassOf(c.scope) === "read" ? `${c.action} capability needs only read scope ${c.scope}` : null)))
  })

  it("scope: every declared scope is a known scope and has exactly one class", () => {
    for (const s of ALL_SCOPES) expect(scopeClassOf(s)).not.toBeNull()
    expectNone(problems((c) => ((ALL_SCOPES as readonly string[]).includes(c.scope) ? null : `unknown scope ${c.scope}`)))
  })

  it("permission: every permission key exists in the permission catalogue", () => {
    expectNone(problems((c) => (c.permission && !(c.permission in PERMISSIONS) ? `permission key "${c.permission}" is not in permissions.ts PERMISSIONS` : null)))
  })

  it("role: the minimum role is a real role and a permission is never weaker than the role floor", () => {
    expectNone(problems((c) => {
      if (!(c.minRole in ROLE_RANK)) return `unknown minRole ${c.minRole}`
      if (c.machineMinRole && !(c.machineMinRole in ROLE_RANK)) return `unknown machineMinRole ${c.machineMinRole}`
      if (c.machineMinRole && !c.machineAccess) return "machineMinRole without machineAccess has no effect"
      return null
    }))
  })

  it("role: a capability's minimum role is not stricter than its permission's default role (the default holder can pass both checks)", () => {
    expectNone(problems((c) => {
      if (!c.permission || !(c.permission in PERMISSIONS) || c.name in KNOWN_GAPS || c.name in ROLE_ABOVE_PERMISSION_DEFAULT) return null
      const def = PERMISSIONS[c.permission as keyof typeof PERMISSIONS].default_min_role
      return ROLE_RANK[c.minRole] > ROLE_RANK[def] ? `minRole ${c.minRole} is above the default role ${def} of permission ${c.permission}, so the permission default can never apply` : null
    }))
    for (const name of Object.keys(ROLE_ABOVE_PERMISSION_DEFAULT)) {
      const c = caps.find((x) => x.name === name)!
      expect(c.permission && ROLE_RANK[c.minRole] > ROLE_RANK[PERMISSIONS[c.permission as keyof typeof PERMISSIONS].default_min_role]).toBe(true) // fixed: remove the entry
    }
  })

  it("role: a write that people can run directly without any permission is not open to a viewer (a viewer role is read-only)", () => {
    expectNone(problems((c) => {
      if (c.action === "read" || c.platformOnly || c.name in KNOWN_GAPS) return null
      const peopleOnlyOrGated = c.humanOnly || !!c.permission || c.minRole !== "viewer"
      return peopleOnlyOrGated ? null : `${c.action} capability is open to the viewer role with no permission`
    }).filter((p) => !WRITES_OPEN_TO_VIEWER.has(p.split(":")[0])))
  })

  it("approval metadata is consistent: only on non-reads, with a reason, and sensitive scopes always need approval", () => {
    expectNone(problems((c) => {
      if (c.action === "read" && (c.humanApproval || c.apiClientApproval)) return "read capability carries approval metadata"
      if (c.apiClientApproval && !c.apiClientApproval.reason) return "apiClientApproval without a reason"
      if (c.scope === "payments:sensitive" && !(c.action === "sensitive" || c.humanApproval)) return "payments:sensitive scope without an approval requirement"
      if (c.action === "sensitive" && scopeClassOf(c.scope) === "read") return "sensitive capability declares a read scope"
      return null
    }))
  })

  it("MCP annotations agree with the action type (readOnlyHint only for reads; approval-gated writes are destructive)", () => {
    expectNone(problems((c) => {
      const d: any = { ...describeCapability(c), usable: true }
      const a = toMcpTool(d).annotations
      if (a.readOnlyHint !== (c.action === "read")) return `readOnlyHint=${a.readOnlyHint} but action=${c.action}`
      if (c.action === "read" && a.destructiveHint) return "a read is annotated destructive"
      if (c.action === "sensitive" && !a.destructiveHint) return "a sensitive action is not annotated destructive"
      if ((d.requires_approval || d.assistant_approval) && c.action !== "read" && !a.destructiveHint) return "an approval-gated write is not annotated destructive"
      if (c.action === "read" && a.idempotentHint !== true && a.idempotentHint !== false) return "idempotentHint is not a boolean"
      return null
    }))
  })

  it("a read-only connection (every :read scope) can neither list nor run any capability that is not a read", () => {
    const readOnly = actorWith([...READ_ONLY_SCOPES])
    expectNone(problems((c) => {
      if (c.action === "read") return null
      const reasons: string[] = []
      for (const mode of ["direct", "propose", "any"] as const) if (scopeVerdict(readOnly, c, mode).ok) reasons.push(`scope check passes in mode ${mode}`)
      if (usableBy(readOnly, c)) reasons.push("is listed as usable")
      return reasons.length ? `reachable with read scopes only: ${reasons.join("; ")}` : null
    }))
  })

  it("a connection holding exactly one read scope per domain still cannot reach a write of that domain", () => {
    for (const rs of READ_ONLY_SCOPES) {
      const a = actorWith([rs])
      expectNone(problems((c) => (c.action !== "read" && scopeVerdict(a, c, "any").ok ? `reachable with ${rs} alone` : null)))
    }
  })

  it("a propose-only connection (read scopes plus proposals:create) can only propose: never execute a write directly", () => {
    const proposer = actorWith([...READ_ONLY_SCOPES, PROPOSE_SCOPE])
    expectNone(problems((c) => {
      if (c.action === "read") return null
      if (scopeVerdict(proposer, c, "direct").ok && c.scope !== PROPOSE_SCOPE) return "a propose-only connection may execute it directly"
      if (c.scope === "payments:sensitive" && scopeVerdict(proposer, c, "propose").ok) return "propose scope reaches a payments:sensitive capability"
      if (scopeVerdict(proposer, c, "propose").ok && !mayPropose(c) && c.scope !== PROPOSE_SCOPE) return "may propose but the capability never produces an approval request"
      return null
    }))
  })

  it("approve is a person's decision: no approve scope exists, none is grantable, and no capability decides approvals", () => {
    expect((ALL_SCOPES as readonly string[]).filter((s) => /approv|decide/.test(s))).toEqual([])
    expect(caps.map((c) => c.name).filter((n) => /^approvals\.(decide|approve|reject|execute)/.test(n))).toEqual([])
    for (const s of PEOPLE_ONLY_SCOPES) expect((GRANTABLE_SCOPES as readonly string[]).includes(s)).toBe(false)
    expect((GRANTABLE_SCOPES as readonly string[]).includes("payments:sensitive")).toBe(true) // grantable in principle, never in an assistant preset
  })

  it("a capability that declares a people-only scope is unreachable by any credential (credentials are never granted that scope)", () => {
    const everything = actorWith([...GRANTABLE_SCOPES])
    expectNone(problems((c) => (PEOPLE_ONLY_SCOPES.includes(c.scope) && scopeVerdict(everything, c, "any").ok ? `declares people-only scope ${c.scope} but a fully granted credential passes its scope check` : null)))
  })

  it("AI cannot grant customer consent: a capability whose input mentions consent or terms is human-only or withdraw-only", () => {
    const re = /consent|opt_?in|terms_(accept|agree)|accepted?_terms|agreed?_to/i
    expectNone(problems((c) => {
      const mentions = propertyPaths(describeCapability(c).input_schema).filter((p) => re.test(p.split(".").pop()!))
      if (!mentions.length && !c.consentEffect) return null
      if (c.humanOnly) return null
      if (c.consentEffect !== "withdraw_only") return `input fields ${mentions.join(", ")} touch consent but the capability is neither humanOnly nor marked consentEffect: "withdraw_only"`
      const schema: any = describeCapability(c).input_schema
      const bad = mentions.filter((p) => { const node = nodeAt(schema, p); return !(node?.const === false || (Array.isArray(node?.enum) && node.enum.every((v: unknown) => v === false))) })
      return bad.length ? `withdraw_only but ${bad.join(", ")} accepts something other than false` : null
    }))
  })

  it("restricted financial operations are never executed by AI: payments, refunds and reversals are people-only, proposals or approval-gated", () => {
    // The financial writes are the ones the act-as guard already defines (act-as-audit.ts: money domains, denied permissions and
    // the extra list), plus the payments:sensitive scope and refund/reverse by name.
    const acting = { actingAs: { grantId: "g", tenantId: "t" } } as unknown as Actor
    const restricted = (c: Capability<any>) => c.action !== "read" && (actAsBlocksCapability(acting, "t", c) || c.name.startsWith("payments.") || c.scope === "payments:sensitive" || /(^|[._])(refund|reverse)([._]|$)/.test(c.name))
    expectNone(problems((c) => {
      if (!restricted(c)) return null
      const machineRefused = !!c.permission && !c.machineAccess && !c.humanApproval
      const never = c.humanOnly || c.platformOnly || machineRefused
      const gated = c.action === "sensitive" || !!c.humanApproval || !!c.apiClientApproval
      if (c.name in DIRECT_FINANCIAL_FOR_AI) return null
      return never || gated ? null : "restricted financial capability can be executed directly by an AI connection"
    }))
  })

  it("the direct-financial and role ratchets only shrink: each listed capability still has the mismatch it is listed for", () => {
    const acting = { actingAs: { grantId: "g", tenantId: "t" } } as unknown as Actor
    for (const name of Object.keys(DIRECT_FINANCIAL_FOR_AI)) {
      const c = caps.find((x) => x.name === name)!
      expect(c).toBeDefined()
      const never = c.humanOnly || c.platformOnly || (!!c.permission && !c.machineAccess && !c.humanApproval)
      expect(!never && c.action !== "sensitive" && !c.humanApproval && actAsBlocksCapability(acting, "t", c)).toBe(true) // fixed: remove the entry
    }
  })

  it("the known-gap list is a ratchet: an entry that is fixed must be removed", () => {
    for (const name of Object.keys(KNOWN_GAPS)) {
      const c = caps.find((x) => x.name === name)
      expect(c).toBeDefined()
      expect(c!.permission).toBe("customers.manage") // when this changes to the dedicated notes key, delete the entry and this assertion
    }
  })
})

function propertyPaths(schema: any, prefix = "", depth = 0): string[] {
  if (!schema || typeof schema !== "object" || depth > 6) return []
  const out: string[] = []
  for (const [k, v] of Object.entries<any>(schema.properties ?? {})) out.push(`${prefix}${k}`, ...propertyPaths(v, `${prefix}${k}.`, depth + 1))
  for (const key of ["items", "additionalProperties"]) if (schema[key] && typeof schema[key] === "object") out.push(...propertyPaths(schema[key], prefix, depth + 1))
  for (const key of ["anyOf", "oneOf", "allOf"]) for (const v of schema[key] ?? []) out.push(...propertyPaths(v, prefix, depth + 1))
  return out
}
function nodeAt(schema: any, path: string): any {
  let node = schema
  for (const part of path.split(".")) node = node?.properties?.[part] ?? node?.items?.properties?.[part] ?? (node?.anyOf ?? node?.oneOf ?? []).map((v: any) => v?.properties?.[part]).find(Boolean)
  return node
}

/** Writes that were already open to the viewer role with no permission before this gate; reviewed one by one, never extended. */
const WRITES_OPEN_TO_VIEWER = new Set<string>([
  // Propose class: answers a request for changes on the assistant's own proposal. It runs the original capability's own checks
  // (scope, role, permission) in propose mode and only ever creates an approval request.
  "approvals.revise",
])
