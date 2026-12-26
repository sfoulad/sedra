/* Design controls: approved tokens only, saved to the DRAFT through website_design_update. Text goes in with textContent. */
;(function () {
  "use strict"
  var S = {
    preset: { en: "Industry preset", ar: "نمط حسب النشاط" }, palette: { en: "Colour palette", ar: "مجموعة الألوان" },
    primary: { en: "Primary colour (buttons)", ar: "اللون الأساسي (الأزرار)" }, secondary: { en: "Secondary colour", ar: "اللون الثانوي" },
    font_latin: { en: "English font", ar: "الخط الإنجليزي" }, font_arabic: { en: "Arabic font", ar: "الخط العربي" }, heading_font: { en: "Heading font", ar: "خط العناوين" },
    type_scale: { en: "Text size", ar: "حجم النص" }, button_style: { en: "Buttons", ar: "الأزرار" }, spacing: { en: "Spacing", ar: "المسافات" },
    radius: { en: "Corner radius", ar: "استدارة الزوايا" }, header_style: { en: "Header", ar: "الترويسة" }, header_sticky: { en: "Header stays on top", ar: "تثبيت الترويسة" },
    footer_show_locations: { en: "Footer shows contact details", ar: "إظهار بيانات التواصل في التذييل" }, motion: { en: "Animations", ar: "الحركة" }, appearance: { en: "Appearance", ar: "المظهر" },
    choose: { en: "Choose", ar: "اختر" }, saved: { en: "Saved to the draft. Nothing is published.", ar: "حُفظ في المسودة. لم يُنشر شيء." },
    conflict: { en: "The draft was changed elsewhere. It was read again; please make your change again.", ar: "تغيّرت المسودة من مكان آخر. أُعيدت قراءتها؛ أعد إجراء التغيير." },
    refused: { en: "Not saved", ar: "لم يُحفظ" }, checks: { en: "Readability", ar: "وضوح القراءة" }, ok: { en: "No contrast problems found.", ar: "لا توجد مشكلات تباين." },
    missing: { en: "Not available yet", ar: "غير متاح بعد" },
    compact: { en: "Compact", ar: "مضغوط" }, comfortable: { en: "Comfortable", ar: "مريح" }, large: { en: "Large", ar: "كبير" }, spacious: { en: "Spacious", ar: "واسع" },
    rounded: { en: "Rounded", ar: "مستديرة" }, pill: { en: "Pill", ar: "بيضاوية" }, square: { en: "Square", ar: "مربعة" },
    solid: { en: "Solid", ar: "ملونة" }, light: { en: "Light", ar: "فاتح" }, transparent: { en: "Transparent", ar: "شفافة" }, dark: { en: "Dark", ar: "داكن" }, system: { en: "Follow device", ar: "حسب الجهاز" },
    none: { en: "None", ar: "بدون" }, subtle: { en: "Subtle", ar: "هادئة" }, expressive: { en: "Expressive", ar: "معبّرة" },
  }
  var box, studio, serial = 0, busy = false

  function t(k) { return S[k] ? studio.t(S[k]) : String(k) }
  function el(tag, attrs, kids) {
    var n = document.createElement(tag)
    for (var k in attrs || {}) {
      if (k === "text") n.textContent = attrs[k]
      else if (k.slice(0, 2) === "on") n.addEventListener(k.slice(2), attrs[k])
      else n.setAttribute(k, attrs[k])
    }
    ;(kids || []).forEach(function (c) { if (c) n.appendChild(c) })
    return n
  }

  function save(data, change) {
    if (busy) return
    busy = true
    var args = Object.assign({ if_revision: data.draft_revision }, change)
    studio.call("website_design_update", args).then(function () {
      return studio.refresh().then(function () { studio.notify(t("saved")) })
    }, function (e) {
      var issues = (e.data && e.data.issues) || []
      var why = e.reason === "revision_conflict" ? t("conflict") : t("refused") + ": " + (issues.length ? issues.map(function (i) { return i.message }).join(" · ") : e.message)
      // Read the draft again either way, so the controls show what is really saved.
      return studio.refresh().then(function () { studio.notify(why, "error") })
    }).then(function () { busy = false })
  }

  function field(label, control) { return el("label", {}, [el("span", { text: label + " " }), control]) }

  function select(data, key, options, value) {
    var s = el("select", { "data-design": key, onchange: function () { var c = {}; c[key] = s.value; if (s.value) save(data, c) } })
    var all = value && !options.some(function (o) { return o[0] === value }) ? [[value, value]].concat(options) : options
    ;[["", t("choose")]].concat(all).forEach(function (o) {
      var opt = el("option", { value: o[0], text: o[1] })
      if (o[0] === (value || "")) opt.selected = true
      s.appendChild(opt)
    })
    return field(t(key === "industry_preset" ? "preset" : key), s)
  }

  function colour(data, key, value) {
    var i = el("input", { type: "color", "data-design": key, value: String(value || "#000000").toLowerCase(), onchange: function () { var c = {}; c[key] = i.value; save(data, c) } })
    return field(t(key), i)
  }

  function toggle(data, key, value) {
    var i = el("input", { type: "checkbox", "data-design": key, onchange: function () { var c = {}; c[key] = i.checked; save(data, c) } })
    i.checked = !!value
    return field(t(key), i)
  }

  function draw(data) {
    var c = data.current, v = data.values
    var named = function (list) { return list.map(function (p) { return [p.id, studio.t(p.name)] }) }
    var plain = function (list) { return list.map(function (x) { return [x, t(x)] }) }
    box.textContent = ""
    box.appendChild(el("div", { class: "bar" }, [
      select(data, "industry_preset", named(data.industry_presets)),
      select(data, "palette", named(data.palettes)),
      colour(data, "primary", c.colors && c.colors.primary),
      colour(data, "secondary", c.colors && c.colors.accent),
      select(data, "font_latin", plain(data.fonts.latin), c.font_latin),
      select(data, "font_arabic", plain(data.fonts.arabic), c.font_arabic),
      select(data, "heading_font", plain(data.fonts.latin), c.heading_font),
      select(data, "type_scale", plain(v.type_scale), c.type_scale),
      select(data, "button_style", plain(v.button_style), c.button_style),
      select(data, "spacing", plain(v.spacing), c.spacing),
      select(data, "radius", plain(v.radius), c.radius),
      select(data, "header_style", plain(v.header_style), c.header && c.header.style),
      toggle(data, "header_sticky", !c.header || c.header.sticky !== false),
      toggle(data, "footer_show_locations", c.footer_show_locations),
      select(data, "motion", plain(v.motion), c.motion),
      select(data, "appearance", plain(v.appearance), c.appearance || "light"),
    ]))
    box.appendChild(el("h2", { text: t("checks") }))
    box.appendChild(data.contrast_findings.length
      ? el("ul", {}, data.contrast_findings.map(function (i) { return el("li", { text: i.message }) }))
      : el("p", { class: "muted", text: t("ok") }))
    box.appendChild(el("h2", { text: t("missing") }))
    box.appendChild(el("ul", { class: "muted" }, data.unsupported_controls.map(function (x) { return el("li", { text: x }) })))
    var stage = el("div", { class: "stage" })
    box.appendChild(stage)
    // The effect of a change, drawn by the storefront itself from the draft.
    var mine = serial
    var view = Object.assign({}, studio.view, { source: "draft", device: "mobile", landscape: false })
    studio.renderPage(view).then(function (page) { if (mine === serial) return studio.frame(stage, page.html, view) })
      .catch(function (e) { if (mine === serial) stage.textContent = e.message })
  }

  function load() {
    var mine = ++serial
    studio.call("website_design_get", {}).then(function (data) { if (mine === serial) draw(data) })
      .catch(function (e) { if (mine === serial) box.textContent = e.message })
  }

  window.SedraStudio.register({
    id: "design",
    title: { en: "Design", ar: "التصميم" },
    order: 20,
    mount: function (el_, s) { box = el_; studio = s; load() },
    update: load,
  })
})()
