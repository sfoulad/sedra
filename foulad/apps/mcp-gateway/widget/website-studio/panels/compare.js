/*
 * Before and after: the published website against the draft, drawn by the same renderer and frame as the preview
 * (studio.renderPage, studio.frame). The change list comes from website_diff. Accept writes nothing (it confirms the
 * reviewed revision), discard undoes one change in the draft, refine is a message to the assistant. Never publishes.
 */
;(function () {
  "use strict"
  var S = {
    title: { en: "Before and after", ar: "قبل وبعد" }, side: { en: "Side by side", ar: "جنبًا إلى جنب" }, slider: { en: "Slider", ar: "شريط المقارنة" },
    mobile: { en: "Phone", ar: "هاتف" }, desktop: { en: "Desktop", ar: "سطح المكتب" }, before: { en: "Published", ar: "المنشور" }, after: { en: "Draft", ar: "المسودة" },
    against: { en: "Compare with", ar: "المقارنة مع" }, current: { en: "Published now", ar: "المنشور حاليًا" }, version: { en: "Version", ar: "الإصدار" },
    none: { en: "The draft is the same as the published website.", ar: "المسودة مطابقة للموقع المنشور." },
    never: { en: "Nothing is published yet, so there is nothing to compare with.", ar: "لم يُنشر شيء بعد، فلا يوجد ما تتم المقارنة معه." },
    older: { en: "An earlier version can only be restored as a whole, and a person has to approve it. Ask the assistant to restore it.", ar: "لا يُستعاد الإصدار السابق إلا كاملًا وبعد موافقة شخص. اطلب من المساعد استعادته." },
    show: { en: "Show", ar: "عرض" }, accept: { en: "Accept", ar: "قبول" }, accepted: { en: "Accepted", ar: "مقبول" }, discard: { en: "Discard", ar: "تجاهل" }, refine: { en: "Refine", ar: "تحسين" },
    send: { en: "Ask the assistant", ar: "اطلب من المساعد" }, wish: { en: "What should be different?", ar: "ما الذي تريد تغييره؟" },
    added: { en: "Added", ar: "مضاف" }, removed: { en: "Removed", ar: "محذوف" }, changed: { en: "Changed", ar: "معدَّل" }, reordered: { en: "Moved", ar: "مُعاد ترتيبه" },
    stale: { en: "The draft was changed somewhere else. Nothing was done. Review the changes again.", ar: "تغيّرت المسودة من مكان آخر. لم يُنفَّذ شيء. راجع التغييرات مرة أخرى." },
    discarded: { en: "Discarded in the draft. Nothing was published.", ar: "أُلغي التغيير في المسودة. لم يُنشر شيء." },
    waiting: { en: "Waiting for approval in the Sedra app. Nothing changed yet.", ar: "بانتظار الموافقة في تطبيق سيدرا. لم يتغير شيء بعد." },
    sent: { en: "Sent to the assistant.", ar: "أُرسل إلى المساعد." },
    note: { en: "Accepting keeps a change in the draft. Nothing here publishes.", ar: "القبول يُبقي التغيير في المسودة. لا يُنشر شيء من هنا." },
    position: { en: "Slider position", ar: "موضع شريط المقارنة" },
  }
  var COLOURS = { added: "#15803d", removed: "#b91c1c", changed: "#b45309", reordered: "#1d4ed8" }

  var state = { mode: "side", device: "mobile", locale: null, path: "/", against: null, diff: null, versions: [], accepted: {} }
  var root, studio, ui = {}, frames = {}, serial = 0, loading = 0

  var t = function (k) { return studio.t(S[k]) }
  function el(tag, props, children) {
    var n = document.createElement(tag)
    Object.keys(props || {}).forEach(function (k) { if (k === "text") n.textContent = props[k]; else if (k.slice(0, 2) === "on") n.addEventListener(k.slice(2), props[k]); else n.setAttribute(k, props[k]) })
    ;(children || []).forEach(function (c) { if (c) n.appendChild(c) })
    return n
  }
  function choice(name, options) {
    return el("div", { class: "seg", role: "group" }, options.map(function (o) {
      return el("button", { type: "button", "data-compare": name + ":" + o[0], text: o[1], "aria-pressed": String(state[name] === o[0]), onclick: function () { state[name] = o[0]; render() } })
    }))
  }

  /** The marked elements of one side: sections carry data-sedra-id in the storefront's own HTML. */
  function mark(doc, side) {
    if (!doc || !doc.head) return
    var rules = ((state.diff && state.diff.changes) || []).filter(function (c) {
      return (c.page ? "/pages/" + c.page : "/") === state.path
    }).map(function (c) {
      var ids = c.area === "section_order" ? c.moved || [] : c.section_id ? [c.section_id] : []
      if ((c.kind === "added" && side === "before") || (c.kind === "removed" && side === "after")) return ""
      return ids.filter(function (id) { return /^[A-Za-z0-9_#-]{1,60}$/.test(id) }).map(function (id) {
        return '[data-sedra-id="' + id + '"]{outline:3px ' + (c.kind === "reordered" ? "dashed " : "solid ") + COLOURS[c.kind] + ";outline-offset:-3px}"
      }).join("")
    })
    var style = doc.createElement("style")
    style.textContent = rules.join("")
    doc.head.appendChild(style)
  }

  function reveal(change) {
    var path = change.page ? "/pages/" + change.page : "/"
    var go = function () {
      ;["before", "after"].forEach(function (side) {
        var doc = frames[side]
        var found = doc && change.section_id && doc.querySelector('[data-sedra-id="' + String(change.section_id).replace(/["\\]/g, "") + '"]')
        if (found) found.scrollIntoView({ block: "start" })
        else if (doc && doc.defaultView && !change.section_id) doc.defaultView.scrollTo(0, 0)
      })
    }
    if (state.path === path) return go()
    state.path = path
    render(go)
  }

  /** Scrolling one side scrolls the other, so the same part of the page stays in view. */
  function link(a, b) {
    var lock = false
    ;[[a, b], [b, a]].forEach(function (pair) {
      var from = pair[0].defaultView, to = pair[1].defaultView
      if (!from || !to) return
      from.addEventListener("scroll", function () {
        if (lock) return
        lock = true
        to.scrollTo(0, from.scrollY)
        requestAnimationFrame(function () { lock = false })
      })
    })
  }

  function drawStages(then) {
    var mine = ++serial
    frames = {}
    var boxes = {}
    ui.stages.textContent = ""
    var slider = state.mode === "slider"
    ui.stages.className = slider ? "cmp-slider" : "cmp-side"
    ;["before", "after"].forEach(function (side) {
      boxes[side] = el("div", { class: "stage", "data-side": side })
      ui.stages.appendChild(el("figure", { "data-side": side }, [el("figcaption", { text: t(side) }), boxes[side]]))
    })
    var range = null
    if (slider) {
      var clip = function (v) { boxes.after.style.clipPath = "inset(0 0 0 " + v + "%)" }
      range = el("input", { type: "range", min: "0", max: "100", value: "50", "aria-label": t("position"), oninput: function () { clip(range.value) } })
      clip(50)
      ui.stages.appendChild(range)
    }
    Promise.all(["before", "after"].map(function (side) {
      var view = { source: side === "before" ? "published" : "draft", path: state.path, device: state.device, landscape: false, locale: state.locale, appearance: studio.view.appearance }
      return studio.renderPage(view).then(function (page) {
        if (mine !== serial) return
        return studio.frame(boxes[side], page.html, view).then(function (f) {
          if (mine !== serial) return
          frames[side] = f.doc
          mark(f.doc, side)
          // The frame loads again when the person leaves this tab and comes back.
          f.iframe.addEventListener("load", function () {
            if (mine !== serial) return
            frames[side] = f.iframe.contentDocument
            mark(frames[side], side)
            if (frames.before && frames.after) link(frames.before, frames.after)
          })
        })
      }).catch(function (e) {
        if (mine !== serial) return
        boxes[side].textContent = ""
        boxes[side].appendChild(el("p", { class: "fallback", text: e.message || "" }))
      })
    })).then(function () {
      if (mine !== serial) return
      if (frames.before && frames.after) link(frames.before, frames.after)
      if (then) then()
    })
  }

  function swatch(value) {
    if (typeof value !== "string" || !/^#[0-9a-fA-F]{6}$/.test(value)) return el("span", { text: typeof value === "string" || typeof value === "number" ? String(value) : value == null ? "–" : "…", dir: "auto" })
    var dot = el("span", { class: "cmp-dot" })
    dot.style.background = value
    return el("span", { dir: "ltr" }, [dot, el("span", { text: value })])
  }

  function failed(e) {
    if (e.reason !== "revision_conflict" && e.reason !== "change_not_found") return studio.notify(e.message, "error")
    state.accepted = {}
    return studio.refresh().then(function () { studio.notify(t("stale"), "error") })
  }

  function accept(change) {
    studio.call("website_diff", { if_revision: state.diff.draft_revision }).then(function () {
      state.accepted[change.id] = JSON.stringify(change.after)
      list()
    }).catch(failed)
  }

  function discard(change, button) {
    button.disabled = true
    studio.call("website_discard_draft", { change_id: change.id, if_revision: state.diff.draft_revision }).then(function (d) {
      // Where policy asks a person first, the call only creates an approval request: nothing is discarded yet.
      var waiting = !(d && d.draft_revision)
      return studio.refresh().then(function () { studio.notify(t(waiting ? "waiting" : "discarded")) })
    }).catch(failed)
  }

  function refine(change, row) {
    if (row.querySelector("textarea")) return
    var box = el("textarea", { rows: "2", "aria-label": t("wish"), placeholder: t("wish"), dir: "auto", maxlength: "500" })
    // A button, not a form: the host's sandbox may not allow form submission.
    var send = el("button", { type: "button", "data-action": "send", text: t("send"), onclick: function () {
      var wish = box.value.trim()
      if (!wish) return
      // The assistant edits the draft with website_update_draft; the change id and revision tie it to what was reviewed.
      studio.sendMessage("Refine one website draft change (" + change.id + ", draft_revision " + state.diff.draft_revision + "): " + wish + "\nEdit the draft only, do not publish.")
        .then(function () { wrap.remove(); studio.notify(t("sent")) }).catch(function (x) { studio.notify(x.message, "error") })
    } })
    var wrap = el("div", { class: "cmp-refine" }, [box, send])
    row.appendChild(wrap)
    box.focus()
  }

  function list() {
    ui.list.textContent = ""
    var d = state.diff
    if (!d) return
    if (d.never_published) return ui.list.appendChild(el("p", { class: "muted", text: t("never") }))
    if (!d.changes.length) return ui.list.appendChild(el("p", { class: "muted", text: t("none") }))
    if (state.against) ui.list.appendChild(el("p", { class: "muted", text: t("older") }))
    ui.list.appendChild(el("ul", { class: "cmp-changes" }, d.changes.map(function (c) {
      var done = state.accepted[c.id] === JSON.stringify(c.after)
      var row = el("li", { "data-change": c.id }, [])
      var badge = el("strong", { text: t(c.kind) })
      badge.style.color = COLOURS[c.kind]
      row.appendChild(el("p", { dir: "auto" }, [badge, el("span", { text: " " + studio.t(c.summary) })]))
      if (c.area === "token") row.appendChild(el("p", { class: "cmp-values" }, [swatch(c.before), el("span", { text: studio.lang === "ar" ? " ← " : " → " }), swatch(c.after)]))
      row.appendChild(el("div", { class: "seg" }, [
        el("button", { type: "button", "data-action": "show", text: t("show"), onclick: function () { reveal(c) } }),
        c.can_discard ? el("button", { type: "button", "data-action": "accept", text: t(done ? "accepted" : "accept"), "aria-pressed": String(done), onclick: function () { accept(c) } }) : null,
        c.can_discard ? el("button", { type: "button", "data-action": "discard", text: t("discard"), onclick: function (e) { discard(c, e.target) } }) : null,
        c.can_discard ? el("button", { type: "button", "data-action": "refine", text: t("refine"), onclick: function () { refine(c, row) } }) : null,
      ]))
      return row
    })))
  }

  function render(then) {
    root.textContent = ""
    var against = el("select", { "aria-label": t("against"), onchange: function () { state.against = Number(against.value) || null; load() } },
      [el("option", { value: "", text: t("current") })].concat(state.versions.map(function (v) {
        return el("option", { value: String(v.version), text: t("version") + " " + v.version + (v.published_at ? " (" + String(v.published_at).slice(0, 10) + ")" : "") })
      })))
    against.value = state.against ? String(state.against) : ""
    var paths = ["/"].concat(((state.diff && state.diff.changes) || []).map(function (c) { return c.page && /^[a-z0-9-]{1,60}$/.test(c.page) ? "/pages/" + c.page : "/" }))
    paths = paths.filter(function (p, i) { return paths.indexOf(p) === i })
    if (paths.indexOf(state.path) < 0) state.path = "/"
    var page = el("select", { "aria-label": "URL", dir: "ltr", onchange: function () { state.path = page.value; render() } }, paths.map(function (p) { return el("option", { value: p, text: p }) }))
    page.value = state.path
    ui.stages = el("div", {})
    ui.list = el("div", {})
    root.appendChild(el("div", { class: "bar" }, [
      choice("mode", [["side", t("side")], ["slider", t("slider")]]),
      choice("device", [["mobile", t("mobile")], ["desktop", t("desktop")]]),
      choice("locale", [["en", "English"], ["ar", "العربية"]]),
      paths.length > 1 ? page : null,
      el("label", {}, [el("span", { text: t("against") + " " }), against]),
    ]))
    root.appendChild(el("p", { class: "muted", text: t("note") }))
    // An earlier version cannot be drawn: the renderer shows the published site and the draft only.
    if (!state.against && !(state.diff && state.diff.never_published)) { root.appendChild(ui.stages); drawStages(then) }
    root.appendChild(ui.list)
    list()
  }

  function load() {
    var mine = ++loading
    return studio.call("website_diff", state.against ? { against_version: state.against } : {}).then(function (d) {
      if (mine !== loading) return
      state.diff = d
      render()
    }).catch(function (e) { studio.notify(e.message, "error") })
  }

  window.SedraStudio.register({
    id: "compare",
    title: S.title,
    order: 20,
    mount: function (element, s) {
      root = element
      studio = s
      state.locale = s.view.locale
      load()
      studio.call("website_versions_list", {}).then(function (d) {
        state.versions = (d && d.versions) || []
        if (state.diff) render()
      }).catch(function () {})
    },
    update: function () { load() },
  })
})()
