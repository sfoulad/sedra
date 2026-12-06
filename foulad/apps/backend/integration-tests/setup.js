const { MetadataStorage } = require("@medusajs/framework/mikro-orm/core")

MetadataStorage.clear()

// Medusa's scheduled jobs (every 5 minutes, every minute, ...) must not run inside an integration test server: they race
// the tests (see src/lib/foulad/jobs.ts). Tests that exercise a job call its handler directly. Never set in production.
if (String(process.env.TEST_TYPE || "").startsWith("integration")) process.env.SEDRA_DISABLE_SCHEDULED_JOBS = "1"

// Real merchant accounting activation is off by default in every environment (approval gate). The suites exercise the ledger
// paths of real merchants, so tests opt in; erp-auto-provisioning.spec.ts proves the default is off without it. Never set in production
// until the owner approves activation.
if (process.env.SEDRA_ERP_REAL_MERCHANT_ACTIVATION === undefined) process.env.SEDRA_ERP_REAL_MERCHANT_ACTIVATION = "1"
