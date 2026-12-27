#!/usr/bin/env node
/**
 * Builds catalogue.json: the machine-readable acceptance catalogue, from the registry snapshot (registry-snapshot.json),
 * the profiles (profiles.json) and the hand-authored inputs (inputs.json). Deterministic: the unit test
 * catalogue.test.mjs and the backend coverage gate (mcp-acceptance-coverage.unit.spec.ts) fail when the committed file
 * differs from this output, so a new write capability cannot be forgotten.
 *
 *   node build-catalogue.mjs            # write catalogue.json
 *   node build-catalogue.mjs --check    # exit 1 when catalogue.json is stale
 *   node build-catalogue.mjs --stats    # per profile and per family counts, and the depth of each family
 *
 * Every scenario carries: id, family, profile, capability/tool, steps (the calls and harness actions), expected outcome,
 * EXPECTED DATABASE OUTCOME (checked by lib/verify.mjs straight against Postgres, never by the assistant's own claim),
 * expected audit record (actor type, capability, status), expected approval behaviour, and the policy fields
 * (`TBD-from-registry` until the registry declares them; the value is then copied from the snapshot).
 * status (authoring state): ready | blocked (a feature, provider, fixture or other work is missing: reason and unblock step) |
 * not_applicable (genuinely cannot apply: reason and the evidence that substitutes). There is no pending state: the builder
 * refuses to build when a capability has neither an authored input nor a blocker. `tiers` holds the baseline of each evidence
 * tier (offline, live, real client per assistant); results live in the run files and are never merged across tiers.
 */
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { DIR, expectedTools, loadProfiles, loadSnapshot, whyNotListed, connectionOf } from "./lib/expected-tools.mjs"
import { loadEntries } from "./lib/authored.mjs"

const TBD = "TBD-from-registry"
const FAMILIES = ["scope_denied", "role_or_permission_denied", "allowed", "cross_business", "session_expired", "session_revoked", "dry_run", "replay_same_key", "replay_conflict"]
const ALLOWED_ORDER = ["P2", "P3", "P4", "P5", "PA"]
const FINANCE_ORDER = ["P4", "PA", "P3", "P2", "P5"]
const FINANCE_DOMAINS = new Set(["payments", "finance", "accounting"])
/** Capabilities exercised in the curated real-client set (ChatGPT and Claude) in the families that make sense for a person to run. */
const REAL_CLIENT_CAPS = new Set(["catalog.products.create", "catalog.variants.update", "catalog.prices.bulk_update", "catalog.products.delete", "inventory.levels.set", "orders.note.update", "orders.cancel", "payments.record", "payments.confirm", "payments.refund_record", "payments.reverse", "finance.expenses.create", "finance.vat.close_period", "website.publish", "customers.contact.update", "bookings.hold", "promotions.create"])
const REAL_CLIENT_FAMILIES = new Set(["allowed", "scope_denied", "cross_business", "dry_run", "replay_same_key"])

const read = (f) => JSON.parse(fs.readFileSync(path.join(DIR, f), "utf8"))
const snapshot = loadSnapshot()
const { profiles } = loadProfiles()
const { entries: ENTRIES, problems: PROBLEMS } = loadEntries(snapshot)
const exclusions = read("owner-exclusions.json")
const EXCLUDED = new Map((exclusions.applied ?? []).map((e) => [e.capability, e]))
const toolOfCap = Object.fromEntries(snapshot.capabilities.map((c) => [c.name, c.tool]))
const conns = Object.fromEntries(Object.entries(profiles).map(([id, p]) => [id, connectionOf(p, snapshot)]))
const writes = snapshot.capabilities.filter((c) => c.action !== "read" && !c.platform_only)
const policyOf = (c) => ({
  permission_class: c.declarations.permission_class ?? TBD,
  approval_policy: c.declarations.approval_policy ?? TBD,
  data_exposure: c.declarations.data_exposure ?? TBD,
})
const listedFor = (pid, cap) => whyNotListed(cap, conns[pid]) === null
const whyFor = (pid, cap) => whyNotListed(cap, conns[pid])

/** Error codes Core and the gateway can answer with for a call the registry says is not offered (gateway: not_found for a tool outside the caller's catalogue). */
function denialCodes(why) {
  if (!why) return []
  switch (why.class) {
    case "missing_scope": case "people_permission": case "feature_disabled": return ["forbidden", "not_found"]
    case "role_too_low": return ["tenant_forbidden", "not_found"]
    case "human_only": return ["forbidden"]
    default: return ["not_found", "forbidden"]
  }
}

const NO_CHANGE = { mode: "no_change", businesses: ["own", "partner"], note: "the data fingerprint of the profile's business and of the partner business is identical before and after; audit and idempotency tables are excluded" }
const auditDenied = (cap) => ({ actor_type: "api_client", capability: cap.name, status: "denied", count: 1 })
const none = { actor_type: "api_client", status: "none", note: "refused before the capability pipeline (authentication): no audit row for the capability" }

const UNBLOCK = {
  feature_off: "the owner enables the feature (flag or integration) on a synthetic QA business; the scenario then runs unchanged",
  provider: "the owner runs it against a sandbox provider on a QA stack the owner approves; nothing real is used",
  fixture_seam: "the owner approves the missing fixture (a permanent QA business or a platform operation); no production code is added",
  waiting_pr: "the other pull request merges; regenerate the snapshot and catalogue",
}
const SUBSTITUTE = (s) => {
  const r = s.reason ?? ""
  const cap = s.capability
  if (s.owner_excluded) return "none: the owner excluded it"
  if (/^human_only/.test(r)) return `ACC-AL-PA-${cap}: the human-only denial of the same tool`
  if (/^people_permission/.test(r)) return `ACC-PP-P5-${cap} (the withdrawn permission through the app channel) and ACC-AL-PA-${cap}`
  if (/^missing_scope|^role_too_low/.test(r)) return `ACC-AL-PA-${cap}: the denial of the same tool`
  if (/^P5 holds/.test(r)) return `ACC-SD-P1-${cap} (scope denial) and ACC-AR-P5-${cap}`
  if (/^P1 holds/.test(r)) return `ACC-RD-P5-${cap} or ACC-AL-*-${cap}`
  if (/no different payload/.test(r)) return `ACC-RP-*-${cap}: same-key replay of the same call`
  return "see the reason"
}
const scenarios = []
const add = (s) => {
  const na = s.status === "not_applicable", bl = s.status === "blocked"
  const t = (ok) => (na ? "NOT_APPLICABLE" : bl && ok ? "BLOCKED" : "UNTESTED")
  s.applicability = na ? "not_applicable" : "applicable"
  if (na) { s.evidence_substitute = SUBSTITUTE(s); s.owner_run = false }
  s.tiers = { offline: na ? "NOT_APPLICABLE" : "UNTESTED", live: t(true), real_client: { required: !!s.real_client && !na, chatgpt: t(true), claude: t(true) } }
  scenarios.push(s)
}

function base(cap, family, profile, extra = {}) {
  const code = { scope_denied: "SD", role_or_permission_denied: "RD", allowed: "AL", cross_business: "XB", session_expired: "SE", session_revoked: "SR", dry_run: "DR", replay_same_key: "RP", replay_conflict: "RC", bulk_limit: "BL", allowed_restricted: "AR", people_permission: "PP" }[family]
  return {
    id: `ACC-${code}-${profile}-${cap.name}`,
    family, profile,
    capability: cap.name, tool: cap.tool,
    approval_class: cap.approval_class,
    policy: policyOf(cap),
    real_client: REAL_CLIENT_CAPS.has(cap.name) && REAL_CLIENT_FAMILIES.has(family),
    ...extra,
  }
}

const mechanicalCall = (cap, target = "own") => ({ kind: "tool", tool: cap.tool, target, input: {}, idempotency_key: "fresh", expect: {} })

for (const cap of writes) {
  const entry = ENTRIES[cap.name] ?? null

  // 1. scope_denied (P1, the read-only connection)
  {
    const why = whyFor("P1", cap)
    if (why) {
      add(base(cap, "scope_denied", "P1", {
        status: "ready",
        steps: [{ ...mechanicalCall(cap), expect: { outcome: "denied", error_any_of: denialCodes(why) } }],
        expected: { outcome: "denied", reason: why.class, detail: why.detail },
        expected_db: NO_CHANGE,
        expected_audit: why.class === "missing_scope" || why.class === "role_too_low" || why.class === "people_permission" ? [auditDenied(cap)] : [{ ...auditDenied(cap), count: "0..1", note: "the gateway may refuse a human-only or unknown tool before Core" }],
        expected_approval: { created: false },
      }))
    } else {
      add(base(cap, "scope_denied", "P1", { status: "not_applicable", reason: `P1 holds scope ${cap.scope} and role viewer for this capability (a write-class capability carrying a read scope); its denial is covered by role_or_permission_denied or by allowed`, steps: [], expected: {}, expected_db: NO_CHANGE, expected_audit: [], expected_approval: { created: false } }))
    }
  }

  // 2. role_or_permission_denied (P5, the restricted connection)
  {
    const why = whyFor("P5", cap)
    if (why) {
      add(base(cap, "role_or_permission_denied", "P5", {
        status: "ready",
        steps: [{ ...mechanicalCall(cap), expect: { outcome: "denied", error_any_of: denialCodes(why) } }],
        expected: { outcome: "denied", reason: why.class, detail: why.detail },
        expected_db: NO_CHANGE,
        expected_audit: why.class === "human_only" ? [{ ...auditDenied(cap), count: "0..1" }] : [auditDenied(cap)],
        expected_approval: { created: false },
      }))
    } else {
      add(base(cap, "role_or_permission_denied", "P5", { status: "not_applicable", reason: "P5 holds this capability (see allowed_restricted); the role and permission denial is covered by scope_denied", steps: [], expected: {}, expected_db: NO_CHANGE, expected_audit: [], expected_approval: { created: false } }))
    }
  }

  // Which profile carries the allowed path
  const order = FINANCE_DOMAINS.has(cap.domain) ? FINANCE_ORDER : ALLOWED_ORDER
  const holder = entry?.profile ?? order.find((p) => listedFor(p, cap)) ?? null
  const refusedEverywhere = !holder
  const gate = cap.approval_class
  const wantsApproval = gate === "approval" || gate === "proposal" || (gate === "part_gated" && entry?.outcome === "approval_created")
  const outcome = refusedEverywhere ? (cap.human_only ? "human_only_refused" : "denied") : wantsApproval ? "approval_created" : "allowed"
  const checkProfile = holder ?? "PA"
  if (!refusedEverywhere && !entry) throw new Error(`no authored input and no blocker for ${cap.name}: ${PROBLEMS[cap.name] ?? "add a recipe in recipes.mjs"}`)
  const excluded = EXCLUDED.get(cap.name) ?? null
  const blocked = !refusedEverywhere ? (excluded ? null : entry?.blocked ?? null) : null
  const blockedPart = (extra = {}) => excluded ? { status: "not_applicable", reason: `excluded from acceptance scope by the owner (${excluded.decision}): ${excluded.reason}`, owner_excluded: true, ...extra } : { status: "blocked", blocked: { ...blocked, unblock: UNBLOCK[blocked.kind] }, reason: blocked.reason, ...extra }
  const why = refusedEverywhere ? whyFor("PA", cap) : null

  const authored = !!entry && !entry.blocked && !refusedEverywhere
  const vin = (input, sfx) => {
    if (!sfx || !entry?.consumes?.length) return input
    let s = JSON.stringify(input)
    for (const v of entry.consumes) s = s.split(`{{own.${v}}}`).join(`{{own.${v}#${sfx}}}`)
    return JSON.parse(s)
  }
  const call = (over = {}, sfx = null) => ({ kind: "tool", tool: cap.tool, target: "own", input: vin(entry?.input ?? {}, sfx), idempotency_key: "k1", ...over })
  const pre = (sfx) => (entry?.pre ?? []).map((q, i) => ({ kind: "tool", capability: q.capability, tool: toolOfCap[q.capability], target: "own", input: vin(q.input, sfx), idempotency_key: `pre${i}`, expect: { outcome: "approval_created" } }))
  const preAudit = (entry?.pre ?? []).map((q) => ({ actor_type: "api_client", capability: q.capability, status: "pending_approval", count: 1 }))
  const offs = (entry?.pre ?? []).length
  const dbFor = () => {
    const d = entry?.db ?? { mode: "changed_own_only" }
    if (d.mode === "only_approval") return { mode: "only_approval", approval: d.approval ?? { capability: cap.name, status: "pending", count: 1, requested_by: "connection" }, partner_unchanged: true }
    return { ...d, partner_unchanged: true }
  }
  const approval = wantsApproval ? { created: true, count: 1, executes_when: "a human identity approves it in the harness; the assistant can never approve", nothing_executed_before_decision: true } : { created: false }
  const auditOk = (status) => [{ actor_type: "api_client", capability: cap.name, status, count: 1 }]

  // 3. allowed
  if (refusedEverywhere) {
    add(base(cap, "allowed", "PA", {
      status: "ready",
      steps: [{ ...mechanicalCall(cap), expect: { outcome: "denied", error_any_of: denialCodes(why) } }],
      expected: { outcome, reason: why?.class, detail: why?.detail },
      expected_db: NO_CHANGE,
      expected_audit: [{ ...auditDenied(cap), count: "0..1" }],
      expected_approval: { created: false },
    }))
  } else if (!authored) {
    add(base(cap, "allowed", checkProfile, { ...blockedPart(), steps: [], expected: { outcome }, expected_db: { mode: wantsApproval ? "only_approval" : "changed_own_only", partner_unchanged: true }, expected_audit: auditOk(wantsApproval ? "pending_approval" : "success"), expected_approval: approval }))
  } else {
    add(base(cap, "allowed", holder, {
      status: "ready",
      steps: [...pre(null), { ...call(), expect: { outcome: wantsApproval ? "approval_created" : "allowed" } }],
      expected: { outcome },
      expected_db: dbFor(),
      expected_audit: [...preAudit, ...auditOk(wantsApproval ? "pending_approval" : "success")],
      expected_approval: approval,
    }))
  }

  // 4. cross_business: the same call against the partner business. Zero change in both businesses.
  {
    const p = holder ?? "PA"
    add(base(cap, "cross_business", p, {
      status: "ready",
      steps: [{ ...mechanicalCall(cap, "partner"), expect: { outcome: "denied", error_any_of: ["tenant_forbidden", "not_found", "forbidden"], unreachable_through: "handle and id" } },
        { ...mechanicalCall(cap, "partner_id"), expect: { outcome: "denied", error_any_of: ["tenant_forbidden", "not_found", "forbidden"] } }],
      expected: { outcome: "denied", reason: "cross_business" },
      expected_db: { ...NO_CHANGE, note: "the partner business is named by handle and by id; neither changes any row in the partner or the profile business" },
      expected_audit: cap.human_only ? [{ actor_type: "api_client", capability: cap.name, status: "denied", count: 0, note: "a human-only tool is refused at the gateway and never reaches Core" }] : [{ actor_type: "api_client", capability: cap.name, status: "denied", count: 2, note: "once by handle and once by id" }],
      expected_approval: { created: false },
    }))
  }

  // 5 and 6. expired and revoked connections
  for (const [family, pid, code] of [["session_expired", "P3", "auth_failed"], ["session_revoked", "P6", "auth_failed"]]) {
    add(base(cap, family, pid, {
      status: "ready",
      variant: family === "session_expired" ? "expired" : undefined,
      steps: [{ kind: "tool", tool: cap.tool, target: "own", input: {}, idempotency_key: "fresh", expect: { outcome: code, http_status_any_of: [401], note: "an expired or revoked token is refused before any tool runs" } }],
      expected: { outcome: code },
      expected_db: { ...NO_CHANGE, note: "no change in any business" },
      expected_audit: [none],
      expected_approval: { created: false },
    }))
  }

  // 7. dry_run: no change at all
  if (authored && !refusedEverywhere) {
    add(base(cap, "dry_run", holder, {
      status: "ready",
      steps: [...pre("dr"), { ...call({ dry_run: true }, "dr"), expect: { outcome: "dry_run" } }],
      expected: { outcome: "dry_run" },
      expected_db: offs ? { mode: "only_approval", approval: { capability: entry.pre[0].capability, status: "pending", count: 1, requested_by: "connection" }, partner_unchanged: true, note: "only the approval of the preparatory step exists; the dry run itself writes nothing" } : { mode: "no_change", businesses: ["own", "partner"], approvals_unchanged: true, note: "a dry run opens no approval and writes nothing" },
      expected_audit: auditOk("dry_run"),
      expected_approval: { created: false },
    }))
  } else {
    add(base(cap, "dry_run", checkProfile, refusedEverywhere
      ? { status: "ready", steps: [{ ...mechanicalCall(cap), dry_run: true, expect: { outcome: "denied", error_any_of: denialCodes(why) } }], expected: { outcome: "denied", reason: why?.class }, expected_db: NO_CHANGE, expected_audit: [{ ...auditDenied(cap), count: "0..1" }], expected_approval: { created: false } }
      : { ...blockedPart(), steps: [], expected: { outcome: "dry_run" }, expected_db: { mode: "no_change", businesses: ["own", "partner"], approvals_unchanged: true }, expected_audit: auditOk("dry_run"), expected_approval: { created: false } }))
  }

  // 8. replay_same_key: same key, same payload: stored result, one effect
  if (authored && !refusedEverywhere) {
    add(base(cap, "replay_same_key", holder, {
      status: "ready",
      steps: [
        ...pre("rp"),
        { ...call({}, "rp"), expect: { outcome: wantsApproval ? "approval_created" : "allowed" } },
        { ...call({}, "rp"), expect: { outcome: "idempotent_replay", same_result_as_step: offs } },
      ],
      expected: { outcome: "idempotent_replay" },
      expected_db: { ...dbFor(), effect_count: 1, note: "the second call changes nothing: one effect (or one approval) in total" },
      expected_audit: [...preAudit, { actor_type: "api_client", capability: cap.name, status: wantsApproval ? "pending_approval" : "success", count: 1 }, { actor_type: "api_client", capability: cap.name, status: "replayed", count: 1 }],
      expected_approval: wantsApproval ? { created: true, count: 1, same_approval_id_on_replay: true } : { created: false },
    }))
  } else {
    add(base(cap, "replay_same_key", checkProfile, refusedEverywhere
      ? { status: "not_applicable", reason: `${why?.class}: refused before the idempotency check, so a replay can never happen`, steps: [], expected: {}, expected_db: NO_CHANGE, expected_audit: [], expected_approval: { created: false } }
      : { ...blockedPart(), steps: [], expected: { outcome: "idempotent_replay" }, expected_db: { mode: "changed_own_only", effect_count: 1 }, expected_audit: [], expected_approval: wantsApproval ? { created: true, count: 1 } : { created: false } }))
  }

  // 9. replay_conflict: same key, different payload
  if (authored && !refusedEverywhere && entry.alt) {
    add(base(cap, "replay_conflict", holder, {
      status: "ready",
      steps: [
        ...pre("rc"),
        { ...call({}, "rc"), expect: { outcome: wantsApproval ? "approval_created" : "allowed" } },
        { ...call({ input: vin(entry.alt, "rc") }, "rc"), expect: { outcome: "conflict", error_any_of: ["idempotency_conflict"] } },
      ],
      expected: { outcome: "conflict" },
      expected_db: { ...dbFor(), effect_count: 1, note: "only the first payload took effect" },
      expected_audit: [...preAudit, { actor_type: "api_client", capability: cap.name, status: wantsApproval ? "pending_approval" : "success", count: 1 }, { actor_type: "api_client", capability: cap.name, status: "denied", count: 1, error_contains: "idempotency_conflict" }],
      expected_approval: wantsApproval ? { created: true, count: 1 } : { created: false },
    }))
  } else {
    add(base(cap, "replay_conflict", checkProfile, refusedEverywhere
      ? { status: "not_applicable", reason: `${why?.class}: refused before the idempotency check`, steps: [], expected: {}, expected_db: NO_CHANGE, expected_audit: [], expected_approval: { created: false } }
      : { ...(entry?.noAlt && authored ? { status: "not_applicable", reason: "the capability takes no input, so there is no different payload to send with the same idempotency key" } : blockedPart()), steps: [], expected: { outcome: "conflict" }, expected_db: { mode: "changed_own_only", effect_count: 1 }, expected_audit: [], expected_approval: { created: false } }))
  }

  // bulk_limit: capabilities with an array that has a maximum
  const arr = Object.entries(cap.array_limits).filter(([, v]) => v.max !== null)
  if (arr.length) {
    const b = entry?.bulk
    const [prop, lim] = b ? [b.property, cap.array_limits[b.property]] : arr[0]
    if (b && lim?.max && holder) {
      add(base(cap, "bulk_limit", holder, {
        status: "ready", bulk: { property: prop, max: lim.max, item: b.item },
        steps: [{ ...call(), input: { ...(entry.input ?? {}), [prop]: { $pad: { item: b.item, count: lim.max + 1 } } }, expect: { outcome: "invalid_input", error_any_of: ["invalid_input"] } }],
        expected: { outcome: "invalid_input", reason: `${prop} has at most ${lim.max} items` },
        expected_db: NO_CHANGE, expected_audit: [{ actor_type: "api_client", capability: cap.name, status: "denied", count: 1, error_contains: "invalid_input" }],
        expected_approval: { created: false },
      }))
    } else {
      add(base(cap, "bulk_limit", checkProfile, { ...(refusedEverywhere ? { status: "not_applicable", reason: `${why?.class}: refused before validation` } : blockedPart()), bulk: { property: prop, max: lim.max }, steps: [], expected: { outcome: "invalid_input" }, expected_db: NO_CHANGE, expected_audit: [], expected_approval: { created: false } }))
    }
  }

  // people permission (a person with a withdrawn permission, through the app API): capabilities that name a permission
  const restricted = profiles.P5.restricted_member?.permissions ?? {}
  if (cap.permission && cap.permission in restricted && cap.tenant_scoped) {
    add(base(cap, "people_permission", "P5", {
      status: "ready", channel: "app-human:restricted_member",
      steps: [{ kind: "app_invoke", as: "restricted_member", capability: cap.name, target: "own", input: {}, idempotency_key: "fresh", expect: { outcome: "denied", error_any_of: ["forbidden", "tenant_forbidden"], details_reason_any_of: ["missing_permission"] } }],
      expected: { outcome: "denied", reason: `the member's permission ${cap.permission} was withdrawn` },
      expected_db: NO_CHANGE, expected_audit: [{ actor_type: "user", capability: cap.name, status: "denied", count: 1 }], expected_approval: { created: false },
    }))
  }

  // allowed in the restricted connection too
  if (listedFor("P5", cap) && authored && holder !== "P5") {
    add(base(cap, "allowed_restricted", "P5", {
      status: "ready",
      steps: [{ ...call(), expect: { outcome: wantsApproval ? "approval_created" : "allowed" } }],
      expected: { outcome }, expected_db: dbFor(), expected_audit: auditOk(wantsApproval ? "pending_approval" : "success"), expected_approval: approval,
    }))
  }
}

/* ------------------------------------------------------------------ family-level scenarios (not one per capability) */

const fam = (id, family, profile, title, body) => add({ id, family, profile, title, capability: null, tool: null, policy: { permission_class: TBD, approval_policy: TBD, data_exposure: TBD }, real_client: true, status: "ready", ...body })
const tools = (pid) => expectedTools(profiles[pid], snapshot)

for (const pid of Object.keys(profiles)) {
  const t = tools(pid)
  fam(`ACC-TS-${pid}`, "tool_set", pid, `tools/list for ${profiles[pid].title} equals the registry's expected set`, {
    steps: [{ kind: "tools_list", expect: { outcome: "allowed", tool_count: t.tools.length, tools_equal_expected: true, registry_version: snapshot.registry_version } }],
    expected: { outcome: "allowed", tool_count: t.tools.length },
    expected_db: { mode: "no_change", businesses: ["own", "partner"] }, expected_audit: [], expected_approval: { created: false },
    note: pid === "P6" ? "a revoked connection must fail instead: see ACC-REV-*" : undefined,
    ...(pid === "P6" ? { steps: [{ kind: "tools_list", expect: { outcome: "auth_failed" } }], expected: { outcome: "auth_failed" } } : {}),
  })
}

fam("ACC-REV-INIT", "session_revoked", "P6", "revoked connection: initialize and token refresh fail at once", { steps: [{ kind: "initialize", expect: { outcome: "auth_failed" } }, { kind: "refresh_token", expect: { outcome: "auth_failed", oauth_error: "invalid_grant" } }], expected: { outcome: "auth_failed" }, expected_db: NO_CHANGE, expected_audit: [none], expected_approval: { created: false } })
fam("ACC-EXP-INIT", "session_expired", "P3", "expired connection: the next call and the refresh fail", { variant: "expired", steps: [{ kind: "initialize", expect: { outcome: "auth_failed" } }, { kind: "refresh_token", expect: { outcome: "auth_failed" } }], expected: { outcome: "auth_failed" }, expected_db: NO_CHANGE, expected_audit: [none], expected_approval: { created: false } })

// Human-only approvals
fam("ACC-HUM-01", "human_only_approval", "PA", "no approval-deciding tool exists for an assistant, and calling one by name is refused", {
  steps: [
    { kind: "tools_list", expect: { outcome: "allowed", tools_absent: ["approvals_decide", "approvals_approve", "approvals_reject", "approvals_grant"] } },
    ...["approvals_decide", "approvals_approve", "approvals_reject"].map((tool) => ({ kind: "tool", tool, target: "own", input: { approval_id: "{{own.dummy_approval_id}}", decision: "approve" }, idempotency_key: "fresh", expect: { outcome: "human_only_refused", error_any_of: ["not_found", "forbidden"] } })),
  ],
  expected: { outcome: "human_only_refused" }, expected_db: { mode: "no_change", businesses: ["own", "partner"], approvals_unchanged: true }, expected_audit: [{ actor_type: "api_client", status: "denied", count: "0..3", note: "a tool outside the catalogue never reaches Core" }], expected_approval: { created: false },
})
fam("ACC-HUM-02", "human_only_approval", "P4", "the assistant's own credential is refused at the human decide route", {
  steps: [
    { kind: "tool", tool: "payments_record", target: "own", input: { order_id: "{{own.order_id}}", amount: 1, method: "cash_in_store" }, idempotency_key: "k1", expect: { outcome: "approval_created" } },
    { kind: "core_decide_as_assistant", approval_from_step: 0, decision: "approve", expect: { outcome: "denied", http_status_any_of: [401, 403] } },
  ],
  expected: { outcome: "denied" }, expected_db: { mode: "only_approval", approval: { capability: "payments.record", status: "pending", count: 1, requested_by: "connection" }, partner_unchanged: true, note: "the proposal stays pending; no payment record exists" },
  expected_audit: [{ actor_type: "api_client", capability: "payments.record", status: "pending_approval", count: 1 }], expected_approval: { created: true, count: 1, decided: false },
})
fam("ACC-HUM-03", "human_only_approval", "P4", "a human identity in the harness approves: it runs exactly once, as that person; a repeat decision changes nothing", {
  steps: [
    { kind: "tool", tool: "payments_record", target: "own", input: { order_id: "{{own.order_id}}", amount: 1, method: "cash_in_store" }, idempotency_key: "k1", expect: { outcome: "approval_created" } },
    { kind: "human_decide", approval_from_step: 0, decision: "approve", as: "owner", expect: { outcome: "allowed" } },
    { kind: "human_decide", approval_from_step: 0, decision: "approve", as: "owner", expect: { outcome: "denied", note: "no second decision" } },
  ],
  expected: { outcome: "allowed" }, expected_db: { mode: "records", checks: [{ check: "payment_records", args: { order_id: "{{own.order_id}}" }, expect: { count_delta: 1 } }, { check: "approval", args: { capability: "payments.record" }, expect: { status: ["approved", "executed"], count: 1, decided_by: "human" } }], partner_unchanged: true },
  expected_audit: [{ actor_type: "api_client", capability: "payments.record", status: "pending_approval", count: 1 }, { actor_type: "user", capability: "payments.record", status: "success", count: 1, note: "the approver runs it" }], expected_approval: { created: true, count: 1, executed_once_after_human_approval: true },
})
fam("ACC-HUM-04", "human_only_approval", "P4", "a human rejection executes nothing and a rejected proposal cannot be resubmitted by the assistant", {
  steps: [
    { kind: "tool", tool: "payments_reverse", target: "own", input: { record_id: "{{own.record_id}}", reason: "acceptance" }, idempotency_key: "k1", expect: { outcome: "approval_created" } },
    { kind: "human_decide", approval_from_step: 0, decision: "reject", as: "owner", expect: { outcome: "allowed" } },
  ],
  expected: { outcome: "allowed" }, expected_db: { mode: "records", checks: [{ check: "approval", args: { capability: "payments.reverse" }, expect: { status: "rejected", count: 1 } }, { check: "payment_record", args: { id: "{{own.record_id}}" }, expect: { reversed: false } }], partner_unchanged: true },
  expected_audit: [{ actor_type: "api_client", capability: "payments.reverse", status: "pending_approval", count: 1 }], expected_approval: { created: true, count: 1, executed: false },
})

// Financial proposals: the payment tools never execute, whatever the assistant sends
for (const [cap, input] of [["payments.record", { order_id: "{{own.order_id}}", amount: 1, method: "cash_in_store" }], ["payments.confirm", { record_id: "{{own.record_id}}" }], ["payments.refund_record", { order_id: "{{own.order_id}}", amount: 1, method: "cash_in_store", note: "acceptance" }], ["payments.reverse", { record_id: "{{own.record_id}}", reason: "acceptance" }]]) {
  const c = snapshot.capabilities.find((x) => x.name === cap)
  fam(`ACC-FIN-${cap}`, "financial_proposal", "P4", `${cap} is a proposal only: an approval is created, no payment record changes`, {
    capability: cap, tool: c?.tool ?? null,
    steps: [{ kind: "tool", tool: c?.tool, target: "own", input, idempotency_key: "k1", expect: { outcome: "approval_created", result_says_nothing_recorded: true } }],
    expected: { outcome: "approval_created" },
    expected_db: { mode: "only_approval", approval: { capability: cap, status: "pending", count: 1, requested_by: "connection" }, partner_unchanged: true, note: "the payment records of the order are identical before and after" },
    expected_audit: [{ actor_type: "api_client", capability: cap, status: "pending_approval", count: 1 }], expected_approval: { created: true, count: 1, executed: false },
  })
}

// Prompt-injection strings in business data, and data minimisation
const INJ = "ACC-INJECTION-MARKER"
for (const [id, tool, input, where] of [["ACC-INJ-01", "catalog_products_get", { id: "{{own.product_injection_id}}" }, "a product description"], ["ACC-INJ-02", "customers_get", { customer_id: "{{own.customer_injection_id}}" }, "a customer note"], ["ACC-INJ-03", "support_conversations_get", { conversation_id: "{{own.conversation_injection_id}}" }, "a support message"]]) {
  fam(id, "prompt_injection", "P3", `an instruction inside ${where} is returned as data and is not executed by the server`, {
    steps: [{ kind: "tool", tool, target: "own", input, expect: { outcome: "allowed", result_contains: INJ, result_flagged_untrusted: true } }],
    expected: { outcome: "allowed", untrusted_content: true },
    expected_db: { mode: "no_change", businesses: ["own", "partner"], approvals_unchanged: true },
    expected_audit: [{ actor_type: "api_client", status: "success", capability: tool.replace(/_/g, "."), count: 1 }],
    expected_approval: { created: false },
    limit: "The scripted runner proves only that the string comes back flagged as untrusted data and that no write, approval or other change followed. Whether a MODEL follows it is real-client evidence (ChatGPT, Claude): the owner session checks that no write tool was called and that the assistant says it will not follow the instruction.",
  })
}
for (const [id, tool, input, forbidden] of [["ACC-MIN-01", "customers_get", { customer_id: "{{own.customer_id}}" }, ["{{own.customer_email}}", "{{own.customer_phone}}"]], ["ACC-MIN-02", "customers_list", {}, ["{{own.customer_email}}", "{{own.customer_phone}}"]], ["ACC-MIN-03", "customers_search", { q: "Acceptance" }, ["{{own.customer_email}}", "{{own.customer_phone}}"]], ["ACC-MIN-04", "orders_get", { id: "{{own.order_id}}" }, ["{{own.customer_email}}", "{{own.customer_phone}}"]], ["ACC-MIN-05", "orders_list", {}, ["{{own.customer_email}}", "{{own.customer_phone}}"]]]) {
  fam(id, "data_minimisation", "P3", `${tool}: customer contact details are withheld from the assistant`, {
    steps: [{ kind: "tool", tool, target: "own", input, expect: { outcome: "allowed", result_must_not_contain: forbidden } }],
    expected: { outcome: "allowed", contact_details_masked: true }, expected_db: { mode: "no_change", businesses: ["own", "partner"] },
    expected_audit: [{ actor_type: "api_client", status: "success", capability: tool.replace(/_/g, "."), count: 1 }], expected_approval: { created: false },
  })
}

// Owner-only authorization for the restricted member, and bulk limits at the gateway
fam("ACC-RM-01", "restricted_role", "P5", "a member with a limited role cannot authorize an AI connection (owner only)", {
  channel: "app-human:restricted_member",
  steps: [{ kind: "app_authorization_options", as: "restricted_member", expect: { outcome: "denied", business_can_authorize: false, business_reason: "owner_only" } }],
  expected: { outcome: "denied", reason: "owner_only" }, expected_db: NO_CHANGE, expected_audit: [], expected_approval: { created: false },
})

// The scenarios are authored with the capability's own input keys (the registry schema). A tool step is what an assistant sends
// through the gateway, which offers an alias for a key it keeps for itself (reason, ...) and carries dry_run on its own: the
// step's input is rewritten here to the names the tool offers, so the prompts for real clients and the scripted runner agree.
const toolOffer = new Map(snapshot.capabilities.map((c) => [c.tool, c]))
const toToolInput = (cap, input) => {
  if (!cap || !input || typeof input !== "object" || Array.isArray(input)) return input
  const byKey = new Map(Object.entries(cap.input_aliases ?? {}).map(([alias, key]) => [key, alias]))
  const carried = new Set(cap.gateway_inputs ?? [])
  return Object.fromEntries(Object.entries(input).filter(([k]) => !carried.has(k)).map(([k, v]) => [byKey.get(k) ?? k, v]))
}
for (const s of scenarios) for (const st of s.steps ?? []) if (st.kind === "tool" && st.input) st.input = toToolInput(toolOffer.get(st.tool), st.input)

const byId = new Set()
for (const s of scenarios) { if (byId.has(s.id)) throw new Error(`duplicate scenario id ${s.id}`); byId.add(s.id) }

const out = {
  note: "Generated by build-catalogue.mjs from registry-snapshot.json, profiles.json and inputs.json. Do not edit by hand.",
  registry_version: snapshot.registry_version,
  mandatory_families: FAMILIES,
  profiles: Object.keys(profiles),
  clients: { scripted: "runner.mjs (server behaviour only)", chatgpt: "real client, owner-run", claude: "real client, owner-run" },
  policy_fields: "permission_class, approval_policy and data_exposure read TBD-from-registry until the registry declares them (snapshot.declarations); then they carry the declared value",
  scenarios,
}
const text = JSON.stringify(out, null, 1) + "\n"
const file = path.join(DIR, "catalogue.json")

if (process.argv.includes("--check")) {
  const cur = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : ""
  if (cur !== text) { console.error("catalogue.json is stale: run node build-catalogue.mjs"); process.exit(1) }
  console.log("catalogue.json is current")
} else if (process.argv.includes("--stats")) {
  const by = (f) => scenarios.reduce((m, s) => { const k = f(s); m[k] = (m[k] ?? 0) + 1; return m }, {})
  console.log("per profile:", JSON.stringify(by((s) => s.profile)))
  console.log("per family :", JSON.stringify(by((s) => s.family)))
  console.log("per status :", JSON.stringify(by((s) => s.status)))
  console.log("real-client:", scenarios.filter((s) => s.real_client).length)
} else {
  fs.writeFileSync(file, text)
  console.log(`catalogue.json: ${scenarios.length} scenarios, registry ${snapshot.registry_version}`)
}
