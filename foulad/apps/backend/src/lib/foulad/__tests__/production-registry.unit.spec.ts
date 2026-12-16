jest.mock("../scope", () => ({ TenantScope: {}, tenantCategoryIds: jest.fn(), scopedProductIds: jest.fn(), assertScopedProduct: jest.fn(), assertScopedOrder: jest.fn(), vendorOrderShares: jest.fn(), vendorProductIds: jest.fn() }))
import fs from "fs"
import path from "path"
import {
  DECLARED_DEFAULTS,
  PROBES,
  REGISTRY_DOC,
  constraintReport,
  renderRegistry,
  scanEnvNames,
  scanJobs,
  withEnv,
} from "../production-registry"
import { ENV, JOB_GATES, NOT_ENV, EXTERNAL } from "../production-registry-data"
import { FEATURE_FLAGS, featureEnv } from "../feature-flags"

const SRC = path.resolve(__dirname, "../../..")

describe("production capability registry", () => {
  it("docs/capability-matrix.md equals what the code generates (run `npm run docs:registry` to update)", () => {
    const generated = renderRegistry()
    if (process.env.REGISTRY_UPDATE === "1") fs.writeFileSync(REGISTRY_DOC, generated)
    expect(fs.readFileSync(REGISTRY_DOC, "utf8")).toBe(generated)
  })

  it("is deterministic and independent of the test runner's environment", () => {
    const a = renderRegistry()
    const b = withEnv({ SEDRA_ERP_REAL_MERCHANT_ACTIVATION: "1", SEDRA_ACT_AS_ENABLED: "1", SEDRA_CUSTOMER_AUTH_V2: "0", NODE_ENV: "test" }, () => renderRegistry())
    expect(b).toBe(a)
  })

  it("classifies every environment variable the source reads, and nothing stale", () => {
    const found = [...scanEnvNames().keys()]
    const unclassified = found.filter((n) => !ENV[n] && !NOT_ENV[n])
    expect(unclassified).toEqual([])
    const stale = Object.keys(ENV).filter((n) => !found.includes(n))
    expect(stale).toEqual([])
    expect(Object.keys(NOT_ENV).filter((n) => !found.includes(n))).toEqual([])
    expect(Object.keys(ENV).filter((n) => NOT_ENV[n])).toEqual([])
  })

  it("gives every activation and kill switch a code default", () => {
    const missing = Object.entries(ENV)
      .filter(([n, i]) => (i.kind === "activation" || i.kind === "kill_switch") && !PROBES[n] && !DECLARED_DEFAULTS[n] && !FEATURE_FLAGS.some((f) => featureEnv(f) === n))
      .map(([n]) => n)
    expect(missing).toEqual([])
    for (const n of Object.keys(PROBES)) expect(ENV[n]).toBeDefined()
    for (const f of FEATURE_FLAGS) expect(ENV[featureEnv(f)]?.kind).toBe("kill_switch")
  })

  it("anchors every declared default in its source file", () => {
    for (const [n, d] of Object.entries(DECLARED_DEFAULTS)) {
      expect(ENV[n]).toBeDefined()
      expect({ n, ok: d.pattern.test(fs.readFileSync(path.join(SRC, d.file), "utf8")) }).toEqual({ n, ok: true })
    }
  })

  it("covers every scheduled job with a gate note", () => {
    const jobs = scanJobs().map((j) => j.name)
    expect(jobs.length).toBeGreaterThan(15)
    expect(jobs.filter((j) => !JOB_GATES[j])).toEqual([])
    expect(Object.keys(JOB_GATES).filter((j) => !jobs.includes(j))).toEqual([])
    expect(fs.readdirSync(path.join(SRC, "jobs")).filter((f) => f.endsWith(".ts")).length).toBe(jobs.length)
  })

  it("names only environment variables that exist in the code in the external dependency table", () => {
    const found = new Set(scanEnvNames().keys())
    for (const x of EXTERNAL) for (const c of x.credentials) for (const m of c.match(/\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/g) ?? []) expect({ m, ok: found.has(m) }).toEqual({ m, ok: true })
  })

  it("reports every standing constraint", () => {
    const r = constraintReport()
    expect(r.map((c) => c.id)).toHaveLength(14)
    for (const c of r) expect(["yes", "NO", "conditional"]).toContain(c.conforms)
  })
})
