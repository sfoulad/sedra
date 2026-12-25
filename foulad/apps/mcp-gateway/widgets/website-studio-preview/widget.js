"use strict"
// Website Studio preview widget (MCP Apps, ui://sedra/website-studio-preview-v1.html).
// Renders nothing itself: it frames the canonical storefront (https://sedra.one/<address>) at the real device size and
// lists the findings of website.preview_report. No fetch, no credentials, no markup from data (text nodes only).
// Tool calls are limited to READ_TOOLS (read-only tools). The only secret it can hold is the short-lived private
// preview token inside the preview link, which it puts in the frame URL and nowhere else.

/*PURE-START*/
const PREVIEW_ORIGIN = "https://sedra.one"
const READ_TOOLS = ["website_preview_report"]
const FRAME_SANDBOX = "allow-same-origin"
const DEVICES = { mobile: [390, 844], tablet: [820, 1180], desktop: [1440, 900] }
const ADDRESS = /^[a-z0-9](?:[a-z0-9-]{1,38}[a-z0-9])$/
const TOKEN = /^[A-Za-z0-9_-]{10,200}$/
const SLUG = /^[a-z0-9-]{1,60}$/
const ANCHOR = /^[a-z0-9-]{1,40}$/
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c]/g

/** Bounded plain text: control and bidi-override characters removed. Never interpreted as markup. */
function str(v, max) {
  max = max || 300
  if (typeof v === "number" && Number.isFinite(v)) return String(v)
  if (typeof v !== "string") return ""
  const s = v.replace(CONTROL, "")
  return s.length > max ? s.slice(0, max) + "\u2026" : s
}
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v)
const list = (v, n) => (Array.isArray(v) ? v.slice(0, n || 100) : [])

/** The real viewport of a device and orientation (desktop is landscape by nature). */
function viewport(device, orientation) {
  const d = DEVICES[device]
  if (!d) return null
  const land = device === "desktop" ? orientation !== "portrait" : orientation === "landscape"
  return land ? { width: Math.max(d[0], d[1]), height: Math.min(d[0], d[1]) } : { width: Math.min(d[0], d[1]), height: Math.max(d[0], d[1]) }
}

/** The preview token inside a preview link, only if the link is on the Sedra origin for this address. */
function tokenOf(link, address) {
  try {
    const u = new URL(String(link))
    if (u.origin !== PREVIEW_ORIGIN || u.username || u.password || !ADDRESS.test(address) || !u.pathname.startsWith("/" + address + "/")) return null
    const t = u.searchParams.get("preview")
    return t && TOKEN.test(t) ? t : null
  } catch (e) { return null }
}

/** The one place a frame URL is built. Null for anything that is not the Sedra origin and a valid address, page, anchor and token. */
function frameUrl(address, o) {
  o = o || {}
  if (typeof address !== "string" || !ADDRESS.test(address)) return null
  if (o.token != null && !TOKEN.test(o.token)) return null
  if (o.page != null && !SLUG.test(o.page)) return null
  if (o.anchor != null && !ANCHOR.test(o.anchor)) return null
  const q = []
  if (o.lang === "en" || o.lang === "ar") q.push("lang=" + o.lang)
  if (o.token) q.push("preview=" + o.token)
  const u = PREVIEW_ORIGIN + "/" + address + (o.page ? "/pages/" + o.page : "/") + (q.length ? "?" + q.join("&") : "") + (o.anchor ? "#" + o.anchor : "")
  return new URL(u).origin === PREVIEW_ORIGIN ? u : null
}

/** A tool call is allowed only for the read-only tools above, whatever the caller asks. */
function allowedCall(name) { return READ_TOOLS.indexOf(name) !== -1 }

/** Normalises a gateway result envelope ({ ok, data }) into what the views read. */
function parseResult(env) {
  const d = isObj(env) && env.ok === true && isObj(env.data) ? env.data : null
  if (!d) return { kind: "none" }
  if (Array.isArray(d.coverage)) {
    return {
      kind: "report", target: d.target === "published" ? "published" : "draft", available: d.available !== false,
      address: typeof d.address === "string" && ADDRESS.test(d.address) ? d.address : null,
      frame: typeof d.frame_url === "string" ? d.frame_url : null, appearance: ["light", "dark", "system"].indexOf(d.appearance) >= 0 ? d.appearance : "light",
      pages: list(d.pages, 31).map((p) => ({ slug: typeof p.slug === "string" && SLUG.test(p.slug) ? p.slug : null, title: { en: str(p.title && p.title.en, 80), ar: str(p.title && p.title.ar, 80) }, sections: list(p.sections, 30).map((s) => ({ type: str(s.type, 40), anchor: typeof s.anchor === "string" && ANCHOR.test(s.anchor) ? s.anchor : null, hidden: s.hidden === true })) })),
      findings: list(d.findings, 200).map((f) => ({ category: str(f.category, 40), severity: f.severity === "error" ? "error" : "warning", device: str(f.device, 10), locale: str(f.locale, 4), pointer: str(f.pointer, 120), message: str(f.message, 240), basis: str(f.basis, 20) })),
      coverage: list(d.coverage, 12).map((c) => ({ category: str(c.category, 40), findings: typeof c.findings === "number" ? c.findings : 0, basis: str(c.basis, 200), notMeasured: str(c.not_measured, 200) })),
      text: str(d.text, 1500),
    }
  }
  if (typeof d.frame_url === "string") return { kind: "link", frame: d.frame_url, expires: str(d.expires_at, 40) }
  return { kind: "none" }
}
/*PURE-END*/

const T = {
  en: { title: "Website preview", published: "Published", draft: "Draft", mobile: "Mobile", tablet: "Tablet", desktop: "Desktop", portrait: "Portrait", landscape: "Landscape", en: "English", ar: "Arabic", page: "Page", section: "Section", home: "Home", whole: "Whole page", full: "Full screen", fit: "Fit to width", open: "Open the page", checks: "Automated checks", none: "No findings in the configuration checks.", nm: "Not measured in a browser", needDraft: "To see unpublished changes, ask the assistant to create a draft preview link.", noframe: "No preview address is available for this business. Use the link in the assistant's reply.", appearance: "Appearance set by the business", real: "Rendered at the real device size", scaled: "shown scaled", loading: "Loading preview", unavailable: "This website has never been published. Use Draft.", findingsFor: "Findings for this device and language", err: "error", warn: "warning" },
  ar: { title: "معاينة الموقع", published: "المنشور", draft: "المسودة", mobile: "جوال", tablet: "جهاز لوحي", desktop: "سطح المكتب", portrait: "طولي", landscape: "عرضي", en: "الإنجليزية", ar: "العربية", page: "الصفحة", section: "القسم", home: "الرئيسية", whole: "الصفحة كاملة", full: "ملء الشاشة", fit: "ملاءمة العرض", open: "افتح الصفحة", checks: "الفحوصات التلقائية", none: "لا توجد ملاحظات في فحوصات الإعدادات.", nm: "لم يُقَس في متصفح", needDraft: "لرؤية التغييرات غير المنشورة اطلب من المساعد إنشاء رابط معاينة للمسودة.", noframe: "لا يوجد عنوان معاينة لهذا النشاط. استخدم الرابط في رد المساعد.", appearance: "المظهر الذي حدده النشاط", real: "يُعرض بحجم الجهاز الحقيقي", scaled: "معروض بتصغير", loading: "جارٍ تحميل المعاينة", unavailable: "لم يُنشر هذا الموقع بعد. استخدم المسودة.", findingsFor: "ملاحظات هذا الجهاز وهذه اللغة", err: "خطأ", warn: "تنبيه" },
}

const state = { ui: "en", device: "mobile", orientation: "portrait", lang: "en", source: "draft", page: null, section: null, fit: true, report: null, token: null, tokenAddress: null, tenant: null, modes: [], mode: "inline", loading: false, error: "" }
const $ = (id) => document.getElementById(id)
const t = (k) => (T[state.ui] && T[state.ui][k]) || T.en[k] || k

function h(tag, attrs, kids) {
  const el = document.createElement(tag)
  for (const k of Object.keys(attrs || {})) {
    const v = attrs[k]
    if (k === "text") el.textContent = v
    else if (k === "on") for (const e of Object.keys(v)) el.addEventListener(e, v[e])
    else if (v === true) el.setAttribute(k, "")
    else if (v !== false && v != null) el.setAttribute(k, String(v))
  }
  for (const c of kids || []) if (c) el.appendChild(c)
  return el
}

// ---- host bridge (JSON-RPC 2.0 over postMessage, only to and from the host frame)
let nextId = 1
const pending = new Map()
const send = (m) => window.parent.postMessage(Object.assign({ jsonrpc: "2.0" }, m), "*")
const request = (method, params) => new Promise((res, rej) => { const id = nextId++; pending.set(id, { res, rej }); send({ id, method, params }) })
function callTool(name, args) {
  if (!allowedCall(name)) return Promise.reject(new Error("tool not allowed"))
  return request("tools/call", { name, arguments: args })
}
window.addEventListener("message", (ev) => {
  if (ev.source !== window.parent) return
  const m = ev.data
  if (!m || m.jsonrpc !== "2.0") return
  if (m.id !== undefined && !m.method) { const p = pending.get(m.id); if (p) { pending.delete(m.id); m.error ? p.rej(m.error) : p.res(m.result) } return }
  if (m.method === "ui/notifications/tool-input" && m.params && isObj(m.params.arguments)) { const tn = m.params.arguments.tenant; if (typeof tn === "string" && /^[A-Za-z0-9_.-]{1,64}$/.test(tn)) state.tenant = tn }
  else if (m.method === "ui/notifications/tool-result" && m.params) onResult(m.params.structuredContent)
  else if (m.method === "ui/notifications/host-context-changed" && m.params) onContext(m.params)
})
function onContext(c) {
  if (!isObj(c)) return
  if (typeof c.locale === "string") state.ui = c.locale.toLowerCase().indexOf("ar") === 0 ? "ar" : "en"
  if (Array.isArray(c.availableDisplayModes)) state.modes = c.availableDisplayModes.filter((x) => typeof x === "string")
  if (typeof c.displayMode === "string") state.mode = c.displayMode
  render()
}

function onResult(env) {
  const r = parseResult(env)
  if (r.kind === "report") {
    state.report = r
    state.source = r.target
    if (r.target === "published" && !r.available) state.source = "draft"
    render()
    return
  }
  if (r.kind === "link") {
    const addr = state.report && state.report.address
    // Without a report the address is read from the link itself (path /<address>/), validated like any frame URL.
    const m = /^https:\/\/sedra\.one\/([a-z0-9-]+)\//.exec(r.frame)
    const address = addr || (m && ADDRESS.test(m[1]) ? m[1] : null)
    const tok = address ? tokenOf(r.frame, address) : null
    if (tok) { state.token = tok; state.tokenAddress = address; state.source = "draft" }
    // One read-only call for the findings and the page list; the preview link is never created from here.
    if (!state.report && address && !state.loading) {
      state.loading = true
      const args = { target: "draft" }
      if (state.tenant) args.tenant = state.tenant
      callTool("website_preview_report", args).then((res) => { state.loading = false; onResult(res && res.structuredContent) }, () => { state.loading = false; state.error = "report" ; render() })
    }
    render()
  }
}

function current() {
  const r = state.report
  const address = r ? r.address : state.tokenAddress
  if (!address) return null
  const draft = state.source === "draft"
  if (draft && !state.token) return { url: null, needDraft: true, address }
  const pg = r && state.page != null ? r.pages.find((p) => p.slug === (state.page === "" ? null : state.page)) : null
  return { url: frameUrl(address, { token: draft ? state.token : null, page: pg && pg.slug ? pg.slug : null, lang: state.lang, anchor: state.section }), needDraft: false, address }
}

function btn(label, pressed, on, extra) { return h("button", Object.assign({ type: "button", text: label, "aria-pressed": pressed === null ? null : String(pressed), on: { click: on } }, extra || {})) }
function group(label, items) { return h("div", { class: "grp", role: "group", "aria-label": label }, items) }
function select(label, opts, value, on) {
  const s = h("select", { "aria-label": label, on: { change: (e) => on(e.target.value) } }, opts.map((o) => h("option", { value: o[0], text: o[1], selected: o[0] === value })))
  return s
}

function render() {
  const app = $("app")
  document.documentElement.lang = state.ui
  document.documentElement.dir = state.ui === "ar" ? "rtl" : "ltr"
  app.replaceChildren()
  const r = state.report
  const cur = current()
  const vp = viewport(state.device, state.orientation)
  const bar = h("div", { class: "bar" }, [
    group(t("title"), [btn(t("published"), state.source === "published", () => { state.source = "published"; render() }, { disabled: r ? !r.available : false }), btn(t("draft"), state.source === "draft", () => { state.source = "draft"; render() })]),
    group("Device", ["mobile", "tablet", "desktop"].map((d) => btn(t(d), state.device === d, () => { state.device = d; state.fit = d !== "mobile"; render() }))),
    group("Orientation", ["portrait", "landscape"].map((o) => btn(t(o), state.orientation === o, () => { state.orientation = o; render() }))),
    group("Language", ["en", "ar"].map((l) => btn(t(l), state.lang === l, () => { state.lang = l; render() }))),
  ])
  app.appendChild(bar)
  if (r) {
    const pages = [["", t("home")]].concat(r.pages.filter((p) => p.slug).map((p) => [p.slug, p.title[state.lang] || p.title.en || p.slug]))
    const pg = r.pages.find((p) => p.slug === (state.page || null)) || r.pages[0]
    const secs = [["", t("whole")]].concat(pg ? pg.sections.map((s, i) => [s.anchor || "", s.type + " " + (i + 1)]).filter((x) => x[0]) : [])
    app.appendChild(h("div", { class: "bar" }, [
      select(t("page"), pages, state.page || "", (v) => { state.page = v || null; state.section = null; render() }),
      select(t("section"), secs, state.section || "", (v) => { state.section = v || null; render() }),
      btn(t("fit"), state.fit, () => { state.fit = !state.fit; render() }),
      state.modes.indexOf("fullscreen") >= 0 ? btn(t("full"), state.mode === "fullscreen", () => { request("ui/request-display-mode", { mode: state.mode === "fullscreen" ? "inline" : "fullscreen" }).then((x) => { if (x && typeof x.mode === "string") { state.mode = x.mode; render() } }, () => {}) }) : null,
      cur && cur.url ? btn(t("open"), null, () => { request("ui/open-link", { url: cur.url }).catch(() => {}) }) : null,
    ]))
  }
  if (!r && !cur) app.appendChild(h("p", { class: "note", text: t("loading") }))
  if (r && !r.available) app.appendChild(h("p", { class: "note", text: t("unavailable") }))
  if (cur && cur.needDraft) app.appendChild(h("p", { class: "note", text: t("needDraft") }))
  if (cur && cur.url && vp) {
    const scale = state.fit ? Math.min(1, Math.max(0.2, (Math.min(window.innerWidth, 1200) - 40) / vp.width)) : 1
    const frame = h("iframe", { src: cur.url, title: t("title") + " " + vp.width + "x" + vp.height, width: vp.width, height: vp.height, sandbox: FRAME_SANDBOX, referrerpolicy: "no-referrer", loading: "eager" })
    frame.style.width = vp.width + "px"; frame.style.height = vp.height + "px"
    const shell = h("div", { class: "shell" }, [frame])
    shell.style.width = vp.width + "px"; shell.style.height = vp.height + "px"
    const stage = h("div", { class: "stage", role: "region", "aria-label": t("title"), tabindex: "0" })
    const outer = h("div", {}, [shell])
    if (scale < 1) { shell.style.transform = "scale(" + scale + ")"; outer.style.width = Math.round(vp.width * scale) + "px"; outer.style.height = Math.round(vp.height * scale) + "px"; outer.style.margin = "0 auto" }
    stage.appendChild(outer)
    app.appendChild(stage)
    app.appendChild(h("p", { class: "note", text: t("real") + ": " + vp.width + " x " + vp.height + (scale < 1 ? " (" + t("scaled") + " " + Math.round(scale * 100) + "%)" : "") + ". " + t("appearance") + ": " + (r ? r.appearance : "light") }))
  } else if (cur && !cur.url && !cur.needDraft) app.appendChild(h("p", { class: "note", text: t("noframe") }))
  if (r) app.appendChild(findings(r))
  size()
}

function findings(r) {
  const mine = r.findings.filter((f) => (f.device === "all" || f.device === state.device) && (f.locale === "all" || f.locale === state.lang))
  const box = h("section", { "aria-label": t("checks") }, [h("h2", { text: t("checks"), class: "note" })])
  box.appendChild(h("p", { class: "note", text: t("findingsFor") + ": " + mine.length }))
  if (!mine.length) box.appendChild(h("p", { class: "note", text: t("none") }))
  else box.appendChild(h("ul", { class: "find" }, mine.slice(0, 60).map((f) => h("li", {}, [h("span", { class: "tag " + (f.severity === "error" ? "err" : "warn"), text: f.severity === "error" ? t("err") : t("warn") }), h("span", { class: "tag", text: f.category }), h("span", { text: f.message }), h("span", { class: "mono", text: " " + f.pointer })]))))
  const det = h("details", {}, [h("summary", { text: t("nm") }), h("table", {}, [h("tbody", {}, r.coverage.map((c) => h("tr", {}, [h("td", { text: c.category }), h("td", { text: String(c.findings) }), h("td", { text: c.basis + (c.notMeasured ? " | " + c.notMeasured : "") })])))])])
  box.appendChild(det)
  return box
}

function size() { send({ method: "ui/notifications/size-changed", params: { height: Math.ceil(document.documentElement.scrollHeight) } }) }

// ChatGPT exposes the tool output as a global too; it is read the same way and validated by the same parser.
function readGlobals() { const o = window.openai; if (o && o.locale) onContext({ locale: o.locale }); if (o && o.toolOutput) onResult(o.toolOutput) }
render()
readGlobals(); setTimeout(readGlobals, 300)
request("ui/initialize", { protocolVersion: "2026-01-26", clientInfo: { name: "sedra-website-preview", version: "1.0.0" }, appCapabilities: {} }).then((r) => { send({ method: "ui/notifications/initialized", params: {} }); if (r && r.hostContext) onContext(r.hostContext) }, () => {})
