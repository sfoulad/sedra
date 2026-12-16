/**
 * The one answer to "is this production?" for every security gate (developer sign-in, super-admin bootstrap,
 * development keys, sandbox/local stand-ins, seed defaults, cookie flags, ...). Dependency-free so medusa-config
 * can use it too.
 *
 * Fail closed: the process is production unless it is positively identified as local development:
 * - NODE_ENV is "production", or
 * - any Railway deployment variable is present (Railway injects RAILWAY_ENVIRONMENT, RAILWAY_ENVIRONMENT_ID,
 *   RAILWAY_PROJECT_ID, RAILWAY_SERVICE_ID, ... into every deployment, whatever NODE_ENV says), or
 * - NODE_ENV is anything other than "development" or "test" (including unset).
 * The Railway CLI's own credentials (RAILWAY_TOKEN, RAILWAY_API_TOKEN) are not deployment markers: a developer
 * machine that only holds a CLI token stays local. `railway run` injects deployment variables and counts as
 * production, which is intended (it carries production values).
 */
type Env = Record<string, string | undefined>

const CLI_ONLY = new Set(["RAILWAY_TOKEN", "RAILWAY_API_TOKEN"])
const LOCAL_NODE_ENVS = new Set(["development", "test"])

/** Names (never values) of the Railway deployment variables present. */
export function railwayMarkers(env: Env = process.env): string[] {
  return Object.keys(env).filter((k) => k.startsWith("RAILWAY_") && !CLI_ONLY.has(k) && !!env[k])
}

export function isProductionRuntime(env: Env = process.env): boolean {
  if (env.NODE_ENV === "production") return true
  if (railwayMarkers(env).length) return true
  return !LOCAL_NODE_ENVS.has(String(env.NODE_ENV ?? ""))
}

/** True only for a positively identified local development or test process. */
export const isLocalDevelopment = (env: Env = process.env) => !isProductionRuntime(env)
