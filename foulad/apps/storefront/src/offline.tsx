import type { FC } from "hono/jsx"
import { raw } from "hono/html"
import { t, type Locale } from "./i18n"

/**
 * The store's website was taken offline by the business (website.unpublish; GET /store/sedra/site returns
 * `published_state: "unpublished"`). Every public page answers with this minimal, bilingual, mobile-first page:
 *
 * - HTTP 503 with Retry-After: 3600. A temporary closure must not cost the store its search ranking: crawlers keep
 *   the indexed pages and retry later, where a 200 "closed" page (or noindex on a 200) would replace or drop them.
 *   The robots meta (noindex) keeps this page itself out of any index; `cache-control: no-store` so the store is back
 *   the moment the business brings it back (the live publication gate reads Core's state on every page view, and the cached
 *   site and tenant reads are keyed by its version, so unpublishing and republishing show on the next request).
 * - No cart, checkout, prices or scripts; only the business's name, logo and public contact details.
 * - Account and order pages stay reachable (offlineExempt), so customers can still follow orders placed before.
 */
export type Unavailable = {
  since?: string
  branding?: { store_name?: { en?: string; ar?: string } | null; logo_url?: string | null }
  contact?: { phone?: string | null; whatsapp?: string | null; email?: string | null; opening_hours?: { en?: string; ar?: string } | null }
}

/** Paths that keep working while the store is offline: the customer's account, orders and payment returns. */
export const offlineExempt = (path: string) => /^\/(account(\/|$)|order\/|checkout\/return(\/|$)|lang\/)/.test(path)

const CSS = "*{box-sizing:border-box}body{margin:0;font:17px/1.6 system-ui,-apple-system,'Segoe UI',Tahoma,sans-serif;background:#fff;color:#111}main{max-width:520px;margin:0 auto;padding:48px 16px;text-align:center}img{max-width:96px;max-height:96px;object-fit:contain}.name{font-weight:600;margin:12px 0 4px}h1{font-size:26px;line-height:1.25;margin:4px 0 12px}p{margin:0 0 16px}.actions{display:flex;flex-direction:column;gap:10px;margin:20px 0}a.btn{display:block;padding:14px 16px;border-radius:10px;background:#111;color:#fff;text-decoration:none;min-height:44px}a.btn.ghost{background:#fff;color:#111;border:1px solid #111}a:focus-visible{outline:3px solid #111;outline-offset:2px;box-shadow:0 0 0 2px #fff}.small{font-size:15px;color:#555}hr{margin:32px 0;border:0;border-top:1px solid #ddd}@media(min-width:600px){main{padding-top:96px}}"

const pick = (l: Locale, v?: { en?: string; ar?: string } | null) => (v ? (l === "ar" ? v.ar || v.en : v.en || v.ar) ?? "" : "")
const digits = (s: string) => s.replace(/[^\d+]/g, "")

const Block: FC<{ locale: Locale; u: Unavailable; primary: boolean }> = ({ locale, u, primary }) => {
  const s = t(locale)
  const c = u.contact ?? {}
  const reach = !!(c.whatsapp || c.phone || c.email)
  const Heading = primary ? "h1" : "h2"
  return (
    <div lang={locale} dir={locale === "ar" ? "rtl" : "ltr"}>
      <Heading>{s.store_closed}</Heading>
      <p>{s.store_closed_text}</p>
      {primary && reach ? (
        <>
          <p class="small">{s.store_closed_contact}</p>
          <div class="actions">
            {c.whatsapp ? <a class="btn" href={`https://wa.me/${c.whatsapp.replace(/\D/g, "")}`} rel="noopener">{s.message_whatsapp}</a> : null}
            {c.phone ? <a class="btn ghost" href={`tel:${digits(c.phone)}`}>{s.call} <bdi dir="ltr">{c.phone}</bdi></a> : null}
            {c.email ? <a class="btn ghost" href={`mailto:${c.email}`}>{s.email_us}</a> : null}
          </div>
        </>
      ) : null}
      {primary && c.opening_hours ? <p class="small">{s.hours}: <bdi>{pick(locale, c.opening_hours)}</bdi></p> : null}
      {primary ? <p class="small"><a href="/account">{s.store_closed_orders}</a></p> : null}
    </div>
  )
}

export const OfflinePage: FC<{ locale: Locale; name: string; u: Unavailable }> = ({ locale, name, u }) => {
  const other: Locale = locale === "ar" ? "en" : "ar"
  const logo = u.branding?.logo_url && /^https:\/\//.test(u.branding.logo_url) ? u.branding.logo_url : null
  return (
    <html lang={locale} dir={locale === "ar" ? "rtl" : "ltr"}>
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="robots" content="noindex" />
        <title>{`${t(locale).store_closed} · ${name}`}</title>
        <style>{raw(CSS)}</style>
      </head>
      <body>
        <main>
          {logo ? <img src={logo} alt="" /> : null}
          <p class="name"><bdi>{name}</bdi></p>
          <Block locale={locale} u={u} primary />
          <hr />
          <Block locale={other} u={u} primary={false} />
          <p class="small"><a href={`/lang/${other}?next=/`}>{other === "ar" ? "العربية" : "English"}</a></p>
        </main>
      </body>
    </html>
  )
}

export const storeName = (locale: Locale, u: Unavailable, tenant: any) => pick(locale, u.branding?.store_name) || (locale === "ar" ? tenant?.name_ar || tenant?.name : tenant?.name) || ""
