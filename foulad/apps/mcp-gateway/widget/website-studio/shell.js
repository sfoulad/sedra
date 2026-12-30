/* The shell's own interface: toolbar, main preview, checks, fallback link, panel tabs, host lifecycle. */
;(function () {
  "use strict"
  var I = window.SedraStudio._internal
  var studio = I.studio
  studio.frame = I.frame
  var S = {
    title: { en: "Website Studio", ar: "استوديو الموقع" }, preview: { en: "Preview", ar: "المعاينة" },
    draft: { en: "Draft", ar: "المسودة" }, published: { en: "Published", ar: "المنشور" },
    mobile: { en: "Phone", ar: "هاتف" }, tablet: { en: "Tablet", ar: "جهاز لوحي" }, desktop: { en: "Desktop", ar: "سطح المكتب" },
    rotate: { en: "Rotate", ar: "تدوير" }, light: { en: "Light", ar: "فاتح" }, dark: { en: "Dark", ar: "داكن" },
    home: { en: "Home", ar: "الرئيسية" }, page: { en: "Page", ar: "الصفحة" }, section: { en: "Section", ar: "القسم" }, top: { en: "Top of page", ar: "أعلى الصفحة" },
    reload: { en: "Refresh", ar: "تحديث" }, fullscreen: { en: "Full screen", ar: "ملء الشاشة" }, exit: { en: "Exit full screen", ar: "إنهاء ملء الشاشة" },
    open: { en: "Open private preview link", ar: "فتح رابط المعاينة الخاص" }, link: { en: "Create private preview link", ar: "إنشاء رابط معاينة خاص" },
    loading: { en: "Loading the preview…", ar: "جارٍ تحميل المعاينة…" },
    unavailable: { en: "The page cannot be drawn here. Use the private preview link instead.", ar: "لا يمكن عرض الصفحة هنا. استخدم رابط المعاينة الخاص." },
    never: { en: "Nothing is published yet. Choose Draft.", ar: "لم يُنشر شيء بعد. اختر المسودة." },
    note: { en: "Preview only: links, cart, sign-in and checkout are switched off. Nothing is published.", ar: "معاينة فقط: الروابط والسلة وتسجيل الدخول والدفع متوقفة. لا يُنشر شيء." },
    checks: { en: "Automatic checks", ar: "الفحوص التلقائية" }, pass: { en: "No problems found at this size.", ar: "لا مشكلات في هذا المقاس." },
    overflow: { en: "Wider than the screen", ar: "أعرض من الشاشة" }, clipped: { en: "Cut-off text", ar: "نص مقطوع" },
    contrast: { en: "Low contrast", ar: "تباين ضعيف" }, images: { en: "Images that did not load", ar: "صور لم تُحمَّل" },
    caveat: { en: "Text over pictures is not measured. Images from other sites may be blocked in this preview only.", ar: "لا يُقاس النص فوق الصور. قد تُحجب صور المواقع الأخرى في هذه المعاينة فقط." },
  }
  var t = function (k) { return studio.t(S[k]) }
  var root = document.getElementById("app")
  var host = { availableDisplayModes: [], displayMode: "inline" }
  var mounted = {}
  var tab = "preview"
  var serial = 0
  var link = null
  var ui = {}

  function el(tag, props, children) {
    var n = document.createElement(tag)
    Object.keys(props || {}).forEach(function (k) { if (k === "text") n.textContent = props[k]; else if (k.slice(0, 2) === "on") n.addEventListener(k.slice(2), props[k]); else n.setAttribute(k, props[k]) })
    ;(children || []).forEach(function (c) { if (c) n.appendChild(c) })
    return n
  }
  function choice(name, options) {
    return el("div", { class: "seg", role: "group" }, options.map(function (o) {
      var patch = {}
      patch[name] = o[0]
      return el("button", { type: "button", "data-set": name + ":" + o[0], text: o[1], "aria-pressed": String(studio.view[name] === o[0]), onclick: function () { studio.setView(patch) } })
    }))
  }

  studio.notify = function (text, kind) {
    if (!ui.status) return
    ui.status.textContent = text || ""
    ui.status.className = "status " + (kind || "info")
  }

  studio.renderPage = function (view) {
    var v = Object.assign({}, studio.view, view)
    return studio.call("website_preview_render", { source: v.source, path: v.path, locale: v.locale }).then(function (d) {
      if (!d || !d.html) throw { code: "unavailable", reason: d && d.reason, message: t(d && d.reason === "never_published" ? "never" : "unavailable") }
      return d
    })
  }

  function showReport(report) {
    var groups = ["overflow", "clipped", "contrast", "images"].filter(function (k) { return report[k].length })
    ui.checks.textContent = ""
    ui.checks.appendChild(el("h2", { text: t("checks") }))
    if (!groups.length) ui.checks.appendChild(el("p", { class: "ok", text: t("pass") }))
    groups.forEach(function (k) {
      ui.checks.appendChild(el("h3", { "data-check": k, text: t(k) + " (" + report[k].length + ")" }))
      ui.checks.appendChild(el("ul", {}, report[k].map(function (s) { return el("li", {}, [el("bdi", { text: s })]) })))
    })
    ui.checks.appendChild(el("p", { class: "muted", text: t("caveat") }))
  }

  function draw() {
    if (!ui.stage) return
    var mine = ++serial
    ui.checks.textContent = ""
    ui.stage.textContent = ""
    ui.stage.appendChild(el("p", { class: "muted", text: t("loading") }))
    var view = Object.assign({}, studio.view)
    studio.renderPage(view).then(function (page) {
      if (mine !== serial) return
      return I.frame(ui.stage, page.html, view).then(function (f) {
        if (mine !== serial) return
        fillSections(f.doc)
        showReport(I.checks(f.doc))
      })
    }).catch(function (e) {
      if (mine !== serial) return
      ui.stage.textContent = ""
      ui.stage.appendChild(el("p", { class: "fallback", text: e.code === "unavailable" ? e.message : t("unavailable") + " " + (e.message || "") }))
      ui.stage.appendChild(linkButton())
    })
  }

  /** Home sections of the page on screen, to jump to one. */
  function fillSections(doc) {
    var select = ui.sections
    select.textContent = ""
    select.appendChild(el("option", { value: "", text: t("top") }))
    var found = Array.prototype.slice.call((doc && doc.querySelectorAll("main section")) || [])
    found.forEach(function (s, i) {
      var h = s.querySelector("h1,h2,h3")
      select.appendChild(el("option", { value: String(i), text: ((h && h.textContent.trim()) || t("section") + " " + (i + 1)).slice(0, 48) }))
    })
    select.onchange = function () { var s = found[Number(select.value)]; if (s && select.value !== "") s.scrollIntoView(); else if (doc.defaultView) doc.defaultView.scrollTo(0, 0) }
  }

  function linkButton() {
    return el("button", { type: "button", class: "link", text: t(link ? "open" : "link"), onclick: function () {
      if (link) return void studio.openLink(link).catch(function () { studio.notify(link) })
      studio.call("website_preview_link", {}).then(function (d) {
        link = d && d.preview_url
        if (!link) return studio.notify(t("unavailable"), "error")
        render()
        studio.notify(link)
      }).catch(function (e) { studio.notify(e.message, "error") })
    } })
  }

  function pages() {
    var list = [["/", t("home")]]
    var cfg = studio.site && studio.site.draft
    ;((cfg && cfg.pages) || []).forEach(function (p) {
      if (p && /^[a-z0-9-]{1,80}$/.test(p.slug)) list.push(["/pages/" + p.slug, studio.t(typeof p.title === "object" ? p.title : { en: p.title }) || p.slug])
    })
    return list
  }

  function previewTab() {
    ui.sections = el("select", { "aria-label": t("section") })
    var page = el("select", { "aria-label": t("page"), onchange: function () { studio.setView({ path: page.value }) } }, pages().map(function (p) { return el("option", { value: p[0], text: p[1] }) }))
    page.value = studio.view.path
    ui.stage = el("div", { class: "stage" })
    ui.checks = el("div", { class: "checks" })
    var v = studio.view
    return el("div", {}, [
      el("div", { class: "bar" }, [
        choice("source", [["draft", t("draft")], ["published", t("published")]]),
        choice("device", [["mobile", t("mobile")], ["tablet", t("tablet")], ["desktop", t("desktop")]]),
        v.device === "desktop" ? null : el("button", { type: "button", "data-set": "rotate", text: t("rotate"), "aria-pressed": String(v.landscape), onclick: function () { studio.setView({ landscape: !studio.view.landscape }) } }),
        choice("locale", [["en", "English"], ["ar", "العربية"]]),
        choice("appearance", [["light", t("light")], ["dark", t("dark")]]),
        page, ui.sections,
        el("button", { type: "button", text: t("reload"), onclick: function () { studio.refresh() } }),
        linkButton(),
      ]),
      el("p", { class: "muted", text: t("note") }),
      ui.stage, ui.checks,
    ])
  }

  function render() {
    document.documentElement.lang = studio.lang
    document.documentElement.dir = studio.lang === "ar" ? "rtl" : "ltr"
    var tabs = [{ id: "preview", title: S.preview }].concat(I.panels)
    var full = host.availableDisplayModes.indexOf("fullscreen") >= 0
    ui.status = el("p", { class: "status", role: "status" })
    var body = el("div", { class: "body" })
    root.textContent = ""
    root.appendChild(el("header", {}, [
      el("h1", { text: t("title") }),
      el("nav", { role: "tablist" }, tabs.length > 1 ? tabs.map(function (p) {
        return el("button", { type: "button", role: "tab", "data-tab": p.id, "aria-selected": String(p.id === tab), text: studio.t(p.title), onclick: function () { tab = p.id; render() } })
      }) : []),
      full ? el("button", { type: "button", "data-set": "fullscreen", text: t(host.displayMode === "fullscreen" ? "exit" : "fullscreen"), onclick: function () {
        I.request("ui/request-display-mode", { mode: host.displayMode === "fullscreen" ? "inline" : "fullscreen" }).then(function (r) { if (r.mode) { host.displayMode = r.mode; render() } }).catch(function () {})
      } }) : null,
    ]))
    root.appendChild(ui.status)
    root.appendChild(body)
    if (tab === "preview") { body.appendChild(previewTab()); draw(); return }
    ui.stage = null
    var panel = I.panels.filter(function (p) { return p.id === tab })[0]
    // A panel keeps its container (and whatever the person typed) between visits.
    var m = mounted[tab]
    if (!m) {
      m = mounted[tab] = el("section", { class: "panel", "data-panel": tab })
      body.appendChild(m)
      try { panel.mount(m, studio) } catch (e) { studio.notify(String(e.message || e), "error") }
    } else body.appendChild(m)
  }

  studio.setView = function (patch) {
    Object.assign(studio.view, patch)
    if (tab === "preview") render()
  }

  function updatePanels() {
    I.panels.forEach(function (p) { if (mounted[p.id] && p.update) try { p.update(studio) } catch (e) { studio.notify(String(e.message || e), "error") } })
  }
  studio.refresh = function () {
    return studio.call("website_get", {}).then(function (d) {
      studio.site = d
      link = null
      render()
      updatePanels()
    }).catch(function (e) { render(); studio.notify(e.message, "error") })
  }

  function context(c) {
    if (!c) return
    if (c.locale) studio.lang = /^ar\b/i.test(c.locale) ? "ar" : "en"
    if (c.availableDisplayModes) host.availableDisplayModes = c.availableDisplayModes
    if (c.displayMode) host.displayMode = c.displayMode
    if (c.theme === "dark" || c.theme === "light") document.documentElement.setAttribute("data-theme", c.theme)
  }

  var started = false
  function start() {
    if (started) return
    started = true
    studio.refresh()
  }

  I.listen(function (method, params) {
    if (method === "ui/notifications/tool-input") I.setTenant((params.arguments || {}).tenant)
    // The tool that opened the studio finished: read the draft through the studio's own call.
    if (method === "ui/notifications/tool-result") start()
    if (method === "ui/notifications/host-context-changed") { var before = studio.lang + host.displayMode; context(params); if (started && before !== studio.lang + host.displayMode) { render(); updatePanels() } }
  })

  function boot() {
    I.request("ui/initialize", { protocolVersion: "2026-01-26", appInfo: { name: "sedra-website-studio", version: "1" }, clientInfo: { name: "sedra-website-studio", version: "1" }, appCapabilities: { availableDisplayModes: ["inline", "fullscreen"] } }).then(function (r) {
      context(r.hostContext)
      studio.view.locale = studio.lang
      I.post({ method: "ui/notifications/initialized", params: {} })
      if (window.ResizeObserver) new ResizeObserver(function () { I.post({ method: "ui/notifications/size-changed", params: { width: document.documentElement.scrollWidth, height: Math.ceil(root.getBoundingClientRect().height) + 24 } }) }).observe(root)
      root.textContent = t("loading")
      // A host that opens the view after the tool finished may send no tool-result.
      setTimeout(start, 800)
    }).catch(function (e) { root.textContent = e.message })
  }
  // Panels register after this file runs; boot once the whole bundle has been evaluated.
  setTimeout(boot, 0)
})()
