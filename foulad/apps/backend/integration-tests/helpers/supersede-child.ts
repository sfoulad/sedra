/**
 * Runs one supersede in its own OS process against the test database and then freezes at the requested commit boundary, so the parent can kill it
 * with SIGKILL. Only the services the correction reads are provided, straight from the tables.
 */
import { ContainerRegistrationKeys, ModulesSdkUtils } from "@medusajs/framework/utils"
import { ERP_MODULE } from "../../src/modules/erp"
import { TENANT_MODULE } from "../../src/modules/tenant"
import { supersedeBlockedEvent } from "../../src/lib/foulad/erp/supersede"
import { interruptible } from "./interrupt"

async function main() {
  const { connection, at, input } = JSON.parse(process.env.SUPERSEDE_CHILD!)
  const pg: any = ModulesSdkUtils.createPgConnection({ clientUrl: connection })
  const first = async (sql: string, v: string) => (await pg.raw(sql, [v])).rows
  const services: Record<string, any> = {
    [ERP_MODULE]: {
      listErpOutboxEvents: (f: any) => first("select * from foulad_erp_outbox where event_id = ? and deleted_at is null", f.event_id),
      listErpBusinesses: (f: any) => first("select * from foulad_erp_business where tenant_id = ? and deleted_at is null", f.tenant_id),
    },
    [TENANT_MODULE]: { listTenants: (f: any) => first("select * from foulad_tenant where id = ? and deleted_at is null", f.id) },
  }
  const real = { resolve: (k: string) => (k === ContainerRegistrationKeys.PG_CONNECTION ? pg : k === "logger" ? console : services[k] ?? {}) }
  const { container } = interruptible(real, at, async () => {
    process.stdout.write("STOPPED\n")
    await new Promise(() => setInterval(() => {}, 1000))
  })
  await supersedeBlockedEvent(container, { ...input, closedPeriods: async () => [] })
  process.stdout.write("FINISHED\n")
  process.exit(0)
}

main().catch((e) => {
  process.stdout.write(`FAILED ${e?.message}\n`)
  process.exit(1)
})
