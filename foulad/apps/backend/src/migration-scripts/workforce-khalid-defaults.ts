import type { MedusaContainer } from "@medusajs/framework/types"
import "../lib/foulad/capabilities"
import { applyWorkforceDefaultsTo } from "../lib/foulad/workforce/defaults"

/**
 * Round 1 of the specialist intelligence layer (Khalid): gives every existing business the default settings of the new
 * Khalid skills. The defaults are only ever created where a business has no stored setting for the skill (a manager's
 * on or off, and any stored parameters, are never touched), so the seven earlier skills are reported as kept. New
 * businesses get them when they are created. Skills still run only while the living_workforce switch is on. Runs once on
 * deploy and never fails it; the admin action POST /sedra/app/admin/workforce/defaults does the same on demand.
 */
export default async function workforceKhalidDefaults({ container }: { container: MedusaContainer }) {
  const log = container.resolve("logger")
  try {
    const r: any = await applyWorkforceDefaultsTo(container, { all: true }, { mode: "apply", actorId: "system:migration:khalid-round-1" })
    log.info(`[sedra] workforce khalid defaults ${JSON.stringify(r.skipped ? { skipped: r.skipped } : r.totals ?? {})}`)
  } catch (e: any) {
    log.warn(`[sedra] workforce khalid defaults stopped: ${String(e?.code ?? e?.name ?? "Error").slice(0, 40)}`)
  }
}
