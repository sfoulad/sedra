import { getCapability, isCapabilityEnabled, describeCapability, type Capability } from "../registry"
import { hasRole, vendorScopeIn, type Actor } from "../authz"
import { scopeVerdict } from "../scope-policy"
import { hasPermission } from "../permissions"
import { moduleOfCapability } from "../business-modules"

/**
 * The read-only tools the on-device model may call (spec D7; docs/contracts/apple-fm.md). Each maps to an existing
 * capability and is called through the normal POST /sedra/app/invoke/{capability} pipeline as the signed-in person,
 * so the person's role, scopes, vendor seat, module gates and audit all still apply there. This list only tells the
 * app what to offer the model; it never grants anything.
 *
 * Never customers, orders, finance, payments, team or any write. Capabilities owned by other deliverables (D4 theme
 * store, D5 calendar and campaigns) are listed here already and appear automatically once they exist.
 */
export const DEVICE_TOOL_CAPABILITIES = [
  "website.schema",
  "website.get",
  "website.themes.list", // D4
  "website.themes.get", // D4
  "catalog.products.search",
  "catalog.products.get",
  "catalog.categories.list",
  "inventory.levels.list",
  "delivery.options.list",
  "tenant.config.get", // the business configuration
  "business.profile.get", // the central business profile (business-public identity; no restricted data)
  "media.search", // images are referenced by media id
  "calendar.upcoming", // D5
  "campaigns.get", // D5
] as const

/**
 * Recommended ceiling of tool calls per on-device session. Apple's tool calling is not self-limiting (Sedra-Apple
 * measured 122 calls in one session on iOS 27.2); the app stops calling tools after this many.
 */
export const MAX_TOOL_CALLS_PER_SESSION = 5

/** Domains a device tool may never come from, whatever the list above says (defence in depth, tested). */
export const DEVICE_TOOL_FORBIDDEN = /^(customers|orders|finance|payments|team|billing|bookings|marketplace|participation|memory|office|operations|approvals|devices|api)\./

export const toolNameOf = (capability: string) => capability.replace(/\./g, "_")

export type DeviceToolContext = { actor: Actor; tenant: { id: string; settings?: any; [k: string]: any }; activeModules: Set<string> }

/** Why the signed-in person cannot use a tool in this business, or null when they can. */
export function toolDenial(cap: Capability<any> | undefined, x: DeviceToolContext): string | null {
  if (!cap) return "not_available_yet"
  if (cap.action !== "read" || DEVICE_TOOL_FORBIDDEN.test(cap.name)) return "not_read_only"
  if (!isCapabilityEnabled(cap)) return "feature_disabled"
  if (cap.platformOnly) return "platform_only"
  if (!scopeVerdict(x.actor, cap, "direct").ok) return "missing_scope"
  if (cap.tenantScoped) {
    if (!hasRole(x.actor, x.tenant.id, cap.minRole)) return "role_too_low"
    if (vendorScopeIn(x.actor, x.tenant.id) && !cap.vendorAware) return "vendor_seat"
    if (cap.permission && !hasPermission(x.actor, x.tenant as any, cap.permission)) return "missing_permission"
    const mod = moduleOfCapability(cap.name)
    if (mod && !x.activeModules.has(mod.id)) return "module_inactive"
  }
  return null
}

/** The tools for this person in this business, plus the ones withheld and why. */
export function deviceTools(x: DeviceToolContext) {
  const tools: any[] = []
  const unavailable: Array<{ capability: string; reason: string }> = []
  for (const name of DEVICE_TOOL_CAPABILITIES) {
    const cap = getCapability(name)
    const why = toolDenial(cap, x)
    if (why) { unavailable.push({ capability: name, reason: why }); continue }
    const d = describeCapability(cap!)
    tools.push({
      name: toolNameOf(name), capability: name, title: d.title, description: d.description, input_schema: d.input_schema,
      returns_untrusted_content: d.returns_untrusted_content, tenant_scoped: d.tenant_scoped,
      invoke: { method: "POST", path: `/sedra/app/invoke/${name}`, body: { tenant: "{tenant}", input: "<tool arguments>" } },
    })
  }
  return { tools, unavailable }
}
