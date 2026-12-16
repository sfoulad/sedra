import { SITES_TARGET, isApex, registrableDomain, wwwOf } from "./custom-domain-policy"
import type { Bilingual } from "./domain-status"

/**
 * DNS instructions for a custom domain (EN and AR), tailored to the merchant's DNS provider.
 *
 * Default: connect www.<domain> with a CNAME to sites.sedra.one plus the ownership TXT records, then redirect the root
 * (apex) domain to www at the provider. Free Cloudflare for SaaS has no apex proxying, so a root domain is connected
 * directly only on request (connect_apex) and on a best-effort basis.
 */
export type ProviderId = "cloudflare" | "godaddy" | "namecheap" | "google_squarespace" | "generic"
export const PROVIDER_LABEL: Record<ProviderId, string> = { cloudflare: "Cloudflare", godaddy: "GoDaddy", namecheap: "Namecheap", google_squarespace: "Google Domains / Squarespace", generic: "your DNS provider" }

/** Classify a domain's name servers (pure). */
export function classifyNameServers(ns: string[]): ProviderId {
  const s = ns.map((x) => x.toLowerCase().replace(/\.$/, ""))
  const has = (re: RegExp) => s.some((x) => re.test(x))
  if (has(/\.ns\.cloudflare\.com$/)) return "cloudflare"
  if (has(/domaincontrol\.com$/)) return "godaddy"
  if (has(/registrar-servers\.com$|namecheaphosting\.com$/)) return "namecheap"
  if (has(/googledomains\.com$|squarespacedns\.com$|domains\.google$/)) return "google_squarespace"
  return "generic"
}

/** Walks up from the hostname to the registrable domain and reads its NS records over DNS-over-HTTPS (one to three small requests). */
export async function detectDnsProvider(hostname: string, doh: (name: string, type: string) => Promise<string[]> = defaultDoh): Promise<{ provider: ProviderId; nameservers: string[]; detected: boolean }> {
  try {
    const reg = registrableDomain(hostname)
    const labels = hostname.split(".")
    const candidates: string[] = []
    for (let i = 0; i < labels.length - 1 && candidates.length < 3; i++) {
      const c = labels.slice(i).join(".")
      candidates.push(c)
      if (c === reg) break
    }
    for (const c of candidates) {
      const ns = await doh(c, "NS")
      if (ns.length) return { provider: classifyNameServers(ns), nameservers: ns.slice(0, 6), detected: true }
    }
  } catch { /* best effort: fall back to generic instructions */ }
  return { provider: "generic", nameservers: [], detected: false }
}

async function defaultDoh(name: string, type: string): Promise<string[]> {
  const r = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=${type}`, { headers: { accept: "application/dns-json" }, signal: AbortSignal.timeout(3000) })
  const j: any = await r.json()
  return (j.Answer ?? []).filter((a: any) => a.type === 2).map((a: any) => String(a.data))
}

type Steps = { en: string[]; ar: string[] }
const WARNINGS: Steps = {
  en: ["Only add the records listed here. Do not change or delete your existing records, especially MX, SPF, DKIM and DMARC (email) or the records of your current website.", "Sedra never needs access to your DNS account."],
  ar: ["أضف السجلات المذكورة هنا فقط. لا تغيّر ولا تحذف سجلاتك الحالية، وخاصة MX وSPF وDKIM وDMARC (البريد الإلكتروني) أو سجلات موقعك الحالي.", "لا تحتاج سيدرا إلى الدخول إلى حساب DNS الخاص بك."],
}

/** Provider-specific wording for the "add the records" steps. `host` is what to type in the provider's Name/Host field. */
function recordSteps(p: ProviderId, host: string, apex: boolean, txtHost: string): Steps {
  const label = host === "@" ? "@" : host
  const where: Record<ProviderId, Bilingual> = {
    cloudflare: { en: "In the Cloudflare dashboard open your domain, then DNS > Records.", ar: "في لوحة Cloudflare افتح نطاقك ثم DNS > Records." },
    godaddy: { en: "In GoDaddy open My Products > your domain > DNS (Manage DNS).", ar: "في GoDaddy افتح My Products ثم نطاقك ثم DNS (Manage DNS)." },
    namecheap: { en: "In Namecheap open Domain List > Manage > Advanced DNS.", ar: "في Namecheap افتح Domain List ثم Manage ثم Advanced DNS." },
    google_squarespace: { en: "In Squarespace Domains (formerly Google Domains) open your domain > DNS > Custom records.", ar: "في Squarespace Domains (Google Domains سابقًا) افتح نطاقك ثم DNS ثم Custom records." },
    generic: { en: "Sign in to the place where you manage your domain's DNS (your registrar or DNS host).", ar: "سجّل الدخول إلى المكان الذي تدير منه سجلات DNS لنطاقك (مسجّل النطاق أو مزوّد DNS)." },
  }
  const cfNote: Steps = p === "cloudflare"
    ? { en: [`Proxy status: "DNS only" (grey cloud) is simplest. If you keep it proxied (orange cloud), that is orange-to-orange and works, but set SSL/TLS to Full (not Flexible) and do not add rules that rewrite the Host header.`], ar: [`حالة البروكسي: الأبسط "DNS only" (السحابة الرمادية). إن أبقيتها محمية (السحابة البرتقالية) فهذا يعمل أيضًا (برتقالي إلى برتقالي) لكن اضبط SSL/TLS على Full (وليس Flexible) ولا تضف قواعد تغيّر ترويسة Host.`] }
    : { en: [], ar: [] }
  return {
    en: [where[p].en, `Add a CNAME record: Name/Host "${label}", Target/Value "${SITES_TARGET}". Only if a record with this exact name already exists, replace it (a name can have a CNAME or A/AAAA records, not both); leave every other record alone.`, ...cfNote.en, `Add the TXT record(s) listed below exactly as shown (for the ownership record the Name/Host is "${txtHost}" at most providers, or the full name shown if your provider asks for it).`, apex ? "Root domains need flattening support at your provider (see the root domain notes)." : `Save. Sedra checks automatically every 10 to 15 minutes; DNS changes can take from a few minutes to a few hours. Your SSL certificate is issued automatically.`],
    ar: [where[p].ar, `أضف سجل CNAME: الاسم/المضيف "${label}"، الهدف/القيمة "${SITES_TARGET}". فقط إن وُجد سجل بنفس هذا الاسم تمامًا فاستبدله (لا يجتمع CNAME مع A/AAAA)، واترك كل السجلات الأخرى كما هي.`, ...cfNote.ar, `أضف سجلات TXT الموضحة أدناه تمامًا كما هي (اسم/مضيف سجل الملكية هو "${txtHost}" لدى معظم المزوّدين، أو الاسم الكامل الموضح إن طلبه مزوّدك).`, apex ? "النطاق الجذري يتطلب أن يدعم مزوّدك دمج CNAME (انظر ملاحظات النطاق الجذري)." : `احفظ. تتحقق سيدرا تلقائيًا كل 10 إلى 15 دقيقة، وقد تستغرق تغييرات DNS من دقائق إلى ساعات. تُصدر شهادة SSL تلقائيًا.`],
  }
}

/** How to send the root (apex) domain to the www website. `redirect` is the default for every provider but Cloudflare, which can also flatten. */
function apexSteps(p: ProviderId, apex: string, www: string, connected: boolean): { action: "redirect_to_www" | "connect_apex"; steps: Steps } {
  const url = `https://${www}`
  if (connected) {
    const common: Record<ProviderId, Steps> = {
      cloudflare: { en: [`Add a CNAME record for "@" to ${SITES_TARGET}. Cloudflare flattens it at the root automatically. Keep it proxied (orange-to-orange, SSL/TLS Full) or DNS only.`], ar: [`أضف سجل CNAME للاسم "@" يشير إلى ${SITES_TARGET}. تدمجه Cloudflare تلقائيًا في الجذر. أبقِه محميًا (برتقالي إلى برتقالي مع SSL/TLS Full) أو DNS only.`] },
      godaddy: { en: [`GoDaddy does not allow a CNAME or ALIAS at the root. Use Forwarding to ${url} instead, or move DNS to Cloudflare.`], ar: [`لا يسمح GoDaddy بسجل CNAME أو ALIAS في الجذر. استخدم Forwarding إلى ${url} بدلًا من ذلك أو انقل DNS إلى Cloudflare.`] },
      namecheap: { en: [`In Advanced DNS add an ALIAS record: Host "@", Value "${SITES_TARGET}".`], ar: [`في Advanced DNS أضف سجل ALIAS: المضيف "@"، القيمة "${SITES_TARGET}".`] },
      google_squarespace: { en: [`If your provider offers an ALIAS record at the root, point "@" to ${SITES_TARGET}; otherwise use its Domain forwarding to ${url}.`], ar: [`إن كان مزوّدك يوفر سجل ALIAS في الجذر فوجّه "@" إلى ${SITES_TARGET}، وإلا فاستخدم تحويل النطاق (Domain forwarding) إلى ${url}.`] },
      generic: { en: [`Add an ALIAS, ANAME or flattened CNAME record for the root ("@") pointing to ${SITES_TARGET}. If your provider has none of these, redirect the root domain to ${url} instead.`], ar: [`أضف سجل ALIAS أو ANAME أو CNAME مدموجًا للجذر ("@") يشير إلى ${SITES_TARGET}. إن لم يتوفر أي منها لدى مزوّدك فحوّل النطاق الجذري إلى ${url} بدلًا من ذلك.`] },
    }
    return { action: "connect_apex", steps: { en: [...common[p].en, "Root domains are connected on a best-effort basis (Sedra's plan has no dedicated root address); connecting www is the reliable option."], ar: [...common[p].ar, "يتم ربط النطاقات الجذرية بأفضل جهد (لا يوفر مخطط سيدرا عنوانًا جذريًا مخصصًا)، وربط www هو الخيار الموثوق."] } }
  }
  const redirect: Record<ProviderId, Steps> = {
    cloudflare: { en: [`Option 1 (simplest): Rules > Redirect Rules > create a rule: if Hostname equals ${apex}, redirect (301) to concat("https://${www}", http.request.uri.path), preserving the query string. Keep an A record for "@" (for example 192.0.2.1, proxied) so the redirect can run.`, `Option 2: add a CNAME for "@" to ${SITES_TARGET}; Cloudflare flattens it at the root (orange-to-orange, SSL/TLS Full) and Sedra can serve the root directly if you also connect ${apex}.`], ar: [`الخيار 1 (الأبسط): Rules > Redirect Rules ثم أنشئ قاعدة: إذا كان Hostname يساوي ${apex} فحوّل (301) إلى https://${www} مع الحفاظ على المسار والاستعلام. أبقِ سجل A للاسم "@" (مثل 192.0.2.1 بحالة محمي) لكي تعمل القاعدة.`, `الخيار 2: أضف CNAME للاسم "@" إلى ${SITES_TARGET}؛ تدمجه Cloudflare في الجذر (برتقالي إلى برتقالي مع SSL/TLS Full) ويمكن لسيدرا خدمة الجذر مباشرة إن ربطت ${apex} أيضًا.`] },
    godaddy: { en: [`In GoDaddy open the domain > Forwarding > Add forwarding: forward ${apex} to ${url}, type Permanent (301), forward only.`], ar: [`في GoDaddy افتح النطاق ثم Forwarding ثم Add forwarding: حوّل ${apex} إلى ${url} من نوع Permanent (301) مع التحويل فقط.`] },
    namecheap: { en: [`In Advanced DNS add a "URL Redirect Record": Host "@", Value ${url}, type Permanent (301). (Or use an ALIAS record to ${SITES_TARGET} and connect ${apex} in Sedra.)`], ar: [`في Advanced DNS أضف "URL Redirect Record": المضيف "@"، القيمة ${url}، النوع Permanent (301). (أو استخدم سجل ALIAS إلى ${SITES_TARGET} واربط ${apex} في سيدرا.)`] },
    google_squarespace: { en: [`In Squarespace Domains open DNS > Domain forwarding (or Website redirect) and forward ${apex} to ${url} with a permanent (301) redirect.`], ar: [`في Squarespace Domains افتح DNS ثم Domain forwarding (أو Website redirect) وحوّل ${apex} إلى ${url} بتحويل دائم (301).`] },
    generic: { en: [`At your provider, redirect ${apex} to ${url} (a permanent 301 redirect, often called Domain forwarding, URL redirect or Web redirect). If it offers ALIAS, ANAME or CNAME flattening you can instead point "@" to ${SITES_TARGET} and connect ${apex} in Sedra.`], ar: [`لدى مزوّدك حوّل ${apex} إلى ${url} (تحويل دائم 301، يُسمى غالبًا Domain forwarding أو URL redirect أو Web redirect). وإن وفّر ALIAS أو ANAME أو دمج CNAME فيمكنك بدلًا من ذلك توجيه "@" إلى ${SITES_TARGET} وربط ${apex} في سيدرا.`] },
  }
  return { action: "redirect_to_www", steps: redirect[p] }
}

export type Instructions = {
  records: Array<{ type: string; name: string; value: string; purpose: string; purpose_ar?: string; required: boolean }>
  note: string | null
  /** Additive: step-by-step text for the merchant's DNS provider, in both languages. */
  dns_provider: { id: ProviderId; label: string; detected: boolean }
  steps: Steps
  /** Additive: what not to touch. Instructions only ADD records for the chosen hostname. */
  warnings: Steps
  root_domain: { domain: string; www_hostname: string; action: "redirect_to_www" | "connect_apex"; steps: Steps } | null
}

/**
 * Instructions for a stored domain row. Pass the detected provider (detectDnsProvider) when it is known; without it the
 * generic wording is used. Records Cloudflare returned (ownership TXT, certificate validation) are included once known
 * and dropped when the domain is active.
 */
export function buildInstructions(d: any, provider?: { id: ProviderId; detected: boolean } | null): Instructions {
  const p = provider?.id ?? "generic"
  const host = String(d.hostname)
  const apex = isApex(host)
  const active = d.status === "active"
  const www = wwwOf(host)
  const records: Instructions["records"] = []
  if (d.kind === "custom") {
    records.push({ type: apex ? "CNAME (flattened / ALIAS)" : "CNAME", name: host, value: SITES_TARGET, purpose: "Routes visitors to your Sedra website", purpose_ar: "يوجّه الزوار إلى موقعك على سيدرا", required: true })
    records.push({ type: "TXT", name: `_sedra-verify.${host}`, value: `sedra-verify=${d.verification_token}`, purpose: "Proves you control this domain", purpose_ar: "يثبت أنك تتحكم بهذا النطاق", required: true })
    const cf = d.dns_status?.cf
    if (!active && cf?.ownership_verification?.name) records.push({ type: "TXT", name: cf.ownership_verification.name, value: cf.ownership_verification.value, purpose: "Cloudflare ownership check. Needed only if your domain is already proxied by another service; skip it if the CNAME above is in place.", purpose_ar: "فحص ملكية من Cloudflare. مطلوب فقط إذا كان نطاقك محميًا بخدمة أخرى، وتجاوزه إن كان سجل CNAME أعلاه مضافًا.", required: false })
    if (!active) for (const v of cf?.validation_records ?? []) if (v.txt_name && v.txt_value) records.push({ type: "TXT", name: v.txt_name, value: v.txt_value, purpose: "Certificate validation (SSL)", purpose_ar: "التحقق من الشهادة (SSL)", required: false })
  }
  const note = apex ? "Root domains need a provider that supports CNAME flattening or ALIAS records; otherwise connect www and redirect the root domain to it." : null
  // Root-domain advice applies only to the www default or a root domain. A subdomain such as shop.example.com needs no root, ALIAS or redirect advice.
  const root = d.kind === "custom" && (apex || host === www) ? apexSteps(p, registrableDomain(host), www, apex) : null
  const label = apex ? "@" : host.slice(0, host.length - registrableDomain(host).length - 1)
  return {
    records, note,
    dns_provider: { id: p, label: PROVIDER_LABEL[p], detected: !!provider?.detected },
    steps: d.kind === "custom" ? recordSteps(p, label || "www", apex, `_sedra-verify.${label === "@" ? "" : label}`.replace(/\.$/, "")) : { en: [], ar: [] },
    warnings: d.kind === "custom" ? WARNINGS : { en: [], ar: [] },
    root_domain: root ? { domain: registrableDomain(host), www_hostname: www, ...root } : null,
  }
}
