const { MetadataStorage } = require("@medusajs/framework/mikro-orm/core")

MetadataStorage.clear()

// Medusa's scheduled jobs (every 5 minutes, every minute, ...) must not run inside an integration test server: they race
// the tests (see src/lib/foulad/jobs.ts). Tests that exercise a job call its handler directly. Never set in production.
if (String(process.env.TEST_TYPE || "").startsWith("integration")) process.env.SEDRA_DISABLE_SCHEDULED_JOBS = "1"
