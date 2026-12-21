/**
 * Smart Placement benchmark script (bench/placement-bench.mjs): parsing, statistics and the production-host guard.
 *   node --test test/unit/placement-bench.test.mjs
 */
import test from "node:test"
import assert from "node:assert/strict"
import { assertBenchTarget, parseServerTiming, colo, quantile, summarise } from "../../bench/placement-bench.mjs"

test("production storefront hosts are refused; benchmark Workers are accepted", () => {
  for (const u of ["https://sedra.one/shop", "https://market.sedra.one", "https://foulad.sedra.one", "https://sites.sedra.one", "https://foulad-os-store-foulad.acct.workers.dev", "https://sedra-sites.acct.workers.dev", "http://sedra-bench-placement-on.acct.workers.dev"]) {
    assert.throws(() => assertBenchTarget(u), u)
  }
  assert.equal(assertBenchTarget("https://sedra-bench-placement-on.acct.workers.dev").hostname, "sedra-bench-placement-on.acct.workers.dev")
})

test("Server-Timing, colo and quantiles", () => {
  const st = parseServerTiming('core-tenant;dur=12;desc="miss", html;desc="bypass", cache;desc="miss", core;dur=40, total;dur=55')
  assert.deepEqual(st, { html: "bypass", cache: "miss", core: 40, total: 55 })
  assert.equal(colo("8f1c2d3e4f5a6b7c-BAH"), "BAH")
  assert.equal(colo(null), null)
  assert.equal(quantile([1, 2, 3, 4], 0.5), 2.5)
  assert.equal(quantile([], 0.5), null)
})

test("summary per target and path counts errors, colos and placement", () => {
  const s = (target, status, ttfb, c, p) => ({ target, path: "/", status, ttfb, total: ttfb + 5, colo: c, placement: p, st: { total: 10, core: 8 } })
  const rows = summarise([s("on", 200, 100, "BAH", "remote-AMS"), s("on", 200, 120, "BAH", "remote-AMS"), s("on", 0, null, null, null), s("off", 200, 300, "BAH", null)])
  const on = rows.find((r) => r.target === "on")
  assert.equal(on.n, 3)
  assert.equal(on.errors, 1)
  assert.equal(on.ttfb_p50, 110)
  assert.match(on.colos, /BAH:2/)
  assert.match(on.placement, /remote-AMS:2/)
  assert.equal(rows.find((r) => r.target === "off").ttfb_p50, 300)
})
