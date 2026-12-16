/**
 * Web fonts without a render-blocking stylesheet (D14, LCP).
 *
 * The page used to link https://fonts.googleapis.com/css2?... as a stylesheet: the browser paused rendering until that
 * request came back (0.8 to 1 s on a phone). Instead the Worker reads the same stylesheet itself (cached at the edge for
 * 6 hours), keeps only the @font-face rules, rebuilds them from validated fields, and inlines them in the page. The font
 * FILES still load from fonts.gstatic.com (the CSP is unchanged), now discovered at once and, for the shopper's own
 * language, preloaded. font-display stays swap. No JavaScript is involved (ADR 0006).
 *
 * Nothing from Google's reply is copied as text: every rule is re-emitted from fields that passed a strict check (a
 * known family name, a numeric weight, a unicode-range, a fonts.gstatic.com woff2 URL), so the reply cannot inject CSS.
 * Any failure (timeout, unexpected reply) returns null and the page falls back to the old stylesheet link.
 */
export type FontFace = { family: string; style: "normal" | "italic"; subset: string; weights: number[]; url: string; range: string }

const GSTATIC = /^https:\/\/fonts\.gstatic\.com\/[A-Za-z0-9\/_.\-]{1,200}\.woff2$/
const RANGE = /^U\+[0-9A-Fa-f?]{1,6}(-[0-9A-Fa-f]{1,6})?(\s*,\s*U\+[0-9A-Fa-f?]{1,6}(-[0-9A-Fa-f]{1,6})?){0,200}$/
const BLOCK = /\/\*\s*([a-z0-9-]{1,30})\s*\*\/\s*@font-face\s*\{([^}]{1,2000})\}/g
const field = (body: string, name: string) => new RegExp(`(?:^|[;\\s])${name}\\s*:\\s*([^;]+);`).exec(body)?.[1].trim()

/** Parses Google's stylesheet into validated faces; rules that fail any check are dropped. Same file and range are merged across weights. */
export function parseFontFaces(css: string, allowedFamilies: ReadonlySet<string>): FontFace[] {
  const byKey = new Map<string, FontFace>()
  for (const m of css.matchAll(BLOCK)) {
    const [, subset, body] = m
    const family = /^'([A-Za-z0-9 ]{1,40})'$/.exec(field(body, "font-family") ?? "")?.[1]
    const style = field(body, "font-style")
    const weight = /^(\d{3})(?:\s+(\d{3}))?$/.exec(field(body, "font-weight") ?? "")
    const url = /^url\((https:[^)]+)\)\s*format\('woff2'\)$/.exec(field(body, "src") ?? "")?.[1]
    const range = field(body, "unicode-range")
    if (!family || !allowedFamilies.has(family) || (style !== "normal" && style !== "italic") || !weight || !url || !GSTATIC.test(url) || !range || !RANGE.test(range)) continue
    const lo = Number(weight[1]), hi = Number(weight[2] ?? weight[1])
    if (lo < 100 || hi > 900 || lo > hi) continue
    const key = `${family}|${style}|${url}|${range}`
    const f = byKey.get(key) ?? { family, style, subset, weights: [], url, range }
    for (const w of lo === hi ? [lo] : [lo, hi]) if (!f.weights.includes(w)) f.weights.push(w)
    byKey.set(key, f)
  }
  return [...byKey.values()].map((f) => ({ ...f, weights: f.weights.sort((a, b) => a - b) }))
}

/** Compact @font-face rules. A file that serves several weights (a variable font) becomes one rule with a weight range. */
export function renderFontFaces(faces: FontFace[]): string {
  return faces.map((f) => {
    const w = f.weights.length > 1 ? `${f.weights[0]} ${f.weights[f.weights.length - 1]}` : String(f.weights[0])
    return `@font-face{font-family:'${f.family}';font-style:${f.style};font-weight:${w};font-display:swap;src:url(${f.url}) format('woff2');unicode-range:${f.range}}`
  }).join("\n")
}

/**
 * The files worth preloading for a page: the shopper's language's body face at regular weight (Latin script for English,
 * Arabic script for Arabic). One file; more would compete with the page's own critical resources.
 */
export function preloadFonts(faces: FontFace[], o: { locale: string; latin: string; arabic: string }): string[] {
  const [family, subset] = o.locale === "ar" ? [o.arabic, "arabic"] : [o.latin, "latin"]
  const f = faces.find((x) => x.family === family && x.subset === subset && x.style === "normal" && x.weights.some((w) => w <= 400) && x.weights[x.weights.length - 1] >= 400)
    ?? faces.find((x) => x.family === family && x.subset === subset && x.style === "normal")
  return f ? [f.url] : []
}

export type FontLoadOptions = {
  fetch?: typeof fetch
  now?: number
  /** How long the first request for a stylesheet may wait before the page uses the old link instead. */
  timeoutMs?: number
  /** Cloudflare's per-colo cache (caches.default) when running in a Worker. */
  cache?: Cache | null
  /** Keeps a background refresh alive after the response (ExecutionContext.waitUntil). */
  waitUntil?: (p: Promise<unknown>) => void
}

const FRESH_MS = 6 * 3600_000
const STALE_MS = 7 * 24 * 3600_000
const mem = new Map<string, { at: number; faces: FontFace[] }>()
const inflight = new Map<string, Promise<FontFace[] | null>>()
/** A browser the stylesheet service answers with woff2 and unicode-range subsets for. */
const UA = "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36"
const cacheKey = (url: string) => new Request(`https://fonts-cache.sedra.invalid/v1/${encodeURIComponent(url)}`)

/** Test hook: forgets everything held in this isolate. */
export function resetFontCache() { mem.clear(); inflight.clear() }

/**
 * The validated faces for a Google Fonts stylesheet URL, or null (use the stylesheet link). Fresh copies are served from
 * the isolate and the edge cache; an expired copy is served at once while a refresh runs; a first request waits at most
 * timeoutMs, and the fetch it started still fills the cache for the next one.
 */
export async function loadFontFaces(url: string, allowed: ReadonlySet<string>, o: FontLoadOptions = {}): Promise<FontFace[] | null> {
  const now = o.now ?? Date.now()
  const hit = mem.get(url)
  if (hit && now - hit.at < FRESH_MS) return hit.faces
  const refresh = () => {
    let p = inflight.get(url)
    if (!p) {
      p = (async () => {
        try {
          const r = await (o.fetch ?? fetch)(url, { headers: { "user-agent": UA, accept: "text/css,*/*;q=0.1" }, signal: AbortSignal.timeout(4000) })
          if (!r.ok || !/text\/css/i.test(r.headers.get("content-type") ?? "")) return null
          const faces = parseFontFaces(await r.text(), allowed)
          if (!faces.length) return null
          mem.set(url, { at: now, faces })
          if (o.cache) await o.cache.put(cacheKey(url), new Response(JSON.stringify(faces), { headers: { "content-type": "application/json", "cache-control": `max-age=${FRESH_MS / 1000}` } })).catch(() => undefined)
          return faces
        } catch { return null } finally { inflight.delete(url) }
      })()
      inflight.set(url, p)
      o.waitUntil?.(p)
    }
    return p
  }
  if (hit && now - hit.at < STALE_MS) { void refresh(); return hit.faces }
  if (o.cache) {
    const c = await o.cache.match(cacheKey(url)).catch(() => undefined)
    const faces = c ? ((await c.json().catch(() => null)) as FontFace[] | null) : null
    // Re-validate what comes back from the cache: only well-formed faces are ever inlined.
    if (Array.isArray(faces) && faces.length) {
      const ok = parseFontFaces(renderToGoogleShape(faces), allowed)
      if (ok.length) { mem.set(url, { at: now, faces: ok }); return ok }
    }
  }
  let timer: ReturnType<typeof setTimeout> | undefined = undefined
  const give_up = new Promise<null>((res) => { timer = setTimeout(() => res(null), o.timeoutMs ?? 800) })
  try { return await Promise.race([refresh(), give_up]) } finally { if (timer !== undefined) clearTimeout(timer) }
}

/** Writes faces back in Google's stylesheet shape so the cache read goes through the same validator as a live reply. */
function renderToGoogleShape(faces: FontFace[]): string {
  return faces.flatMap((f) => (f && typeof f === "object" && Array.isArray(f.weights) ? f.weights.map((w) => `/* ${String(f.subset)} */\n@font-face {\n  font-family: '${String(f.family)}';\n  font-style: ${String(f.style)};\n  font-weight: ${Number(w)};\n  src: url(${String(f.url)}) format('woff2');\n  unicode-range: ${String(f.range)};\n}`) : [])).join("\n")
}
