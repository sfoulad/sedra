/** The storefront's currency precision table is a copy of Core's (money-precision.ts); this fails when they drift. */
import test from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { load } from "../helpers/harness.mjs"

const BACKEND = fileURLToPath(new URL("../../../backend/src/lib/foulad/money-precision.ts", import.meta.url))

/** Reads CURRENCY_DECIMALS and DEFAULT_CURRENCY_DECIMALS out of the backend source (it imports Core modules, so it is not loaded). */
function backendTable() {
  const src = readFileSync(BACKEND, "utf8")
  const body = /CURRENCY_DECIMALS[^=]*=\s*Object\.freeze\(\{([\s\S]*?)\}\)/.exec(src)?.[1]
  assert.ok(body, "CURRENCY_DECIMALS not found in the backend")
  const table = {}
  for (const m of body.replace(/\/\/.*$/gm, "").matchAll(/([a-z]{3}):\s*(\d)/g)) table[m[1]] = Number(m[2])
  const dflt = Number(/DEFAULT_CURRENCY_DECIMALS\s*=\s*(\d)/.exec(src)?.[1])
  return { table, dflt }
}

test("the storefront table equals the backend table", async () => {
  const { CURRENCY_DECIMALS, DEFAULT_CURRENCY_DECIMALS } = await load("currency-precision.ts")
  const b = backendTable()
  assert.ok(Object.keys(b.table).length >= 20)
  assert.deepEqual({ ...CURRENCY_DECIMALS }, b.table)
  assert.equal(DEFAULT_CURRENCY_DECIMALS, b.dflt)
})

test("prices use the currency's precision", async () => {
  const { money } = await load("i18n.ts")
  assert.match(money(1.005, "BHD", "en"), /1\.005/)
  assert.match(money(12.5, "SAR", "en"), /12\.50/)
  assert.match(money(12.5, "USD", "en"), /12\.50/)
  assert.match(money(1.234, "OMR", "en"), /1\.234/)
  assert.doesNotMatch(money(500, "JPY", "en"), /\./)
})
