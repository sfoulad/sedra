jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
import crypto from "crypto"
import fs from "fs"
import path from "path"
import "../capabilities"
import { describeCapability, listCapabilities, isCapabilityEnabled, resolveInputAliases } from "../registry"
import { DOC_ENV, accessActor } from "../mcp-coverage-doc"
import { GATEWAY_META_TOOLS, classifyCapability, reconcile, toolNameOf } from "../mcp-reconcile"
import { LISTED_THOUGH_REFUSED } from "../merchant-only"
import { moduleOfCapability } from "../business-modules"
import { ACCESS, type Access } from "../ai-connections"
import { presetScopes } from "../ai-authorization"

/**
 * MCP acceptance profiles: registry snapshot and coverage gate (foulad/docs/mcp-acceptance-profiles.md).
 *
 * The acceptance tooling under foulad/tools/e2e/mcp-profiles is plain Node and cannot import the TypeScript registry. This
 * spec writes the registry facts it needs to registry-snapshot.json (UPDATE_MCP_ACCEPTANCE=1) and fails when the committed
 * snapshot differs from the registry, the same pattern as the MCP tool catalog. The snapshot's registry_version is a
 * content hash of those facts: it is what a tools/list dump is compared with to explain capability-count differences.
 *
 * The coverage gate then checks the catalogue (catalogue.json, generated from the snapshot by build-catalogue.mjs):
 *  1. every write capability of the registry (action write or sensitive, not platform-only) has scenarios in every
 *     mandatory family, so a new write capability fails the build until the catalogue is regenerated;
 *  2. declarations: while no capability carries a permission class, approval policy or data exposure declaration the gate
 *     reports "declarations pending" and passes; as soon as ONE capability carries any of them, EVERY non-platform
 *     capability must carry all three (a new merchant capability cannot skip them).
 * Nothing here calls a network, a model or a provider.
 */
const FOULAD = path.resolve(__dirname, "../../../../../..")
const DIR = path.join(FOULAD, "tools/e2e/mcp-profiles")
const SNAPSHOT = path.join(DIR, "registry-snapshot.json")
const CATALOGUE = path.join(DIR, "catalogue.json")
const SCHEMAS = path.join(DIR, "input-schemas.json")

/**
 * The declaration fields the other workstreams are adding to the registry (branch fix/capability-scope-enforcement and the
 * approval-policy work). The names are candidates: they are read from the capability if present, and recorded in the
 * snapshot as null otherwise. Change them HERE only when the registry's final names are known.
 */
const DECLARATION_FIELDS = { permission_class: "permissionClass", approval_policy: "approvalPolicy", data_exposure: "dataExposure" } as const

const ACCESSES = Object.keys(ACCESS) as Access[]
const isWrite = (c: { action: string; platform_only?: boolean }) => c.action !== "read" && !c.platform_only

function approvalClass(c: any): string {
  if (c.platformOnly) return "platform_only"
  if (c.humanOnly) return "human_only"
  if (c.humanApproval) return "proposal"
  if (c.action === "sensitive") return "approval"
  if (c.apiClientApproval) return "part_gated"
  return c.action === "read" ? "read" : "direct"
}

function arrayLimits(schema: any): Record<string, { max: number | null; item_required: string[] }> {
  const out: Record<string, { max: number | null; item_required: string[] }> = {}
  for (const [k, v] of Object.entries<any>(schema?.properties ?? {})) {
    if (v?.type === "array") out[k] = { max: typeof v.maxItems === "number" ? v.maxItems : null, item_required: v.items?.required ?? [] }
  }
  return out
}

function buildSnapshot() {
  const caps = listCapabilities().slice().sort((a, b) => a.name.localeCompare(b.name))
  const byAccess = Object.fromEntries(ACCESSES.map((a) => {
    const actor = accessActor(a)
    const r = reconcile(actor, DOC_ENV)
    return [a, { role: ACCESS[a].role, scopes: [...presetScopes(a, DOC_ENV)].sort(), tools: r.tools.map((t) => t.tool).sort() }]
  }))
  const capabilities = caps.map((c) => {
    const d = describeCapability(c)
    const cls = Object.fromEntries(ACCESSES.map((a) => [a, classifyCapability(accessActor(a), c, DOC_ENV).class]))
    const decl = Object.fromEntries(Object.entries(DECLARATION_FIELDS).map(([k, field]) => [k, (c as any)[field] ?? null]))
    return {
      name: c.name,
      tool: toolNameOf(c.name),
      domain: c.name.split(".")[0],
      action: c.action,
      scope: c.scope,
      min_role: c.minRole,
      machine_min_role: c.machineMinRole ?? null,
      machine_access: !!c.machineAccess,
      permission: c.permission ?? null,
      tenant_scoped: c.tenantScoped,
      human_only: !!c.humanOnly,
      platform_only: !!c.platformOnly,
      human_approval: !!c.humanApproval,
      api_client_approval: c.apiClientApproval?.reason ?? null,
      approval_class: approvalClass(c),
      vendor_aware: !!c.vendorAware,
      feature: c.feature ?? null,
      feature_enabled_default: isCapabilityEnabled(c, DOC_ENV),
      plan_feature: c.planFeature ?? null,
      module: moduleOfCapability(c.name)?.id ?? null,
      returns_untrusted_content: !!c.returnsUntrustedContent,
      dry_run_preview: d.dry_run_preview,
      listed_though_refused: LISTED_THOUGH_REFUSED.has(c.name),
      ...(c.inputAliases ? { input_aliases: c.inputAliases } : {}),
      ...(c.gatewayInputs ? { gateway_inputs: c.gatewayInputs } : {}),
      input_required: ((d.input_schema as any)?.required ?? []).slice().sort(),
      input_properties: Object.fromEntries(Object.entries<any>((d.input_schema as any)?.properties ?? {}).map(([k, v]) => [k, v?.type ?? (v?.enum ? "enum" : v?.anyOf ? "anyOf" : "unknown")]).sort(([a], [b]) => String(a).localeCompare(String(b)))),
      array_limits: arrayLimits(d.input_schema),
      mcp_class: cls,
      declarations: decl,
    }
  })
  const registry_version = crypto.createHash("sha256").update(JSON.stringify(capabilities)).digest("hex").slice(0, 16)
  return {
    note: "Generated by apps/backend/src/lib/foulad/__tests__/mcp-acceptance-coverage.unit.spec.ts (UPDATE_MCP_ACCEPTANCE=1). Do not edit by hand. registry_version is a content hash of the capability facts below.",
    registry_version,
    declaration_fields: DECLARATION_FIELDS,
    gateway_meta_tools: [...GATEWAY_META_TOOLS],
    counts: { capabilities: capabilities.length, writes: capabilities.filter(isWrite).length },
    access_levels: byAccess,
    capabilities,
  }
}

const render = () => JSON.stringify(buildSnapshot(), null, 1) + "\n"
/** The registry's own JSON input schema of every write capability: build-catalogue.mjs derives and validates inputs from it. */
const renderSchemas = () => {
  const out: Record<string, unknown> = {}
  for (const c of listCapabilities() as any[]) if (c.action !== "read" && !c.platformOnly) out[c.name] = describeCapability(c).input_schema
  return JSON.stringify(out, null, 1) + "\n"
}

describe("MCP acceptance registry snapshot", () => {
  it("registry-snapshot.json equals the generator output (UPDATE_MCP_ACCEPTANCE=1 regenerates it)", () => {
    const out = render()
    if (process.env.UPDATE_MCP_ACCEPTANCE === "1") fs.writeFileSync(SNAPSHOT, out)
    expect(fs.readFileSync(SNAPSHOT, "utf8")).toBe(out)
  })

  it("input-schemas.json equals the registry's input schemas of the write capabilities", () => {
    const out = renderSchemas()
    if (process.env.UPDATE_MCP_ACCEPTANCE === "1") fs.writeFileSync(SCHEMAS, out)
    expect(fs.readFileSync(SCHEMAS, "utf8")).toBe(out)
  })

  it("lists, per access level, exactly the tools the MCP reconciliation exposes (gateway session tools included)", () => {
    const snap = buildSnapshot()
    for (const a of ACCESSES) {
      const r = reconcile(accessActor(a), DOC_ENV)
      expect(snap.access_levels[a].tools).toEqual(r.tools.map((t) => t.tool).sort())
      expect(snap.access_levels[a].tools).toEqual(expect.arrayContaining([...GATEWAY_META_TOOLS]))
    }
  })
})

describe("MCP acceptance coverage gate", () => {
  const snap = buildSnapshot()
  const writes = snap.capabilities.filter(isWrite)
  const cat = JSON.parse(fs.readFileSync(CATALOGUE, "utf8"))

  it("the catalogue was generated from this registry (same registry_version)", () => {
    expect({ catalogue_registry_version: cat.registry_version }).toEqual({ catalogue_registry_version: snap.registry_version })
  })

  it("every write capability appears in the catalogue in every mandatory family (the message lists what is missing)", () => {
    const required: string[] = cat.mandatory_families ?? []
    expect(required.length).toBeGreaterThan(0)
    const have = new Map<string, Set<string>>()
    for (const s of cat.scenarios) {
      if (!s.capability) continue
      if (!have.has(s.capability)) have.set(s.capability, new Set())
      have.get(s.capability)!.add(s.family)
    }
    const missing: string[] = []
    for (const c of writes) {
      const f = have.get(c.name)
      if (!f) { missing.push(`${c.name}: not in the catalogue at all`); continue }
      const lacking = required.filter((x) => !f.has(x))
      if (lacking.length) missing.push(`${c.name}: no scenario for ${lacking.join(", ")}`)
    }
    expect({ writes: writes.length, missing }).toEqual({ writes: writes.length, missing: [] })
  })

  it("every capability with a bounded array has a bulk_limit scenario", () => {
    const have = new Set(cat.scenarios.filter((s: any) => s.family === "bulk_limit").map((s: any) => s.capability))
    const missing = writes.filter((c) => Object.values(c.array_limits).some((l: any) => l.max !== null) && !have.has(c.name)).map((c) => c.name)
    expect(missing).toEqual([])
  })

  it("every scenario names a capability that exists and a profile the catalogue defines", () => {
    const names = new Set(snap.capabilities.map((c) => c.name))
    const profiles = new Set<string>(cat.profiles ?? [])
    const bad = cat.scenarios.filter((s: any) => (s.capability && !names.has(s.capability)) || (s.profile && !profiles.has(s.profile))).map((s: any) => s.id)
    expect(bad).toEqual([])
  })

  it("declarations: pending until the registry carries them, then mandatory for every non-platform capability", () => {
    const nonPlatform = snap.capabilities.filter((c) => !c.platform_only)
    const any = nonPlatform.some((c) => Object.values(c.declarations).some((v) => v !== null))
    if (!any) {
      // eslint-disable-next-line no-console
      console.warn("[mcp-acceptance] declarations pending: no capability declares a permission class, approval policy or data exposure yet; the catalogue carries `policy: TBD-from-registry`.")
      return
    }
    const lacking = nonPlatform.flatMap((c) => Object.entries(c.declarations).filter(([, v]) => v === null).map(([k]) => `${c.name}: ${k}`))
    expect(lacking).toEqual([])
  })
})

describe("MCP acceptance catalogue inputs", () => {
  const ULID = "01ARZ3NDEKTSV4RRFFQ69G5FAV"
  const idFor = (k: string): string =>
    /^own\.slot_starts/.test(k) ? "2027-01-24T10:00:00.000Z"
    : /^own\.booking_location_id/.test(k) ? `bloc_${ULID}`
    : /^own\.booking_/.test(k) ? `bkg_${ULID}`
    : /^own\.staff_id/.test(k) ? `bstf_${ULID}`
    : /^own\.exception_id/.test(k) ? `bexc_${ULID}`
    : /^own\.service_id/.test(k) ? `bsvc_${ULID}`
    : /^own\.quotation_id/.test(k) ? "quo_0123456789abcdef0123"
    : "dummy_0123456789ab"
  const dummy = (s: string) => s.replace(/\{\{([^}]+)\}\}/g, (_m, k: string) => (k === "run" ? "abc12345" : k === "RUN" ? "ABC12345" : k === "today" ? "2026-12-25" : k === "in30" ? "2027-01-24" : idFor(k)))
  const subst = (v: any): any => {
    if (typeof v === "string") return dummy(v)
    if (Array.isArray(v)) return v.map(subst)
    if (v && typeof v === "object") {
      if (v.$pad) return Array.from({ length: v.$pad.count }, (_x, i) => (typeof v.$pad.item === "string" ? `${dummy(v.$pad.item)}-${i}` : subst(v.$pad.item)))
      return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, subst(x)]))
    }
    return v
  }
  const caps = new Map((listCapabilities() as any[]).map((c) => [c.name, c]))
  const VALID = new Set(["allowed", "approval_created", "dry_run", "idempotent_replay", "conflict"])

  it("every authored call validates against the capability's own zod schema; every bulk call is refused for size only", () => {
    const cat = JSON.parse(fs.readFileSync(CATALOGUE, "utf8"))
    const bad: string[] = []
    let checked = 0
    for (const s of cat.scenarios) {
      if (!caps.has(s.capability) || s.status !== "ready") continue
      for (const st of s.steps ?? []) {
        const cap = caps.get(st.capability ?? s.capability)
        if (st.kind !== "tool" || !cap) continue
        const outcome = st.expect?.outcome ?? "allowed"
        // A tool step carries the names the tool offers (an alias for a key the gateway keeps for itself); Core renames them back.
        const r = cap.input.safeParse(resolveInputAliases(cap, subst(st.input ?? {})).input)
        if (s.family === "bulk_limit" && outcome === "invalid_input") {
          const tooBig = !r.success && r.error.issues.some((i: any) => i.code === "too_big" && i.path[0] === s.bulk?.property)
          if (!tooBig) bad.push(`${s.id}: the padded ${s.bulk?.property} is not refused for size`)
          checked++
        } else if (VALID.has(outcome)) {
          checked++
          if (!r.success) bad.push(`${s.id}: ${JSON.stringify(r.error.issues.slice(0, 2).map((i: any) => `${i.path.join(".")}: ${i.message}`))}`)
        }
      }
    }
    expect(bad).toEqual([])
    expect(checked).toBeGreaterThan(300)
  })
})
