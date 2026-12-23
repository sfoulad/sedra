import fs from "node:fs"
import path from "node:path"
import { ERP_EVENT_TYPES } from "../erp/events"
import { PURCHASE_ORDER_EVENT_TYPES } from "../erp/purchase-order-contract"
import { ALLOCATION_EVENT_TYPES } from "../erp/bank-allocation-state"

/**
 * The outbox `type` column is an enum with a database check constraint (foulad_erp_outbox_type_check). Two branches that each add values
 * must end with the UNION, in the model and in the newest migration that rewrites the constraint. Read from source on purpose: no database.
 */
const MODULE = path.resolve(__dirname, "..", "..", "..", "modules", "erp")
const quoted = (s: string, q: string) => [...s.matchAll(new RegExp(`${q}([^${q}]+)${q}`, "g"))].map((m) => m[1])
const modelTypes = quoted(/type: model\.enum\(\[(.*?)\]/s.exec(fs.readFileSync(path.join(MODULE, "models", "erp-outbox-event.ts"), "utf8"))![1], '"')

const constraintMigrations = fs.readdirSync(path.join(MODULE, "migrations")).filter((f) => /^Migration\d+\.ts$/.test(f) && fs.readFileSync(path.join(MODULE, "migrations", f), "utf8").includes("foulad_erp_outbox_type_check")).sort()
const newest = fs.readFileSync(path.join(MODULE, "migrations", constraintMigrations[constraintMigrations.length - 1]), "utf8")
const upSql = /async up\(\)[\s\S]*?async down\(\)/.exec(newest)![0]

describe("erp outbox type enum", () => {
  it("has no duplicates", () => {
    expect(new Set(modelTypes).size).toBe(modelTypes.length)
  })
  it("is the union of every event type Core can enqueue, the purchase-order events and the bank allocation events", () => {
    for (const t of [...ERP_EVENT_TYPES, ...PURCHASE_ORDER_EVENT_TYPES, ...ALLOCATION_EVENT_TYPES]) expect(modelTypes).toContain(t)
  })
  it("matches the check constraint of the newest migration that rewrites it, value for value", () => {
    expect(quoted(/check\("type" in \((.*?)\)\)/s.exec(upSql)![1], "'")).toEqual(modelTypes)
  })
})
