import { loadEnv, defineConfig, Modules } from "@medusajs/framework/utils"
import { isProductionRuntime } from "./src/lib/foulad/runtime-env"

loadEnv(process.env.NODE_ENV || "development", process.cwd())

const env = (k: string) => process.env[k]
// Fail closed: Railway deployments count as production whatever NODE_ENV says (src/lib/foulad/runtime-env.ts).
const isProd = isProductionRuntime()

/** Minimum length of a production signing secret (Railway's are 64 characters). */
const MIN_SECRET_LENGTH = 32

/**
 * Secrets are mandatory in production. We refuse to boot with Medusa's
 * well-known "supersecret" defaults, or with a short secret, so an admin can
 * never be exposed with default or guessable signing keys.
 */
function secret(name: string): string {
  const v = env(name)
  if (!v || v === "supersecret" || v.length < MIN_SECRET_LENGTH) {
    if (isProd) throw new Error(`[foulad-os] ${name} must be set in production (${MIN_SECRET_LENGTH}+ characters)`)
    return v && v !== "supersecret" ? v : `dev-only-${name.toLowerCase()}`
  }
  return v
}

// Sedra app sessions and media upload tokens are signed with APP_JWT_SECRET when it is set: never a short one.
if (isProd && env("APP_JWT_SECRET") !== undefined && (env("APP_JWT_SECRET") ?? "").length < MIN_SECRET_LENGTH) {
  throw new Error(`[foulad-os] APP_JWT_SECRET must be ${MIN_SECRET_LENGTH}+ characters in production (or unset)`)
}

const redisUrl = env("REDIS_URL")

// Redis-backed infrastructure modules (event bus, workflow engine, locking,
// cache). Without REDIS_URL Medusa falls back to in-memory implementations,
// which is fine for tests and single-process local development only.
const redisModules = redisUrl
  ? [
      { resolve: "@medusajs/medusa/event-bus-redis", options: { redisUrl } },
      {
        resolve: "@medusajs/medusa/workflow-engine-redis",
        options: { redis: { redisUrl } },
      },
      {
        resolve: "@medusajs/medusa/locking",
        options: {
          providers: [
            {
              id: "locking-redis",
              resolve: "@medusajs/medusa/locking-redis",
              is_default: true,
              options: { redisUrl },
            },
          ],
        },
      },
      { resolve: "@medusajs/medusa/cache-redis", options: { redisUrl } },
    ]
  : []

// Cloudflare R2 through Medusa's S3 file provider when credentials exist,
// local disk otherwise (local disk is NOT persistent on Railway).
const fileModule = env("S3_BUCKET")
  ? {
      resolve: "@medusajs/medusa/file",
      options: {
        providers: [
          {
            id: "s3",
            resolve: "@medusajs/medusa/file-s3",
            options: {
              file_url: env("S3_FILE_URL"),
              access_key_id: env("S3_ACCESS_KEY_ID"),
              secret_access_key: env("S3_SECRET_ACCESS_KEY"),
              region: env("S3_REGION") || "auto",
              bucket: env("S3_BUCKET"),
              endpoint: env("S3_ENDPOINT"),
              prefix: env("S3_PREFIX") || "media/",
              additional_client_config: { forcePathStyle: true },
            },
          },
        ],
      },
    }
  : null

// Customer/staff password sign-in. App users sign in with Apple/Google through the Sedra
// identity-provider registry (src/lib/foulad/identity.ts); central SSO can be added there later.
const authProviders: any[] = [
  { resolve: "@medusajs/medusa/auth-emailpass", id: "emailpass" },
]

module.exports = defineConfig({
  projectConfig: {
    databaseUrl: env("DATABASE_URL"),
    databaseDriverOptions: isProd
      ? { pool: { min: 0, max: Math.max(4, Number(env("DB_POOL_MAX") || 5)) } }
      : undefined,
    redisUrl,
    // "shared" = API + background worker in one process (cheapest).
    // Split later into "server" and "worker" services; see docs/runbook.md.
    workerMode: (env("MEDUSA_WORKER_MODE") as any) || "shared",
    http: {
      storeCors: env("STORE_CORS") || "http://localhost:8787,http://localhost:8788",
      adminCors: env("ADMIN_CORS") || "http://localhost:9000,http://localhost:5173",
      authCors: env("AUTH_CORS") || "http://localhost:9000,http://localhost:5173",
      jwtSecret: secret("JWT_SECRET"),
      cookieSecret: secret("COOKIE_SECRET"),
    },
    cookieOptions: { sameSite: "lax", secure: isProd },
  },
  admin: {
    disable: env("DISABLE_MEDUSA_ADMIN") === "true",
    backendUrl: env("MEDUSA_BACKEND_URL"),
  },
  modules: [
    { resolve: "./src/modules/tenant" },
    { resolve: "./src/modules/agent-governance" },
    { resolve: "./src/modules/device" },
    { resolve: "./src/modules/marketplace" },
    { resolve: "./src/modules/app-access" },
    { resolve: "./src/modules/business" },
    { resolve: "./src/modules/booking" },
    { resolve: "./src/modules/website" },
    { resolve: "./src/modules/billing" },
    { resolve: "./src/modules/merchant-payments" },
    { resolve: "./src/modules/onboarding" },
    { resolve: "./src/modules/address" },
    { resolve: "./src/modules/business-memory" },
    { resolve: "./src/modules/ai-execution" },
    { resolve: "./src/modules/commerce-calendar" },
    { resolve: "./src/modules/campaign" },
    { resolve: "./src/modules/workforce" },
    { resolve: "./src/modules/erp" },
    { resolve: "./src/modules/helpdesk" },
    {
      resolve: "@medusajs/medusa/payment",
      options: {
        providers: [
          // Sedra sandbox: provider id pp_sedra_sandbox (webhooks: /hooks/payment/sedra_sandbox).
          {
            resolve: "./src/modules/payment-sedra",
            id: "sandbox",
            options: { webhookSecret: env("SANDBOX_PAYMENT_WEBHOOK_SECRET") },
          },
          // Merchant gateways (each business's own credentials): pp_{tap|credimax|benefit}[-sandbox]_sedra.
          { resolve: "./src/modules/payment-gateways", id: "sedra" },
          // Legacy id pp_foulad-sandbox_foulad-sandbox, kept so existing carts and payments keep working.
          {
            resolve: "./src/modules/payment-sandbox",
            id: "foulad-sandbox",
            options: { webhookSecret: env("SANDBOX_PAYMENT_WEBHOOK_SECRET") },
          },
        ],
      },
    },
    // VAT only for VAT-registered businesses: tp_sedra_vat (src/modules/tax-sedra). Registered before the Bahrain tax
    // region points at it (next release), so no serving build meets a provider it does not know.
    // tp_system stays registered (built in): the region uses it until the switch, and for a rollback.
    { resolve: "@medusajs/medusa/tax", options: { providers: [{ resolve: "./src/modules/tax-sedra", id: "vat" }] } },
    { resolve: "@medusajs/medusa/auth", options: { providers: authProviders } },
    ...redisModules,
    ...(fileModule ? [fileModule] : []),
  ],
})
