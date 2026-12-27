/*
 * Sections panel: the visual section editor. Every change is one website_editor_apply call with the revision that was
 * read (Core applies and checks it, and refuses removing legal notices); nothing here saves a whole draft or publishes.
 * Contract: the header of ../core.js.
 */
;(function () {
  "use strict"
  var S = {
    tab: { en: "Sections", ar: "الأقسام" }, home: { en: "Home page", ar: "الصفحة الرئيسية" }, page: { en: "Page", ar: "الصفحة" },
    up: { en: "Move up", ar: "نقل لأعلى" }, down: { en: "Move down", ar: "نقل لأسفل" }, copy: { en: "Duplicate", ar: "تكرار" },
    hide: { en: "Hide", ar: "إخفاء" }, show: { en: "Show", ar: "إظهار" }, remove: { en: "Remove", ar: "حذف" }, edit: { en: "Edit", ar: "تعديل" },
    confirm: { en: "Press Remove again to delete this section.", ar: "اضغط «حذف» مرة أخرى لحذف هذا القسم." },
    add: { en: "Add section", ar: "إضافة قسم" }, save: { en: "Save to draft", ar: "حفظ في المسودة" }, cancel: { en: "Cancel", ar: "إلغاء" },
    undo: { en: "Undo", ar: "تراجع" }, redo: { en: "Redo", ar: "إعادة" }, hidden: { en: "Hidden", ar: "مخفي" },
    drag: { en: "Drag to reorder, or use Move up and Move down.", ar: "اسحب لإعادة الترتيب، أو استخدم «نقل لأعلى» و«نقل لأسفل»." },
    saved: { en: "Saved to the draft. Nothing is published.", ar: "حُفظ في المسودة. لم يُنشر شيء." },
    conflict: { en: "Someone else changed the draft. It was read again; make your change again.", ar: "غيّر شخص آخر المسودة. أُعيدت قراءتها؛ نفّذ تعديلك مرة أخرى." },
    load: { en: "Choose from the catalogue", ar: "اختر من القائمة" }, images: { en: "Choose from media", ar: "اختر من الوسائط" },
    category: { en: "Category", ar: "الفئة" }, products: { en: "Products", ar: "المنتجات" }, search: { en: "Search", ar: "بحث" }, any: { en: "Any", ar: "الكل" },
    menus: { en: "Menus and footer", ar: "القوائم والتذييل" }, header: { en: "Header menu", ar: "قائمة الرأس" }, footerMenu: { en: "Footer menu", ar: "قائمة التذييل" },
    label_en: { en: "Label (English)", ar: "العنوان (بالإنجليزية)" }, label_ar: { en: "Label (Arabic)", ar: "العنوان (بالعربية)" }, href: { en: "Link", ar: "الرابط" },
    addLink: { en: "Add link", ar: "إضافة رابط" }, footerText: { en: "Footer text", ar: "نص التذييل" }, contacts: { en: "Show contact details", ar: "إظهار بيانات التواصل" },
    fixed: { en: "Sign in, cart and checkout are always on your store and cannot be removed.", ar: "تسجيل الدخول والسلة والدفع متوفرة دائمًا في متجرك ولا يمكن حذفها." },
  }
  var TYPES = {
    hero: ["Hero banner", "واجهة رئيسية"], announcement: ["Announcement", "إعلان"], product_collection: ["Products", "منتجات"], service_list: ["Services", "خدمات"],
    booking_cta: ["Booking", "حجز"], text: ["Text", "نص"], image_banner: ["Image banner", "لافتة مصورة"], locations: ["Locations", "المواقع"], contact: ["Contact", "تواصل"],
    faq: ["Questions", "الأسئلة"], gallery: ["Gallery", "معرض الصور"], features: ["Features", "المزايا"], split: ["Image and text", "صورة ونص"],
    category_grid: ["Categories", "الفئات"], testimonials: ["Testimonials", "آراء العملاء"], cta_band: ["Call to action", "دعوة للإجراء"],
  }
  // What each section type lets the merchant edit here. Kinds: l = text in both languages, i = image, e = choice.
  var FIELDS = {
    hero: { title: "l", subtitle: "l", eyebrow: "l", image_url: "i", image_mobile_url: "i", layout: ["center", "split", "overlay"] },
    announcement: { text: "l" }, text: { title: "l", body: "l" },
    product_collection: { title: "l", subtitle: "l", category_id: "c", product_ids: "p", layout: ["grid", "carousel"] },
    service_list: { title: "l" }, booking_cta: { title: "l", text: "l" }, image_banner: { title: "l", subtitle: "l", image_url: "i", image_mobile_url: "i", alt: "l" },
    locations: { title: "l" }, contact: { title: "l" }, faq: { title: "l" }, gallery: { title: "l", layout: ["grid", "masonry", "carousel"] }, features: { title: "l" },
    split: { title: "l", text: "l", image_url: "i", image_side: ["start", "end"] }, category_grid: { title: "l" }, testimonials: { title: "l" }, cta_band: { title: "l", text: "l" },
  }
  var NAMES = {
    title: { en: "Heading", ar: "العنوان" }, subtitle: { en: "Description", ar: "الوصف" }, eyebrow: { en: "Small heading", ar: "عنوان صغير" }, body: { en: "Description", ar: "الوصف" }, text: { en: "Description", ar: "الوصف" },
    alt: { en: "Image description", ar: "وصف الصورة" }, image_url: { en: "Banner image", ar: "صورة اللافتة" }, image_mobile_url: { en: "Phone image", ar: "صورة الهاتف" }, layout: { en: "Layout", ar: "التخطيط" }, image_side: { en: "Image side", ar: "جهة الصورة" },
  }
  // Types that are complete without any content of the merchant's. Others open a form first: nothing is invented.
  var BARE = ["product_collection", "service_list", "locations", "contact", "category_grid"]
  var NEEDS = { hero: ["title"], announcement: ["text"], text: ["body"], booking_cta: ["title"], image_banner: ["image_url"], split: ["title", "image_url"] }

  var el = function (tag, props, children) {
    var n = document.createElement(tag)
    Object.keys(props || {}).forEach(function (k) { if (k === "text") n.textContent = props[k]; else if (k.slice(0, 2) === "on") n.addEventListener(k.slice(2), props[k]); else if (props[k] !== null && props[k] !== false) n.setAttribute(k, props[k] === true ? "" : props[k]) })
    ;(children || []).forEach(function (c) { if (c) n.appendChild(c) })
    return n
  }

  var studio, root
  var page = null // null: home, else a page slug
  var open = null // section key, "add:<type>" or "menus"
  var removing = null
  var busy = false
  var dragged = null
  var focusKey = null
  // Undo and redo: what each of this person's edits replaced, and the revision it produced. An entry is only used while
  // the draft is still at that revision, so undo can never wipe someone else's edit.
  var undo = [], redo = []

  var t = function (k) { return studio.t(S[k]) }
  var draft = function () { return (studio.site && studio.site.draft) || { home: { sections: [] } } }
  var sections = function () {
    if (!page) return draft().home.sections || []
    var p = (draft().pages || []).filter(function (x) { return x.slug === page })[0]
    return p ? p.sections : []
  }
  var keyOf = function (s, i) { return s.id || (page || "home") + "-" + i }
  var typeName = function (type) { var n = TYPES[type]; return n ? studio.t({ en: n[0], ar: n[1] }) : type }
  var revision = function () { return studio.site && studio.site.draft_revision }

  /** One write. Resolves true when saved. */
  function send(operations, rev, then) {
    if (busy) return Promise.resolve(false)
    busy = true
    render()
    return studio.call("website_editor_apply", { if_revision: rev, operations: operations }).then(function (d) {
      then(d)
      return studio.refresh().then(function () { studio.notify(t("saved")); return true })
    }).catch(function (e) {
      if (e.reason !== "revision_conflict") { studio.notify(e.message, "error"); return false }
      undo = []; redo = []
      return studio.refresh().then(function () { studio.notify(t("conflict"), "error"); return false })
    }).then(function (ok) { busy = false; if (ok) open = null; render(); return ok })
  }
  function apply(operations) {
    return send(operations, revision(), function (d) {
      if (d.changed_keys.length) { undo.push({ content: d.previous, at: d.draft_revision }); undo = undo.slice(-30); redo = [] }
    })
  }
  function step(from, to) {
    var entry = from[from.length - 1]
    if (!entry || entry.at !== revision()) return
    send([{ op: "restore", content: entry.content }], entry.at, function (d) {
      from.pop()
      to.push({ content: d.previous, at: d.draft_revision })
      if (from.length) from[from.length - 1].at = d.draft_revision
    })
  }
  var canStep = function (list) { return !busy && list.length > 0 && list[list.length - 1].at === revision() }

  function move(key, index) { focusKey = key; return apply([{ op: "move", id: key, index: index }]) }

  function button(text, attrs, onclick) { return el("button", Object.assign({ type: "button", text: text, onclick: onclick, disabled: busy }, attrs || {})) }

  function row(s, i, total) {
    var key = keyOf(s, i)
    var title = s.title || s.text
    var name = typeName(s.type) + (title ? " · " + studio.t(title).slice(0, 40) : "")
    var li = el("li", { class: "sec" + (s.hidden ? " off" : ""), draggable: "true", "data-id": key }, [
      el("div", { class: "sec-head" }, [
        el("span", { class: "grip", "aria-hidden": "true", text: "⠿" }),
        el("strong", { dir: "auto", text: name + (s.hidden ? " (" + t("hidden") + ")" : "") }),
      ]),
      el("div", { class: "bar", role: "group", "aria-label": name }, [
        button("↑", { "data-do": "up", "aria-label": t("up") + ": " + name, disabled: busy || i === 0 }, function () { move(key, i - 1) }),
        button("↓", { "data-do": "down", "aria-label": t("down") + ": " + name, disabled: busy || i === total - 1 }, function () { move(key, i + 1) }),
        button(t("edit"), { "data-do": "edit", "aria-expanded": String(open === key) }, function () { open = open === key ? null : key; render() }),
        button(t("copy"), { "data-do": "duplicate" }, function () { apply([{ op: "duplicate", id: key }]) }),
        button(t(s.hidden ? "show" : "hide"), { "data-do": "hide" }, function () { apply([{ op: "set_hidden", id: key, hidden: !s.hidden }]) }),
        button(t("remove"), { "data-do": "remove" }, function () {
          if (removing !== key) { removing = key; studio.notify(t("confirm")); return }
          removing = null
          apply([{ op: "remove", id: key }])
        }),
      ]),
      open === key ? form(s, function (set) { apply([{ op: "update", id: key, set: set }]) }) : null,
    ])
    li.addEventListener("dragstart", function (e) { dragged = key; if (e.dataTransfer) e.dataTransfer.setData("text/plain", key) })
    li.addEventListener("dragover", function (e) { if (dragged) e.preventDefault() })
    li.addEventListener("drop", function (e) { e.preventDefault(); if (dragged && dragged !== key) move(dragged, i); dragged = null })
    li.addEventListener("dragend", function () { dragged = null })
    return li
  }

  function labelled(text, control) { return el("label", { class: "field" }, [el("span", { text: text }), control]) }

  /** A picker fills `select` from one read tool; the merchant's current value stays selectable. */
  function picker(select, tool, args, listKey, toOption) {
    return button(t(tool === "media_search" ? "images" : "load"), { "data-do": "load" }, function () {
      studio.call(tool, args()).then(function (d) {
        var have = Array.prototype.map.call(select.options, function (o) { return o.value })
        ;((Array.isArray(d) ? d : d[listKey]) || []).forEach(function (x) {
          var o = toOption(x)
          if (o[0] && have.indexOf(o[0]) < 0) select.appendChild(el("option", { value: o[0], text: o[1] }))
        })
        select.focus()
      }).catch(function (e) { studio.notify(e.message, "error") })
    })
  }

  /** The fields of one section. `done` receives only what changed (null removes a value). */
  function form(s, done) {
    var fields = FIELDS[s.type] || {}
    var readers = []
    var box = el("form", { class: "sec-form" })
    Object.keys(fields).forEach(function (name) {
      var kind = fields[name]
      var label = studio.t(NAMES[name] || { en: name, ar: name })
      if (kind === "l") {
        var v = s[name] || {}
        var long = name === "body" || name === "text"
        var inputs = ["en", "ar"].map(function (l) {
          var input = el(long ? "textarea" : "input", { name: name + "." + l, dir: l === "ar" ? "rtl" : "ltr", lang: l, rows: long ? "3" : null })
          input.value = v[l] || ""
          box.appendChild(labelled(label + (l === "en" ? " (English)" : " (العربية)"), input))
          return input
        })
        readers.push(function (set) {
          var next = {}
          if (inputs[0].value.trim()) next.en = inputs[0].value.trim()
          if (inputs[1].value.trim()) next.ar = inputs[1].value.trim()
          if (JSON.stringify(next) !== JSON.stringify({ en: v.en, ar: v.ar })) set[name] = Object.keys(next).length ? next : null
        })
        return
      }
      var many = kind === "p"
      var select = el("select", { name: name, multiple: many, size: many ? "6" : null })
      var current = many ? s[name] || [] : s[name] ? [s[name]] : []
      if (!many) select.appendChild(el("option", { value: "", text: t("any") }))
      var options = Array.isArray(kind) ? kind : current
      options.forEach(function (o) { select.appendChild(el("option", { value: o, text: o })) })
      Array.prototype.forEach.call(select.options, function (o) { o.selected = current.indexOf(o.value) >= 0 })
      var title = kind === "c" ? t("category") : kind === "p" ? t("products") : label
      box.appendChild(labelled(title, select))
      if (kind === "c") box.appendChild(picker(select, "catalog_categories_list", function () { return {} }, "categories", function (c) { return [c.id, c.name] }))
      if (kind === "p") {
        var q = el("input", { type: "search", "aria-label": t("search") + " " + t("products"), placeholder: t("search") })
        box.appendChild(q)
        box.appendChild(picker(select, "catalog_products_search", function () { return q.value ? { q: q.value, limit: 48 } : { limit: 48 } }, "products", function (p) { return [p.id, p.title] }))
      }
      if (kind === "i") box.appendChild(picker(select, "media_search", function () { return { limit: 48 } }, "assets", function (a) { return [a.url, a.title || a.filename || a.url] }))
      readers.push(function (set) {
        var chosen = Array.prototype.filter.call(select.options, function (o) { return o.selected && o.value }).map(function (o) { return o.value })
        var next = many ? (chosen.length ? chosen : null) : chosen[0] || null
        if (JSON.stringify(next) !== JSON.stringify(many ? (current.length ? current : null) : current[0] || null)) set[name] = next
      })
    })
    box.appendChild(el("div", { class: "bar" }, [
      el("button", { type: "submit", text: t("save"), disabled: busy }),
      button(t("cancel"), { "data-do": "cancel" }, function () { open = null; render() }),
    ]))
    box.addEventListener("submit", function (e) {
      e.preventDefault()
      var set = {}
      readers.forEach(function (r) { r(set) })
      done(set)
    })
    return box
  }

  function adder() {
    var allowed = (studio.site && studio.site.theme && studio.site.theme.sections) || []
    var select = el("select", { "aria-label": t("add"), name: "add-type" }, allowed.filter(function (x) { return BARE.indexOf(x) >= 0 || NEEDS[x] }).map(function (x) { return el("option", { value: x, text: typeName(x) }) }))
    var add = function (section) { apply([Object.assign({ op: "add", section: section }, page ? { page: page } : {})]) }
    var box = el("div", { class: "adder" }, [el("div", { class: "bar" }, [select, button(t("add"), { "data-do": "add" }, function () {
      if (BARE.indexOf(select.value) >= 0) return add({ type: select.value })
      open = "add:" + select.value
      render()
    })])])
    if (open && open.indexOf("add:") === 0) {
      var type = open.slice(4)
      box.appendChild(el("h3", { text: typeName(type) }))
      box.appendChild(form({ type: type }, function (set) {
        var missing = (NEEDS[type] || []).filter(function (k) { return !set[k] })
        if (missing.length) return studio.notify(missing.map(function (k) { return studio.t(NAMES[k]) }).join(", "), "error")
        add(Object.assign({ type: type }, set))
      }))
    }
    return box
  }

  function menus() {
    var cfg = draft()
    var lists = {}
    var box = el("form", { class: "sec-form" })
    ;[["header", "header"], ["footer", "footerMenu"]].forEach(function (pair) {
      var rows = []
      var list = el("div", { "data-menu": pair[0] })
      var add = function (item) {
        var r = { item: item }
        r.en = el("input", { "aria-label": t("label_en"), placeholder: t("label_en"), dir: "ltr" })
        r.ar = el("input", { "aria-label": t("label_ar"), placeholder: t("label_ar"), dir: "rtl" })
        r.href = el("input", { "aria-label": t("href"), placeholder: t("href"), dir: "ltr" })
        r.en.value = (item.label && item.label.en) || ""
        r.ar.value = (item.label && item.label.ar) || ""
        r.href.value = item.href || ""
        r.node = el("div", { class: "bar" }, [r.en, r.ar, r.href, button(t("remove"), { "data-do": "remove-link" }, function () { rows.splice(rows.indexOf(r), 1); r.node.remove() })])
        rows.push(r)
        list.appendChild(r.node)
      }
      ;(((cfg.navigation || {})[pair[0]]) || []).forEach(add)
      lists[pair[0]] = function () {
        return rows.filter(function (r) { return r.href.value.trim() }).map(function (r) {
          var label = {}
          if (r.en.value.trim()) label.en = r.en.value.trim()
          if (r.ar.value.trim()) label.ar = r.ar.value.trim()
          return Object.assign(r.item.id ? { id: r.item.id } : {}, { label: label, href: r.href.value.trim() })
        })
      }
      box.appendChild(el("h3", { text: t(pair[1]) }))
      box.appendChild(list)
      box.appendChild(button(t("addLink"), { "data-do": "add-link-" + pair[0] }, function () { add({}) }))
    })
    var footer = cfg.footer || {}
    var text = ["en", "ar"].map(function (l) {
      var input = el("input", { name: "footer." + l, dir: l === "ar" ? "rtl" : "ltr" })
      input.value = (footer.text && footer.text[l]) || ""
      box.appendChild(labelled(t("footerText") + (l === "en" ? " (English)" : " (العربية)"), input))
      return input
    })
    var contacts = el("input", { type: "checkbox", name: "show_locations" })
    contacts.checked = footer.show_locations !== false
    box.appendChild(labelled(t("contacts"), contacts))
    box.appendChild(el("div", { class: "bar" }, [el("button", { type: "submit", text: t("save"), disabled: busy })]))
    box.addEventListener("submit", function (e) {
      e.preventDefault()
      var next = { show_locations: contacts.checked }
      var words = {}
      if (text[0].value.trim()) words.en = text[0].value.trim()
      if (text[1].value.trim()) words.ar = text[1].value.trim()
      if (Object.keys(words).length) next.text = words
      apply([{ op: "set_navigation", header: lists.header(), footer: lists.footer() }, { op: "set_footer", footer: next }])
    })
    return box
  }

  function render() {
    if (!root) return
    root.textContent = ""
    root.dir = studio.lang === "ar" ? "rtl" : "ltr"
    var pages = draft().pages || []
    if (page && !pages.some(function (p) { return p.slug === page })) page = null
    var where = el("select", { "aria-label": t("page"), name: "where", onchange: function () { page = where.value || null; open = null; render() } },
      [el("option", { value: "", text: t("home") })].concat(pages.map(function (p) { return el("option", { value: p.slug, text: studio.t(p.title) || p.slug }) })))
    where.value = page || ""
    root.appendChild(el("div", { class: "bar" }, [
      where,
      button(t("undo"), { "data-do": "undo", disabled: !canStep(undo) }, function () { step(undo, redo) }),
      button(t("redo"), { "data-do": "redo", disabled: !canStep(redo) }, function () { step(redo, undo) }),
    ]))
    root.appendChild(el("p", { class: "muted", text: t("drag") }))
    var list = sections()
    root.appendChild(el("ol", { class: "secs" }, list.map(function (s, i) { return row(s, i, list.length) })))
    root.appendChild(adder())
    var details = el("details", { class: "menus" }, [el("summary", { text: t("menus") }), menus()])
    if (open === "menus") details.setAttribute("open", "")
    details.addEventListener("toggle", function () { if (details.open) open = "menus"; else if (open === "menus") open = null })
    root.appendChild(details)
    root.appendChild(el("p", { class: "muted", text: t("fixed") }))
    // Keyboard users keep their place after a move.
    if (focusKey && !busy) {
      var item = Array.prototype.filter.call(root.querySelectorAll("li.sec"), function (n) { return n.getAttribute("data-id") === focusKey })[0]
      var target = item && item.querySelector("button[data-do=up]:not([disabled]), button[data-do=down]:not([disabled])")
      if (target) target.focus()
      focusKey = null
    }
  }

  window.SedraStudio.register({
    id: "sections", title: S.tab, order: 10,
    mount: function (node, s) { studio = s; root = node; render() },
    update: function () { render() },
  })
})()
