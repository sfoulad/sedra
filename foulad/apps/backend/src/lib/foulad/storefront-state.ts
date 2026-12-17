import crypto from "crypto"
import { WEBSITE_MODULE } from "../../modules/website"
import { storefrontCacheVersion, withExtras } from "./storefront-cache-version"
import { commercialState } from "./onboarding/verification"
import { FouladError } from "./errors"
import type { PublishedState } from "./website-availability"

type C = any

/**
 * Live publication, suspension and commercial state of a storefront (GET /store/sedra/storefront-state).
 *
 * The storefront Worker reads this ONCE per page view (every HTML route, not static assets, with or without the HTML
 * cache) before it renders or serves anything, and treats its own cached tenant and site reads as non-authoritative
 * for whether the site is public. So nothing here is memoised or cached (the response is no-store and the Worker has no
 * edge rule for the path). The only reuse is single flight: requests that arrive while a computation for the same
 * storefront is running share it, so a burst costs one set of queries. Single flight is trailing-only: a request that
 * arrives after an unpublish or suspension has committed can still share ONE computation that started before the commit
 * and answer with its pre-commit result. That is bounded by one computation, which STATE_TIMEOUT_MS caps at 1.5 s (a
 * normal one is a few milliseconds); the next request after it settles starts a fresh computation. It is never a stored
 * answer and never more than one computation old.
 *
 * Read live on every call, each part one unique-key lookup (sales channel link, tenant primary key, website by
 * tenant_id, verification by tenant_id; the enforcement policy is one more small read, not memoised, the same one the
 * checkout gate makes, and only affects the commercial lock, which does not take the site offline):
 * - suspension of the business: tenant.status, in storeTenant, which answers 403 for a suspended business, so a
 *   suspended business has no state at all and the Worker fails closed (store-offline 503);
 * - publication: never_published / live / unpublished (website.unpublish; `published_version` and `unpublished_at` of the
 *   website row, the same read the checkout gate uses);
 * - the commercial lock: `commercialState` (verification status, enforcement policy, licence grace, test business). A
 *   lock blocks checkout and commercial transactions; it does not take the public site offline;
 * - `live_version`: an HMAC (server secret, see liveVersionKey) of exactly those live parts (publication, lock, tenant
 *   status). The response carries NO lock state: no `can_transact`, no reason, no verification status. The Worker keys its cached
 *   tenant, site and verification reads with it, so any change of them is a different cache key at once.
 * Only when the caller asks for it (`stamp: true`, the HTML cache): the stamp (storefrontCacheVersion: catalog, prices,
 * stock, categories, website, business record; memoised 10 s, bounded) and the public website URL, hashed with the live
 * parts into `cache_version`. null when not asked for or when the stamp cannot be computed.
 *
 * Bounded and fail closed: a computation that runs longer than STATE_TIMEOUT_MS, or that would exceed
 * STATE_MAX_CONCURRENT computations at once in this process, answers 503 `unavailable` (reason
 * `storefront_state_timeout` / `storefront_state_busy`), never a previous value. A failure to read publication or the
 * commercial state is an error (500), never a guessed "live": the Worker fails closed.
 */
export const STATE_TIMEOUT_MS = 1_500
export const STATE_MAX_CONCURRENT = 64
/** The public answer: what the Worker needs and nothing about the commercial lock, verification or the business's status. */
export type StorefrontState = { state: PublishedState; cache_version: string | null; live_version: string }

/**
 * `live_version` is public, so it must not let anyone recover the lock reason, the verification status or the business
 * status from it. It is an HMAC-SHA256 under a key derived (domain separated) from a server secret that is already
 * required in production (APP_JWT_SECRET, else JWT_SECRET; the same source media-library.ts and verification.ts derive their
 * signing keys from). Without a configured secret in production it fails closed (503 `unavailable`, the Worker serves the
 * store-offline page); outside production the repository's dev fallback applies. Rotating the secret only changes every
 * version once (a cache miss), nothing else.
 */
export const LIVE_VERSION_LABEL = "sedra-storefront-live-version-v1"
export function liveVersionKey(env: Record<string, string | undefined> = process.env) {
  const secret = env.APP_JWT_SECRET || env.JWT_SECRET
  if (!secret && env.NODE_ENV === "production") throw new FouladError("unavailable", "The storefront state is not available", { reason: "storefront_state_unconfigured" })
  return crypto.createHmac("sha256", secret || "dev-only-jwt_secret").update(LIVE_VERSION_LABEL).digest()
}
export const liveVersionOf = (parts: string[], env: Record<string, string | undefined> = process.env) =>
  crypto.createHmac("sha256", liveVersionKey(env)).update(parts.join(";")).digest("hex").slice(0, 32)

const flights = new Map<string, Promise<StorefrontState>>()
let running = 0

const ts = (v: unknown) => (v ? String(new Date(v as any).getTime()) : "")

/** Exposed for tests. */
export function resetStateFlights() {
  flights.clear()
  running = 0
}

export function publicationOf(site: { published_version?: number | null; unpublished_at?: unknown } | undefined | null): PublishedState {
  return !site || !(Number(site.published_version) > 0) ? "never_published" : site.unpublished_at ? "unpublished" : "live"
}

/**
 * `resolveTenant` is the request's tenant resolution (storeTenant: 403 for a suspended business); it runs inside the
 * flight, so a burst shares it too. `websiteUrl` is only called when `stamp` is true.
 */
export function storefrontState(c: C, salesChannelIds: string[], resolveTenant: () => Promise<any>, websiteUrl: (tenant: any) => Promise<string | null>, opts: { stamp: boolean }): Promise<StorefrontState> {
  const key = `${[...salesChannelIds].sort().join(",")}|${opts.stamp ? "s" : "l"}`
  const running_ = flights.get(key)
  if (running_) return running_
  if (running >= STATE_MAX_CONCURRENT) return Promise.reject(new FouladError("unavailable", "The storefront state is busy", { reason: "storefront_state_busy" }))
  const work = (async () => {
    const tenant = await resolveTenant()
    const [[site], commercial, stamp, url] = await Promise.all([
      c.resolve(WEBSITE_MODULE).listWebsites({ tenant_id: tenant.id }, { take: 1, select: ["id", "published_version", "unpublished_at"] }),
      commercialState(c, tenant),
      opts.stamp ? storefrontCacheVersion(c, tenant, salesChannelIds) : Promise.resolve(null),
      opts.stamp ? websiteUrl(tenant) : Promise.resolve(null),
    ])
    const state = publicationOf(site)
    const parts = [state, String(site?.published_version ?? ""), ts(site?.unpublished_at), String(commercial.can_transact), String(commercial.reason), String(commercial.verification_status), tenant.status ?? ""]
    const live = liveVersionOf(parts)
    return { state, cache_version: opts.stamp ? withExtras(stamp, [url, live]) : null, live_version: live }
  })()
  // The guard counts computations that are really running, including one that timed out below and is still finishing.
  running++
  const done = () => { running-- }
  work.then(done, done)
  let timer: ReturnType<typeof setTimeout>
  const limit = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new FouladError("unavailable", "The storefront state could not be read in time", { reason: "storefront_state_timeout" })), STATE_TIMEOUT_MS) })
  const p = Promise.race([work, limit]).finally(() => { clearTimeout(timer); flights.delete(key) })
  flights.set(key, p)
  return p
}
