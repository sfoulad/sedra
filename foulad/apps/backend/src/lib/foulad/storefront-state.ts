import crypto from "crypto"
import { WEBSITE_MODULE } from "../../modules/website"
import { storefrontCacheVersion, withExtras } from "./storefront-cache-version"
import { commercialState } from "./onboarding/verification"
import type { PublishedState } from "./website-availability"

type C = any

/**
 * Live publication and commercial state for the storefront's anonymous HTML cache (GET /store/sedra/storefront-state).
 *
 * The Worker reads this on EVERY cache hit, before it serves or stores a page, and keys the page on `cache_version`.
 * So unlike the tenant's cache_version it must never be old: nothing here is memoised or cached (the response is no-store,
 * and the Worker has no edge rule for the path). The only reuse is single flight: requests that arrive while a computation
 * for the same business is running share it, so a burst costs one set of queries, never staleness beyond that read.
 *
 * Covers, read live on every call:
 * - publication: never_published / live / unpublished (website.unpublish; `published_version` and `unpublished_at` of the
 *   website row, the same read the checkout gate uses), plus the published version;
 * - the commercial lock: `commercialState` (verification status, enforcement policy, licence grace, test business);
 * - suspension of the business: not here but before it, in storeTenant, which answers 403 for a suspended business, so a
 *   suspended business has no state at all and the Worker fails closed.
 * - the stamp (storefrontCacheVersion: catalog, prices, stock, categories, website, business record; memoised 10 s, bounded),
 *   the public website URL, and all of the above, hashed into `cache_version`. null when the stamp cannot be computed.
 * A failure to read publication or the commercial state is an error (500), never a guessed "live": the Worker fails closed.
 */
export type StorefrontState = { state: PublishedState; can_transact: boolean; cache_version: string | null }

const flights = new Map<string, Promise<StorefrontState>>()

const ts = (v: unknown) => (v ? String(new Date(v as any).getTime()) : "")

/** Exposed for tests. */
export function resetStateFlights() {
  flights.clear()
}

export function publicationOf(site: { published_version?: number | null; unpublished_at?: unknown } | undefined | null): PublishedState {
  return !site || !(Number(site.published_version) > 0) ? "never_published" : site.unpublished_at ? "unpublished" : "live"
}

export function storefrontState(c: C, tenant: any, salesChannelIds: string[], websiteUrl: string | null): Promise<StorefrontState> {
  const key = `${tenant.id}|${[...salesChannelIds].sort().join(",")}|${ts(tenant.updated_at)}|${websiteUrl ?? ""}`
  const running = flights.get(key)
  if (running) return running
  const p = (async () => {
    const [[site], commercial, stamp] = await Promise.all([
      c.resolve(WEBSITE_MODULE).listWebsites({ tenant_id: tenant.id }, { take: 1, select: ["id", "published_version", "unpublished_at"] }),
      commercialState(c, tenant),
      storefrontCacheVersion(c, tenant, salesChannelIds),
    ])
    const state = publicationOf(site)
    const parts = [state, String(site?.published_version ?? ""), ts(site?.unpublished_at), String(commercial.can_transact), String(commercial.reason), String(commercial.verification_status), tenant.status ?? ""]
    const live = crypto.createHash("sha256").update(parts.join(";")).digest("hex").slice(0, 16)
    return { state, can_transact: commercial.can_transact === true, cache_version: withExtras(stamp, [websiteUrl, live]) }
  })().finally(() => flights.delete(key))
  flights.set(key, p)
  return p
}
