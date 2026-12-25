/*
 * Sedra Website Studio: the one shared component library (MCP Apps view) for ChatGPT, Claude and any Sedra surface that
 * embeds it and speaks the MCP Apps host protocol (postMessage JSON-RPC).
 *
 * The view has no credential and no network access. Everything it reads or changes goes through MCP tool calls that the
 * host forwards under the signed-in person's permissions (tools/call).
 *
 * PANEL CONTRACT (add panels/<name>.js, then `node scripts/build-studio-widget.mjs`; panels are concatenated by name):
 *
 *   SedraStudio.register({
 *     id: "sections",                        // unique, [a-z0-9-]
 *     title: { en: "Sections", ar: "الأقسام" },
 *     order: 10,                             // tab order; the preview tab is first
 *     mount(el, studio) {},                  // once, the first time the tab is opened; el is the panel's own container
 *     update(studio) {},                     // optional: after the draft was read again
 *   })
 *
 * studio (all a panel may use):
 *   studio.site                 website.get data: { draft, draft_revision, theme, published_version, has_unpublished_changes, address_url } or null
 *   studio.lang                 "en" | "ar", the interface language (the preview language is studio.view.locale)
 *   studio.t({ en, ar })        the text in the interface language
 *   studio.call(tool, args)     one Sedra tool; resolves to `data`, rejects with { code, message, reason, data }.
 *                               Only STUDIO_CALLS are accepted; publishing is never one of them.
 *   studio.updateDraft(patch, { theme_id })  website_update_draft with if_revision, then refresh(). A concurrent edit
 *                               (from Sedra Apple or another assistant) rejects with reason "revision_conflict": the draft
 *                               has already been read again, so re-apply the person's change to studio.site.draft.
 *   studio.refresh()            reads the draft again, redraws the preview and calls update() on mounted panels
 *   studio.view                 { source: "draft"|"published", path, device, landscape, locale, appearance }
 *   studio.setView(partial)     changes the main preview
 *   studio.renderPage(view)     Promise of { html, status } for any view (before/after comparison)
 *   studio.frame(container, html, view)  draws html at the device's real width, scaled to fit, inert;
 *                               returns Promise of { iframe, doc, size }
 *   studio.notify(text, kind)   status line ("info" | "error")
 *   studio.openLink(url)        asks the host to open an https link
 *   studio.sendMessage(text)    puts the person's request into the conversation (ui/message), for the assistant to act on
 * Text from Sedra goes into the DOM with textContent only, never innerHTML.
 */
;(function () {
  "use strict"
  var WRITES = { website_update_draft: 1, website_preview_link: 1, website_discard_draft: 1, website_apply_template: 1, media_import_url: 1, media_upload_url_create: 1, media_update: 1, media_replace_in_draft: 1 }
  // Allowlist: website draft and media tools. No publish, rollback, unpublish, schedule, orders or payments.
  var STUDIO_CALLS = ["website_get", "website_schema", "website_diff", "website_versions_list", "website_validate_draft", "website_preview_render", "website_themes_list", "website_themes_get", "media_search", "media_get", "media_library_search", "media_library_get", "media_usage"].concat(Object.keys(WRITES))

  var panels = []
  // A Map, so an id sent by the host can only ever find a reply handler the shell registered.
  var pending = new Map()
  var seq = 0
  var tenant
  var listeners = []

  function post(msg) { window.parent.postMessage(Object.assign({ jsonrpc: "2.0" }, msg), "*") }
  function request(method, params) {
    return new Promise(function (resolve, reject) {
      var id = ++seq
      var timer = setTimeout(function () { pending.delete(id); reject({ code: "timeout", message: method + " timed out" }) }, 45000)
      pending.set(id, function (m) {
        clearTimeout(timer)
        if (m.error) reject({ code: "host_error", message: String(m.error.message || method + " failed") })
        else resolve(m.result || {})
      })
      post({ id: id, method: method, params: params })
    })
  }

  window.addEventListener("message", function (e) {
    var m = e.data
    if (e.source !== window.parent || !m || m.jsonrpc !== "2.0") return
    if (m.method === undefined) {
      var reply = pending.get(m.id)
      if (typeof reply === "function") { pending.delete(m.id); reply(m) }
      return
    }
    if (m.id !== undefined) {
      // Requests from the host: ping and teardown.
      post(m.method === "ping" || m.method === "ui/resource-teardown" ? { id: m.id, result: {} } : { id: m.id, error: { code: -32601, message: "Method not found" } })
      return
    }
    listeners.forEach(function (f) { f(m.method, m.params || {}) })
  })

  function key() {
    var b = new Uint8Array(12)
    crypto.getRandomValues(b)
    return "studio-" + Array.prototype.map.call(b, function (x) { return x.toString(16).padStart(2, "0") }).join("")
  }

  function envelope(result) {
    var env = result && result.structuredContent
    if (!env && result && result.content) {
      var text = String((result.content[0] || {}).text || "")
      try { env = JSON.parse(text.slice(text.indexOf("{"))) } catch (e) { env = null }
    }
    return env
  }

  function call(tool, args) {
    if (STUDIO_CALLS.indexOf(tool) < 0) return Promise.reject({ code: "forbidden", message: "Not available in Website Studio" })
    var a = Object.assign({}, args || {})
    if (tenant && !a.tenant) a.tenant = tenant
    if (WRITES[tool] && !a.idempotency_key) a.idempotency_key = key()
    return request("tools/call", { name: tool, arguments: a }).then(function (r) {
      var env = envelope(r)
      if (env && env.ok) return env.data
      var err = (env && env.error) || {}
      var um = err.user_message || {}
      throw { code: err.code || "error", message: um[studio.lang] || err.message || "The request failed", reason: err.details && err.details.reason, data: err.details }
    })
  }

  var studio = {
    site: null,
    lang: "en",
    view: { source: "draft", path: "/", device: "mobile", landscape: false, locale: "en", appearance: "light" },
    t: function (v) { return (v && (v[studio.lang] || v.en)) || "" },
    call: call,
    updateDraft: function (patch, opts) {
      var a = { patch: patch }
      if (opts && opts.theme_id) a.theme_id = opts.theme_id
      if (studio.site && studio.site.draft_revision) a.if_revision = studio.site.draft_revision
      return call("website_update_draft", a).then(
        function (d) { return studio.refresh().then(function () { return d }) },
        function (e) {
          if (e.reason !== "revision_conflict") throw e
          return studio.refresh().then(function () { throw e })
        })
    },
    sendMessage: function (text) {
      return request("ui/message", { role: "user", content: [{ type: "text", text: String(text) }] }).then(function (r) {
        if (r.isError) throw { code: "host_error", message: "The assistant did not accept the message" }
        return r
      })
    },
    openLink: function (url) {
      if (!/^https:\/\//.test(url)) return Promise.reject({ code: "invalid_input", message: "Only https links" })
      return request("ui/open-link", { url: url })
    },
  }

  var api = {
    register: function (panel) {
      if (!panel || !/^[a-z0-9-]+$/.test(panel.id) || panel.id === "preview" || panels.some(function (p) { return p.id === panel.id })) throw new Error("A panel needs a unique id")
      panels.push(panel)
      panels.sort(function (a, b) { return (a.order || 0) - (b.order || 0) })
    },
  }
  window.SedraStudio = api
  // Used by frame.js and shell.js only (same bundle).
  api._internal = {
    studio: studio,
    panels: panels,
    request: request,
    post: post,
    listen: function (f) { listeners.push(f) },
    setTenant: function (t) { if (typeof t === "string" && t) tenant = t },
  }
})()
