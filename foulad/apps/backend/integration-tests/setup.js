const { MetadataStorage } = require("@medusajs/framework/mikro-orm/core")

MetadataStorage.clear()

// Medusa's scheduled jobs (every 5 minutes, every minute, ...) must not run inside an integration test server: they race
// the tests (see src/lib/foulad/jobs.ts). Tests that exercise a job call its handler directly. Never set in production.
if (String(process.env.TEST_TYPE || "").startsWith("integration")) process.env.SEDRA_DISABLE_SCHEDULED_JOBS = "1"

// Real merchant accounting activation is off by default in every environment (approval gate). The suites exercise the ledger
// paths of real merchants, so tests opt in; erp-auto-provisioning.spec.ts proves the default is off without it. Never set in production
// until the owner approves activation.
if (process.env.SEDRA_ERP_REAL_MERCHANT_ACTIVATION === undefined) process.env.SEDRA_ERP_REAL_MERCHANT_ACTIVATION = "1"

// Test-only restricted database pool for concurrency runs. The Medusa test runner ignores DB_POOL_MAX (medusa-config.ts applies it only
// in production) and gives the knex pool its default size, so a small pool is never exercised. With SEDRA_IT_DB_POOL_MAX=<n> (1 to 20)
// every connection the application makes through the shared knex connection is capped at n, and DB_POOL_MAX follows so the code that sizes
// itself from it (per-payment lock holder slots) sees the same value. Unset: nothing changes. Read only in integration runs.
if (String(process.env.TEST_TYPE || "").startsWith("integration") && process.env.SEDRA_IT_DB_POOL_MAX) {
  const max = Number(process.env.SEDRA_IT_DB_POOL_MAX)
  if (!Number.isInteger(max) || max < 1 || max > 20) throw new Error("SEDRA_IT_DB_POOL_MAX must be an integer from 1 to 20")
  const { configManager } = require("@medusajs/framework/config")
  const load = configManager.loadConfig.bind(configManager)
  configManager.loadConfig = (args) => {
    const out = load(args)
    const project = configManager.config.projectConfig
    project.databaseDriverOptions = { ...(project.databaseDriverOptions ?? {}), pool: { min: Math.min(1, max), max } }
    process.env.DB_POOL_MAX = String(max)
    return out
  }
}
