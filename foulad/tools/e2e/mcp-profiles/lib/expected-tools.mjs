/**
 * Expected MCP tool set of a connection profile, computed from the registry snapshot (registry-snapshot.json, generated
 * from the capability registry by the backend spec mcp-acceptance-coverage.unit.spec.ts). It ports the rules of
 * apps/backend/src/lib/foulad/merchant-only.ts usableBy and mcp-reconcile.ts whyUnavailable; the unit test
 * expected-tools.test.mjs proves the port equals the registry's own answer for both access levels (read_only,
 * assistant), so a drift fails the build instead of producing a wrong explanation.
 *
 * The result explains tool-count differences between clients: scope (what the person ticked), role (access level),
 * release flags and the deployed registry version. Business modules and plans do NOT change tools/list (they refuse a
 * call at run time); a difference that none of these explains is reported as unexplained, never guessed.
 */
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

const HERE = path.dirname(fileURLToPath(import.meta.url))
export const DIR = path.resolve(HERE, "..")
export const ROLE_RANK = { viewer: 1, operator: 2, manager: 3, owner: 4 }
const ROLE_LABEL = ["", "viewer", "operator", "manager", "owner"]

export const loadSnapshot = (file = path.join(DIR, "registry-snapshot.json")) => JSON.parse(fs.readFileSync(file, "utf8"))
export const loadProfiles = (file = path.join(DIR, "profiles.json")) => JSON.parse(fs.readFileSync(file, "utf8"))

/** The connection a profile gets: scopes (subset of the access level's preset, as the consent page intersects them) and role. */
export function connectionOf(profile, snapshot) {
  const level = snapshot.access_levels?.[profile.access]
  if (!level) throw new Error(`unknown access level ${profile.access}`)
  const preset = new Set(level.scopes)
  const scopes = profile.scopes === "preset" ? [...preset] : profile.scopes.filter((s) => preset.has(s))
  return { access: profile.access, role: level.role, scopes: scopes.sort(), dropped: profile.scopes === "preset" ? [] : profile.scopes.filter((s) => !preset.has(s)) }
}

/**
 * Why a capability is not offered to a connection (first rule that refuses it, in the order of the pipeline), or null.
 * `flags`: release flags that are ON in the deployment under test (default: every flag at its code default).
 */
export function whyNotListed(cap, conn, { flags = null } = {}) {
  if (cap.platform_only) return { class: "platform_only", detail: "platform administration only" }
  const flagOn = flags ? flags.has(cap.feature) : cap.feature_enabled_default
  if (cap.feature && !flagOn) return { class: "feature_disabled", detail: `release flag ${cap.feature} is off` }
  if (cap.human_only) return { class: "human_only", detail: "reserved for signed-in people" }
  if (!conn.scopes.includes(cap.scope)) return { class: "missing_scope", detail: `needs scope ${cap.scope}` }
  const write = cap.action !== "read"
  if (write && conn.scopes.every((s) => s.endsWith(":read"))) return { class: "read_only_connection", detail: "a connection with only read scopes never changes anything" }
  if (cap.tenant_scoped) {
    const declared = cap.machine_access && cap.machine_min_role && ROLE_RANK[cap.machine_min_role] > ROLE_RANK[cap.min_role] ? cap.machine_min_role : cap.min_role
    // A credential never changes anything from the viewer role.
    const floor = write && ROLE_RANK[declared] < ROLE_RANK.operator ? "operator" : declared
    if (ROLE_RANK[conn.role] < ROLE_RANK[floor]) return { class: "role_too_low", detail: `needs role ${floor}, connection role is ${conn.role}` }
  }
  if (cap.permission && !cap.machine_access && !cap.human_approval && !cap.listed_though_refused) return { class: "people_permission", detail: `needs the people permission ${cap.permission}, which machines never hold` }
  return null
}

/** Names (MCP tool names) a connection is offered, including the gateway's session tools. */
export function expectedTools(profile, snapshot, opts = {}) {
  const conn = connectionOf(profile, snapshot)
  const tools = new Map(snapshot.gateway_meta_tools.map((t) => [t, { tool: t, capability: null, listed: true }]))
  const refused = []
  for (const cap of snapshot.capabilities) {
    const why = whyNotListed(cap, conn, opts)
    if (!why) tools.set(cap.tool, { tool: cap.tool, capability: cap.name, listed: true })
    else refused.push({ tool: cap.tool, capability: cap.name, ...why })
  }
  return { connection: conn, tools: [...tools.keys()].sort(), refused, registry_version: snapshot.registry_version }
}

const byClass = (rows) => rows.reduce((m, r) => ((m[r.class] = (m[r.class] ?? 0) + 1), m), {})

/**
 * Compares a tools/list dump (an array of tool names or tool objects, or { tools: [...] }) with the expected set of a
 * profile and explains every difference. `deployed_registry_version` is what the deployment reports (optional); a
 * different value means the snapshot is not the registry that was deployed and every difference may be that.
 */
export function explainDump(dump, profile, snapshot, { flags = null, deployedRegistryVersion = null } = {}) {
  const names = (Array.isArray(dump) ? dump : dump?.tools ?? dump?.result?.tools ?? []).map((t) => (typeof t === "string" ? t : t.name)).sort()
  const exp = expectedTools(profile, snapshot, { flags })
  const have = new Set(names), want = new Set(exp.tools)
  const known = new Map(snapshot.capabilities.map((c) => [c.tool, c]))
  const refusedBy = new Map(exp.refused.map((r) => [r.tool, r]))
  const missing = exp.tools.filter((t) => !have.has(t)).map((t) => ({ tool: t, explanation: "offered by the registry for this profile but absent from the dump: filtered by the client, a different deployment or a newer registry removed it. Not explainable from the registry alone." }))
  const extra = names.filter((t) => !want.has(t)).map((t) => {
    if (!known.has(t)) return { tool: t, explanation: "not in the registry snapshot: the deployed registry is newer than the snapshot (or the tool is not a Sedra capability)" }
    const why = refusedBy.get(t)
    return { tool: t, explanation: `registry says it is not offered to this profile (${why.class}: ${why.detail}); present in the dump, so the deployment grants more than this profile (wrong scopes ticked, another role, or a flag that is on)` }
  })
  const version_note = deployedRegistryVersion && deployedRegistryVersion !== snapshot.registry_version
    ? `deployed registry version ${deployedRegistryVersion} differs from the snapshot ${snapshot.registry_version}: regenerate the snapshot from the deployed commit before judging differences`
    : null
  return {
    profile: profile.key ?? null,
    registry_version: snapshot.registry_version,
    expected_count: exp.tools.length,
    dump_count: names.length,
    connection: exp.connection,
    missing, extra,
    not_offered_by_reason: byClass(exp.refused),
    version_note,
    ok: !missing.length && !extra.length,
  }
}

/**
 * Why two dumps (for example ChatGPT and Claude, same profile) have different counts. The server's own tools/list
 * (recorded by the scripted runner) is the reference: a tool that the server offers but a client does not show is a
 * client-side filter or cap, not a Sedra difference.
 */
export function compareDumps(a, b, profile, snapshot, { serverList = null, flags = null, labels = ["A", "B"] } = {}) {
  const nm = (d) => new Set((Array.isArray(d) ? d : d?.tools ?? d?.result?.tools ?? []).map((t) => (typeof t === "string" ? t : t.name)))
  const A = nm(a), B = nm(b)
  const S = serverList ? nm(serverList) : null
  const exp = new Set(expectedTools(profile, snapshot, { flags }).tools)
  const known = new Map(snapshot.capabilities.map((c) => [c.tool, c]))
  const rows = []
  for (const t of new Set([...A, ...B])) {
    if (A.has(t) === B.has(t)) continue
    const only = A.has(t) ? labels[0] : labels[1]
    const missingIn = A.has(t) ? labels[1] : labels[0]
    let why
    if (S && !S.has(t)) why = `the server does not offer it to this connection; ${only} shows it anyway (stale tool cache from an earlier connection or access level)`
    else if (S && S.has(t)) why = `the server offers it; ${missingIn} does not show it (client-side tool filtering, cap or caching on the client)`
    else if (!exp.has(t)) why = known.has(t) ? `registry says it is not offered to this profile (${whyNotListed(known.get(t), expectedTools(profile, snapshot, { flags }).connection, { flags })?.detail ?? "n/a"})` : "unknown to the registry snapshot (newer deployed registry)"
    else why = "registry offers it; no server list was provided, so a client-side filter cannot be told from a server difference"
    rows.push({ tool: t, only_in: only, explanation: why })
  }
  return { counts: { [labels[0]]: A.size, [labels[1]]: B.size, expected: exp.size, ...(S ? { server: S.size } : {}) }, differences: rows.sort((x, y) => x.tool.localeCompare(y.tool)), explained: rows.every((r) => !/no server list/.test(r.explanation)) }
}

export { ROLE_LABEL }
