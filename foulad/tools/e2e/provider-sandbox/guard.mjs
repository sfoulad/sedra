/**
 * Safety guard of the provider sandbox runner. Pure functions plus one fetch wrapper; nothing here reads a credential
 * value into output. Refusals carry a code and a SUBJECT (an environment variable name, a host or a handle), never a
 * value taken from a credential variable.
 *
 * Deny by default: a host must be on provider-hosts.json (test hosts only). Tap and CrediMax use one host for test
 * and live, so the host is necessary but not sufficient: the account must also carry test evidence (Tap sk_test_ and
 * pk_test_ keys, a CrediMax merchant id starting with TEST) and be in sandbox mode. Only BENEFIT is told apart by host.
 */
import fs from "node:fs"
import path from "node:path"
import { spawnSync } from "node:child_process"
import { isPermanentQaBusiness, isRealBusiness } from "../qa-allowlist.mjs"

const HOSTS = JSON.parse(fs.readFileSync(new URL("./provider-hosts.json", import.meta.url), "utf8"))
export const PROVIDERS = Object.freeze(["tap", "credimax", "benefit"])
export const MODES = Object.freeze(["plan", "standin", "provider"])

/** Credential variables per provider (names only). `required` ones must be present for a provider-sandbox run. */
export const CREDENTIAL_VARS = Object.freeze({
  tap: { required: ["SANDBOX_TAP_SECRET_KEY", "SANDBOX_TAP_PUBLISHABLE_KEY"], optional: [] },
  credimax: { required: ["SANDBOX_CREDIMAX_MERCHANT_ID", "SANDBOX_CREDIMAX_API_PASSWORD"], optional: ["SANDBOX_CREDIMAX_WEBHOOK_SECRET"] },
  benefit: { required: ["SANDBOX_BENEFIT_TRANPORTAL_ID", "SANDBOX_BENEFIT_TRANPORTAL_PASSWORD", "SANDBOX_BENEFIT_RESOURCE_KEY"], optional: [] },
})
export const CONTROL_VARS = Object.freeze(["SEDRA_SANDBOX_BACKEND_URL", "SEDRA_SANDBOX_MERCHANTS", "SEDRA_SANDBOX_SYNTHETIC_MERCHANTS", "SEDRA_SANDBOX_ACCOUNT_MODE", "SEDRA_SANDBOX_ENV_FILE", "SEDRA_SANDBOX_EVIDENCE_DIR"])
/** The only names the local env file may define. Anything else (for example a production secret) is refused. */
export const ENV_FILE_NAMES = Object.freeze([...Object.values(CREDENTIAL_VARS).flatMap((c) => [...c.required, ...c.optional]), ...CONTROL_VARS])

/** Provider host overrides the backend honours for local stand-ins only. */
export const STANDIN_OVERRIDES = Object.freeze({ tap: ["TAP_API_URL"], credimax: ["CREDIMAX_API_BASE"], benefit: ["BENEFIT_SANDBOX_HOST", "BENEFIT_LIVE_HOST"] })
/** Names that belong to production or to live payments. Their presence in the runner's environment is a refusal. */
const PRODUCTION_NAMES = Object.freeze(["SEDRA_SECRETS_KEY", "SEDRA_LIVE_PAYMENTS_ENABLED", "SEDRA_LIVE_PAYMENTS_BUSINESSES", "SEDRA_LIVE_PAYMENT_MAX", "BENEFIT_LIVE_HOST"])
const PRODUCTION_PREFIXES = Object.freeze(["RAILWAY_"])
const BACKEND_URL_NAMES = Object.freeze(["BASE_URL", "TARGET_URL", "BACKEND_URL", "API_URL", "SEDRA_API_URL", "SEDRA_PUBLIC_API_URL", "SEDRA_SANDBOX_BACKEND_URL"])
const PRODUCTION_HOST = /(^|\.)(sedra\.one|foulad\.[a-z.]+|railway\.app|railway\.internal|workers\.dev)$/i
// Any mention of a production host anywhere in the value (userinfo, path) counts as production-looking.
const PRODUCTION_MENTION = /(sedra\.one|railway\.(app|internal)|workers\.dev)/i
const LIVE_KEY = /(?<![A-Za-z0-9])[a-z]{2,3}_live_[A-Za-z0-9]{4,}/
const REAL_SYNTHETIC_DENY = /foulad|midad|sedra[-_ ]?market|marketplace|noqat|arab-backup/i
const LOOPBACK = new Set(["localhost", "127.0.0.1", "::1"])

const refuse = (code, subject, message) => ({ code, subject, message })

/** Strict URL parse: returns null when it is not an absolute http(s) URL. */
export function parseUrl(raw) {
  try { const u = new URL(String(raw)); return u.protocol === "http:" || u.protocol === "https:" ? u : null } catch { return null }
}
const hostOf = (u) => u.hostname.replace(/^\[|\]$/g, "").toLowerCase()
export const isLoopbackUrl = (raw) => { const u = parseUrl(raw); return !!u && !u.username && !u.password && LOOPBACK.has(hostOf(u)) }

/**
 * Host allowlist decision for one provider and one URL. Returns null when allowed, else a refusal.
 * Lookalikes (suffix tricks, userinfo, trailing dot, http, explicit ports, other labels) are all refused.
 */
export function hostRefusal(provider, raw) {
  const spec = HOSTS[provider]
  if (!spec) return refuse("provider_unknown", String(provider), "Not a known provider")
  const u = parseUrl(raw)
  if (!u) return refuse("host_not_allowlisted", "unparsable_url", "The URL cannot be parsed")
  const subject = u.hostname
  if (u.protocol !== "https:") return refuse("host_not_allowlisted", subject, "Provider test hosts are reached over https only")
  if (u.username || u.password) return refuse("host_not_allowlisted", subject, "URLs with user information are refused")
  if (u.port && u.port !== "443") return refuse("host_not_allowlisted", subject, "Non-default ports are refused")
  const h = hostOf(u)
  if (h.endsWith(".")) return refuse("host_not_allowlisted", subject, "Trailing-dot hosts are refused")
  const ok = spec.host ? h === spec.host : new RegExp(spec.host_pattern).test(h)
  return ok ? null : refuse("host_not_allowlisted", subject, `Host is not on the ${provider} test allowlist`)
}
/** Which provider (if any) a URL's host belongs to on the allowlist. */
export const providerOfHost = (raw) => PROVIDERS.find((p) => !hostRefusal(p, raw)) ?? null

/** Account-mode evidence per provider. Reads credential values only to test a prefix; values are never returned. */
export function credentialRefusals(provider, env) {
  const out = []
  const c = CREDENTIAL_VARS[provider]
  for (const n of c.required) if (!env[n]) out.push(refuse("credential_missing", n, "Required sandbox variable is not set"))
  if (provider === "tap") {
    if (env.SANDBOX_TAP_SECRET_KEY && !/^sk_test_/.test(env.SANDBOX_TAP_SECRET_KEY)) out.push(refuse("not_test_credential", "SANDBOX_TAP_SECRET_KEY", "Tap sandbox needs an sk_test_ key"))
    if (env.SANDBOX_TAP_PUBLISHABLE_KEY && !/^pk_test_/.test(env.SANDBOX_TAP_PUBLISHABLE_KEY)) out.push(refuse("not_test_credential", "SANDBOX_TAP_PUBLISHABLE_KEY", "Tap sandbox needs a pk_test_ key"))
  }
  if (provider === "credimax" && env.SANDBOX_CREDIMAX_MERCHANT_ID && !/^TEST/i.test(env.SANDBOX_CREDIMAX_MERCHANT_ID)) out.push(refuse("not_test_credential", "SANDBOX_CREDIMAX_MERCHANT_ID", "CrediMax sandbox needs a TEST merchant id"))
  return out
}

/** Merchants: permanent QA fixtures only, never a real business, and each must carry the synthetic marker. */
export function merchantRefusals(merchants, markers, { needMarker }) {
  const out = []
  if (!merchants.length) out.push(refuse("merchant_missing", "SEDRA_SANDBOX_MERCHANTS", "At least one synthetic merchant is required"))
  for (const h of merchants) {
    if (isRealBusiness(h) || REAL_SYNTHETIC_DENY.test(h)) out.push(refuse("merchant_not_synthetic", h, "A real business can never be used"))
    else if (!isPermanentQaBusiness(h)) out.push(refuse("merchant_not_synthetic", h, "Only the permanent QA businesses (qa-shop, qa-market, qa-sedra-app-1) may be used"))
    else if (needMarker && !markers.includes(h)) out.push(refuse("synthetic_marker_missing", h, "List the handle in SEDRA_SANDBOX_SYNTHETIC_MERCHANTS to confirm it is a synthetic fixture"))
  }
  return out
}

const list = (v) => String(v ?? "").split(",").map((s) => s.trim()).filter(Boolean)

/**
 * The whole startup check. `env` is the merged environment (process env plus the local file). Returns
 * { ok, refusals, merchants, providers, mode }. Never throws on bad input; never includes a credential value.
 */
export function evaluateEnvironment({ env, mode, providers = PROVIDERS }) {
  const r = []
  if (!MODES.includes(mode)) return { ok: false, refusals: [refuse("mode_unknown", String(mode), "Mode must be plan, standin or provider")], merchants: [], providers: [], mode }
  const sel = providers.filter((p) => PROVIDERS.includes(p))
  if (sel.length !== providers.length) r.push(refuse("provider_unknown", providers.filter((p) => !PROVIDERS.includes(p)).join(","), "Unknown provider"))
  if (mode === "provider" && (env.CI || env.GITHUB_ACTIONS)) r.push(refuse("ci_forbidden", env.GITHUB_ACTIONS ? "GITHUB_ACTIONS" : "CI", "A run that contacts a provider never runs in CI"))

  // Isolation from production secrets and live mode.
  for (const n of PRODUCTION_NAMES) if (env[n] !== undefined && env[n] !== "") r.push(refuse("production_variable_present", n, "A production or live-payment variable is present"))
  for (const n of Object.keys(env)) if (PRODUCTION_PREFIXES.some((p) => n.startsWith(p))) r.push(refuse("production_variable_present", n, "A production platform variable is present"))
  for (const [n, v] of Object.entries(env)) if (typeof v === "string" && LIVE_KEY.test(v)) r.push(refuse("live_key_prefix", n, "A live-mode key prefix is present"))
  const acct = env.SEDRA_SANDBOX_ACCOUNT_MODE
  if (acct && acct !== "sandbox") r.push(refuse("account_mode_not_sandbox", "SEDRA_SANDBOX_ACCOUNT_MODE", "Only sandbox accounts are allowed"))
  if (mode === "provider" && acct !== "sandbox") r.push(refuse("account_mode_not_sandbox", "SEDRA_SANDBOX_ACCOUNT_MODE", "Set it to sandbox to confirm the accounts are sandbox accounts"))

  // Backend: loopback only, and never production-looking.
  for (const n of BACKEND_URL_NAMES) {
    const v = env[n]
    if (!v) continue
    const u = parseUrl(v)
    if ((u && PRODUCTION_HOST.test(hostOf(u))) || PRODUCTION_MENTION.test(String(v))) r.push(refuse("backend_production_url", n, "A production-looking backend URL is present"))
    else if (!isLoopbackUrl(v)) r.push(refuse("backend_not_loopback", n, "The backend must be a loopback address"))
  }

  // Host overrides: loopback stand-ins only, and only in standin mode.
  for (const p of sel) for (const n of STANDIN_OVERRIDES[p]) {
    const v = env[n]
    if (!v) continue
    if (mode === "provider") r.push(refuse("standin_override_outside_standin", n, "Provider host overrides are for local stand-ins only"))
    else if (mode === "standin" && !isLoopbackUrl(v)) r.push(refuse("host_not_allowlisted", n, "A stand-in override must be a loopback address"))
  }

  const merchants = list(env.SEDRA_SANDBOX_MERCHANTS ?? (mode === "plan" ? "qa-shop,qa-market" : ""))
  r.push(...merchantRefusals(merchants, list(env.SEDRA_SANDBOX_SYNTHETIC_MERCHANTS), { needMarker: mode !== "plan" }))
  if (mode === "provider") for (const p of sel) r.push(...credentialRefusals(p, env))
  return { ok: r.length === 0, refusals: r, merchants, providers: sel, mode }
}

/**
 * Minimal KEY=VALUE reader for the local env file. Only names in ENV_FILE_NAMES are accepted; any other name is
 * returned as a refusal (so a production secret pasted into the file stops the run). Values are never logged.
 */
export function parseEnvFile(text) {
  const values = {}, refusals = []
  for (const [i, raw] of String(text).split(/\r?\n/).entries()) {
    const line = raw.trim()
    if (!line || line.startsWith("#")) continue
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line)
    if (!m) { refusals.push(refuse("env_file_malformed", `line ${i + 1}`, "Expected NAME=value")); continue }
    if (!ENV_FILE_NAMES.includes(m[1])) { refusals.push(refuse("env_file_name_not_allowed", m[1], "Only sandbox variables may be set in this file")); continue }
    values[m[1]] = m[2].replace(/^(["'])(.*)\1$/, "$2")
  }
  return { values, refusals }
}

/** Reads the local env file, which must be git-ignored when it sits in a repository. */
export function loadEnvFile(file) {
  const refusals = []
  if (!fs.existsSync(file)) return { values: {}, refusals: [refuse("env_file_missing", file, "The env file does not exist")] }
  const real = fs.realpathSync(file)
  const ig = spawnSync("git", ["check-ignore", "-q", real], { cwd: path.dirname(real), encoding: "utf8" })
  if (ig.status === 1) refusals.push(refuse("env_file_not_ignored", file, "The env file is inside a repository and is not git-ignored"))
  const parsed = parseEnvFile(fs.readFileSync(real, "utf8"))
  return { values: parsed.values, refusals: [...refusals, ...parsed.refusals] }
}

/**
 * Wraps fetch so that only the given loopback origin (the local backend) and, for provider mode, allowlisted
 * provider test hosts can be reached. In plan mode pass { backend: null, providers: [] }: every call throws.
 */
export function installNetworkGuard({ backend = null, providers = [] } = {}, target = globalThis) {
  const real = target.fetch
  const origin = backend ? new URL(backend).origin : null
  target.fetch = async (input, init) => {
    const url = typeof input === "string" ? input : input?.url ?? String(input)
    const u = parseUrl(url)
    if (u && origin && u.origin === origin) return real(input, init)
    if (u && providers.some((p) => !hostRefusal(p, url))) return real(input, init)
    throw new Error(`network guard refused a request to ${u ? u.hostname : "an unparsable URL"}`)
  }
  return () => { target.fetch = real }
}
