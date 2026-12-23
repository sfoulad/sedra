/**
 * Step state and merchant-readable errors for a custom domain (pure; unit-tested).
 *
 * The merchant flow: add domain -> DNS instructions -> automatic verification -> automatic SSL -> active website.
 * Every domain view carries one `step` (dns_required, verifying, ssl_pending, active, error), a bilingual `step_message`
 * and Cloudflare's validation errors translated into plain English and Arabic (the original text is kept as `detail`).
 */
export type DomainStep = "dns_required" | "verifying" | "ssl_pending" | "active" | "error"
export type Bilingual = { en: string; ar: string }
export type DomainError = { code: string; en: string; ar: string; detail?: string }

export const STEP_MESSAGE: Record<DomainStep, Bilingual> = {
  dns_required: {
    en: "Add the DNS records below at your domain provider. Sedra checks automatically every few minutes; there is nothing else to press.",
    ar: "أضف سجلات DNS الموضحة أدناه لدى مزوّد النطاق. تتحقق سيدرا تلقائيًا كل بضع دقائق ولا حاجة لأي إجراء آخر.",
  },
  verifying: {
    en: "Your DNS records were found. Cloudflare is verifying that the domain is yours. This is automatic.",
    ar: "تم العثور على سجلات DNS. تتحقق Cloudflare الآن من أن النطاق يعود لك، وهذا يتم تلقائيًا.",
  },
  ssl_pending: {
    en: "Ownership is verified. Your SSL certificate is being issued automatically; this usually takes a few minutes and can take up to an hour.",
    ar: "تم التحقق من الملكية. تُصدر شهادة SSL تلقائيًا، وعادةً تستغرق بضع دقائق وقد تصل إلى ساعة.",
  },
  active: {
    en: "Your website is live on this domain.",
    ar: "موقعك يعمل الآن على هذا النطاق.",
  },
  error: {
    en: "This domain needs your attention. See the problems listed and fix them at your domain provider; Sedra keeps checking.",
    ar: "يحتاج هذا النطاق إلى انتباهك. راجع المشكلات المذكورة وأصلحها لدى مزوّد النطاق، وستواصل سيدرا الفحص.",
  },
}

const sanitize = (s: unknown) => String(s ?? "").replace(/[\u0000-\u001f]/g, " ").slice(0, 200)

/** Known Cloudflare validation messages, matched by pattern. Order matters: first match wins. */
const KNOWN: Array<{ re: RegExp; code: string; en: string; ar: string }> = [
  { re: /does not CNAME|not CNAME|cname.*(not|missing|incorrect)|no cname/i, code: "cname_missing",
    en: "The domain does not point to Sedra yet. Add a CNAME record from your domain to sites.sedra.one (only this hostname; leave your other records alone).",
    ar: "النطاق لا يشير إلى سيدرا بعد. أضف سجل CNAME من نطاقك إلى sites.sedra.one (لهذا الاسم فقط، واترك سجلاتك الأخرى كما هي)." },
  { re: /\bCAA\b/i, code: "caa_blocks",
    en: "A CAA record at your domain blocks certificate issuance. Add a CAA record that allows Let's Encrypt, Google Trust Services or DigiCert, or remove the CAA records.",
    ar: "سجل CAA في نطاقك يمنع إصدار الشهادة. أضف سجل CAA يسمح لـ Let's Encrypt أو Google Trust Services أو DigiCert أو احذف سجلات CAA." },
  { re: /fallback origin/i, code: "platform_fallback_origin",
    en: "Sedra's own setup for custom domains is not ready. This is not caused by you; Sedra's team has been notified through the platform status.",
    ar: "إعداد سيدرا الخاص بالنطاقات المخصصة غير جاهز بعد. هذا ليس بسببك، وفريق سيدرا يرى الحالة في حالة المنصة." },
  { re: /already (exists|in use|been)|duplicate|another (zone|account)|conflict/i, code: "hostname_in_use",
    en: "This hostname is already connected to another Cloudflare for SaaS service. Remove it there, or contact Sedra support.",
    ar: "هذا النطاق مرتبط بالفعل بخدمة Cloudflare for SaaS أخرى. أزل الربط هناك أو تواصل مع دعم سيدرا." },
  { re: /blocked/i, code: "blocked",
    en: "Cloudflare blocked this hostname. Contact Sedra support.",
    ar: "حظرت Cloudflare هذا النطاق. تواصل مع دعم سيدرا." },
  { re: /timed.?out|timeout/i, code: "validation_timed_out",
    en: "Validation took too long. Check that the DNS records are exactly as shown, then press Check again to restart it.",
    ar: "استغرق التحقق وقتًا طويلًا. تأكد من أن سجلات DNS مطابقة تمامًا لما هو موضح ثم اضغط فحص مرة أخرى لإعادة التحقق." },
  { re: /txt|ownership|verif/i, code: "ownership_not_verified",
    en: "Cloudflare could not verify ownership yet. Make sure the CNAME and TXT records are added exactly as shown; DNS changes can take up to a few hours to spread.",
    ar: "لم تتمكن Cloudflare من التحقق من الملكية بعد. تأكد من إضافة سجلي CNAME وTXT تمامًا كما هو موضح، وقد تستغرق تغييرات DNS بضع ساعات." },
  { re: /dcv|validation|certificate|ssl|issu/i, code: "certificate_validation",
    en: "The certificate could not be validated yet. Make sure the CNAME record points to sites.sedra.one and is not hidden behind another redirect.",
    ar: "تعذر التحقق من الشهادة بعد. تأكد من أن سجل CNAME يشير إلى sites.sedra.one وأنه ليس خلف تحويل آخر." },
]

/** One Cloudflare message -> a merchant-readable error. Unknown messages get a generic explanation; the original stays in `detail`. */
export function translateError(message: unknown): DomainError {
  const text = sanitize(message)
  const k = KNOWN.find((x) => x.re.test(text))
  if (k) return { code: k.code, en: k.en, ar: k.ar, detail: text }
  return {
    code: "cloudflare_validation",
    en: "Cloudflare reported a problem while checking this domain. Check the DNS records, then press Check again.",
    ar: "أبلغت Cloudflare عن مشكلة أثناء فحص هذا النطاق. تحقق من سجلات DNS ثم اضغط فحص مرة أخرى.",
    detail: text,
  }
}

/** Distinct translated errors for a Cloudflare hostname read (verification errors, certificate errors, terminal statuses). */
export function errorsFromEdge(h: { hostname_status: string; ssl_status: string | null; verification_errors: string[]; ssl_errors: string[] }): DomainError[] {
  const raw: string[] = [...h.verification_errors, ...h.ssl_errors]
  if (["blocked", "deleted", "moved"].includes(h.hostname_status)) raw.push(`hostname ${h.hostname_status}`)
  if (h.ssl_status && /timed_out/.test(h.ssl_status)) raw.push(`certificate ${h.ssl_status}`)
  const seen = new Set<string>()
  const out: DomainError[] = []
  for (const m of raw) {
    const e = translateError(m)
    const key = e.code + (e.code === "cloudflare_validation" ? e.detail : "")
    if (!seen.has(key)) { seen.add(key); out.push(e) }
  }
  return out.slice(0, 5)
}

/** The merchant's step for a stored domain row. */
export function stepOf(d: { status?: string; ssl_status?: string | null; dns_status?: any }): DomainStep {
  const errors: DomainError[] = d.dns_status?.errors ?? []
  if (d.status === "active") return "active"
  if (d.status === "failed") return "error"
  if (d.status === "pending_verification") return d.dns_status?.expired ? "error" : "dns_required"
  const cf = d.dns_status?.cf ?? {}
  const ssl = cf.ssl_status ?? d.ssl_status ?? null
  if (errors.some((e) => e.code === "blocked" || e.code === "validation_timed_out" || e.code === "platform_fallback_origin" || e.code === "caa_blocks" || e.code === "hostname_in_use")) return "error"
  if (cf.hostname_status === "active" && ssl !== "active") return "ssl_pending"
  // Hostname still pending: if Cloudflare reports certificate steps already underway the hostname check is what remains.
  return "verifying"
}

/** A stored domain row, as the merchant sees it: no verification secret, plus step, message and readable errors. */
export function domainView(d: any) {
  const step = stepOf(d)
  const errors: DomainError[] = step === "active" ? [] : (d.dns_status?.errors ?? [])
  const message = step === "error" && d.dns_status?.expired
    ? { en: "Sedra did not find the DNS records within 7 days, so checking stopped. Add the records, then press Check to start again.", ar: "لم تجد سيدرا سجلات DNS خلال 7 أيام فتوقف الفحص. أضف السجلات ثم اضغط فحص للبدء من جديد." }
    : STEP_MESSAGE[step]
  return { ...d, verification_token: undefined, step, step_message: message, errors }
}

/* ------------------------------------------------------------------ serving (a verified domain is not complete until the website is served through it) */

export type ServingBlocker = { code: "domain_not_active" | "website_not_published" | "website_offline" | "business_inactive" | "test_business"; en: string; ar: string }
const BLOCKERS: Record<ServingBlocker["code"], Bilingual> = {
  domain_not_active: { en: "The domain is not active yet, so visitors cannot open the website through it.", ar: "النطاق غير مفعّل بعد، لذلك لا يستطيع الزوار فتح الموقع من خلاله." },
  website_not_published: { en: "The domain is ready, but your website is not published yet. Publish the website and it will open on this domain.", ar: "النطاق جاهز لكن موقعك لم يُنشر بعد. انشر الموقع وسيعمل على هذا النطاق." },
  website_offline: { en: "The domain is ready, but your website is taken offline, so visitors see the temporarily closed page. Bring it back online to serve customers.", ar: "النطاق جاهز لكن موقعك متوقف مؤقتًا، لذلك يرى الزوار صفحة الإغلاق المؤقت. أعده للعمل لخدمة العملاء." },
  business_inactive: { en: "This business is not active, so its website is not served.", ar: "هذا النشاط غير مفعّل، لذلك لا يُعرض موقعه." },
  test_business: { en: "This is a test business; its website is never served to the public.", ar: "هذا نشاط تجريبي ولا يُعرض موقعه للعامة." },
}
const blocker = (code: ServingBlocker["code"]): ServingBlocker => ({ code, ...BLOCKERS[code] })

/** What the business-level facts mean for serving. `site` is the website row, `business` the tenant status facts. */
export type ServingContext = { published: boolean; offline: boolean; business_active: boolean; test_business: boolean }

/** Whether the website is really served through this domain right now (the same conditions the sites resolver and the website read apply). */
export function servingOf(d: { kind?: string; status?: string }, ctx: ServingContext): { serving: boolean; serving_blockers: ServingBlocker[] } {
  const b: ServingBlocker[] = []
  const servable = d.kind === "custom" ? d.status === "active" : d.kind === "sedra_subdomain" ? ["verified", "provisioning", "active"].includes(String(d.status)) : false
  if (!servable) b.push(blocker("domain_not_active"))
  if (!ctx.business_active) b.push(blocker("business_inactive"))
  if (ctx.test_business) b.push(blocker("test_business"))
  if (!ctx.published) b.push(blocker("website_not_published"))
  else if (ctx.offline) b.push(blocker("website_offline"))
  return { serving: b.length === 0, serving_blockers: b }
}

export type CustomDomainState = "none" | "setting_up" | "needs_attention" | "ready_not_serving" | "serving"
/** One status for Website Studio: the best state across the business's domains (serving beats ready beats setting up beats attention). */
export function domainSummary(rows: Array<{ hostname: string; kind?: string; status?: string; ssl_status?: string | null; dns_status?: any; is_primary?: boolean }>, ctx: ServingContext) {
  const items = rows.map((d) => { const v = domainView(d); return { hostname: d.hostname, is_primary: !!d.is_primary, step: v.step, ...servingOf(d, ctx) } })
  const customs = items.filter((x, i) => rows[i].kind === "custom")
  const best = (pred: (x: (typeof items)[number]) => boolean) => customs.find(pred)
  const servingItem = customs.filter((x) => x.serving).sort((a, b) => Number(b.is_primary) - Number(a.is_primary))[0]
  const state: CustomDomainState = servingItem ? "serving" : best((x) => x.step === "active") ? "ready_not_serving" : best((x) => x.step === "ssl_pending" || x.step === "verifying" || x.step === "dns_required") ? "setting_up" : customs.length ? "needs_attention" : "none"
  return { state, serving_host: servingItem?.hostname ?? null, domains: customs }
}
