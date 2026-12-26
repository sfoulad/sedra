/*
 * Artwork and media: choose a slot of the draft, choose or bring an image, compare, then use it. The image is placed only
 * by the person's own click on "Use this image"; nothing here publishes.
 */
;(function () {
  "use strict"
  var S = {
    slot: { en: "Where on the website", ar: "المكان في الموقع" }, image: { en: "Images in your library", ar: "الصور في مكتبتك" },
    draft: { en: "Now in the draft", ar: "الآن في المسودة" }, chosen: { en: "Your choice", ar: "اختيارك" }, published: { en: "Published", ar: "المنشور" },
    none: { en: "No image", ar: "لا توجد صورة" }, empty: { en: "No images yet.", ar: "لا توجد صور بعد." },
    altEn: { en: "Description in English", ar: "الوصف بالإنجليزية" }, altAr: { en: "Description in Arabic", ar: "الوصف بالعربية" },
    use: { en: "Use this image", ar: "استخدم هذه الصورة" }, done: { en: "Saved to the draft. Not published.", ar: "حُفظت في المسودة. لم تُنشر." },
    crop: { en: "Make a cropped copy", ar: "إنشاء نسخة مقصوصة" }, across: { en: "Crop position, across", ar: "موضع القص أفقياً" }, down: { en: "Crop position, down", ar: "موضع القص رأسياً" },
    upload: { en: "Add an image", ar: "إضافة صورة" }, saved: { en: "Added to your library.", ar: "أُضيفت إلى مكتبتك." },
    elsewhere: { en: "This app cannot hand files to Sedra. Upload the image in the Sedra app, then refresh.", ar: "لا يستطيع هذا التطبيق تسليم الملفات إلى سيدرا. ارفع الصورة في تطبيق سيدرا ثم حدّث." },
    changed: { en: "Someone else changed the draft. Check the images and choose again.", ar: "غيّر شخص آخر المسودة. راجع الصور واختر من جديد." },
    reload: { en: "Refresh images", ar: "تحديث الصور" },
    hero: { en: "Main banner", ar: "الواجهة الرئيسية" }, image_banner: { en: "Image banner", ar: "لافتة صورة" }, split: { en: "Image beside text", ar: "صورة بجانب النص" }, gallery: { en: "Gallery", ar: "المعرض" }, sharing: { en: "Social sharing image", ar: "صورة المشاركة" }, phone: { en: "phone", ar: "هاتف" },
  }

  /** The largest rectangle of the wanted shape, as fractions of the image; x and y place it (0 to 1). */
  function cropRect(width, height, ratio, x, y) {
    var parts = String(ratio).split(":")
    var want = Number(parts[0]) / Number(parts[1])
    if (!width || !height || !(want > 0)) return null
    var w = Math.min(1, (want * height) / width)
    var h = Math.min(1, width / (want * height))
    return { x: (1 - w) * x, y: (1 - h) * y, width: w, height: h }
  }

  function mount(root, studio) {
    var t = function (k) { return studio.t(S[k]) }
    var state = { slots: [], revision: null, slot: null, assets: [], asset: null, x: 0.5, y: 0.5 }

    function el(tag, props, children) {
      var n = document.createElement(tag)
      Object.keys(props || {}).forEach(function (k) { if (k === "text") n.textContent = props[k]; else if (k.slice(0, 2) === "on") n.addEventListener(k.slice(2), props[k]); else n.setAttribute(k, props[k]) })
      ;(children || []).forEach(function (c) { if (c) n.appendChild(c) })
      return n
    }
    var fail = function (e) { studio.notify(e.message, "error") }
    var current = function () { return state.slots.filter(function (s) { return s.slot === state.slot })[0] }
    var name = function (s) {
      var n = t(s.section_type || "sharing") || s.section_type
      var image = /images\/(\d+)\/url$/.exec(s.slot)
      return n + (image ? " " + (Number(image[1]) + 1) : "") + (/image_mobile_url$/.test(s.slot) ? " (" + t("phone") + ")" : "")
    }
    var picture = function (label, url) {
      return el("figure", {}, [url ? el("img", { src: url, alt: "" }) : el("p", { class: "muted", text: t("none") }), el("figcaption", { text: label })])
    }

    var altEn = el("input", { type: "text", maxlength: "200", dir: "ltr", "data-alt": "en" })
    var altAr = el("input", { type: "text", maxlength: "200", dir: "rtl", "data-alt": "ar" })
    function fillAlt() {
      var slot = current()
      var alt = (state.asset && state.asset.alt) || (slot && slot.alt) || {}
      altEn.value = alt.en || ""
      altAr.value = alt.ar || ""
    }

    function use() {
      var slot = current()
      if (!slot || !state.asset) return
      var args = { slot: slot.slot, asset_id: state.asset.id, if_revision: state.revision, merchant_selected: true }
      if (slot.takes_alt) args.alt = { en: altEn.value.trim(), ar: altAr.value.trim() }
      studio.call("website_media_assign", args).then(function () {
        return studio.refresh().then(load).then(function () { studio.notify(t("done")) })
      }).catch(function (e) {
        if (e.reason !== "revision_conflict") return fail(e)
        return studio.refresh().then(load).then(function () { studio.notify(t("changed"), "error") })
      })
    }

    function crop() {
      var a = state.asset, slot = current()
      var r = a && slot && cropRect(a.width, a.height, slot.recommended_ratio, state.x, state.y)
      if (!r) return
      studio.call("media_crop", Object.assign({ id: a.id }, r)).then(function (d) { state.asset = d.asset; return load() }).catch(fail)
    }

    /** ChatGPT only: the host takes the file, Sedra receives a temporary download link for it. */
    function upload(file) {
      var host = window.openai
      host.uploadFile(file).then(function (u) {
        return host.getFileDownloadUrl({ fileId: u.fileId }).then(function (d) {
          return studio.call("media_import_attachment", { file: { download_url: d.downloadUrl, file_id: u.fileId, mime_type: file.type, file_name: file.name } })
        })
      }).then(function (d) { state.asset = d.asset; return load() }).then(function () { studio.notify(t("saved")) }).catch(fail)
    }

    function draw() {
      root.textContent = ""
      var slot = current()
      var select = el("select", { "data-slot-select": "", "aria-label": t("slot"), onchange: function () { state.slot = select.value; fillAlt(); draw() } }, state.slots.map(function (s) { return el("option", { value: s.slot, text: name(s) }) }))
      if (slot) select.value = slot.slot
      var add = window.openai && window.openai.uploadFile && window.openai.getFileDownloadUrl
        ? el("label", { text: t("upload") + " " }, [el("input", { type: "file", accept: "image/png,image/jpeg,image/webp,image/avif", onchange: function (e) { if (e.target.files[0]) upload(e.target.files[0]) } })])
        : el("p", { class: "muted", text: t("elsewhere") })
      var grid = el("div", { class: "bar", role: "group", "aria-label": t("image") }, state.assets.map(function (a) {
        return el("button", { type: "button", "data-asset": a.id, "aria-pressed": String(!!state.asset && state.asset.id === a.id), onclick: function () { state.asset = a; fillAlt(); draw() } },
          [el("img", { src: (a.variants && a.variants[0] && a.variants[0].url) || a.url, alt: studio.t(a.alt) || a.title || "", width: "96" })])
      }))
      var parts = [
        el("label", { text: t("slot") + " " }, [select]),
        el("div", { class: "bar compare" }, slot ? [picture(t("published"), slot.published_url), picture(t("draft"), slot.url), picture(t("chosen"), state.asset && state.asset.url)] : []),
        el("h2", { text: t("image") }), add,
        el("button", { type: "button", text: t("reload"), onclick: function () { load() } }),
        state.assets.length ? grid : el("p", { class: "muted", text: t("empty") }),
      ]
      if (state.asset && slot) {
        if (slot.recommended_ratio) {
          var slider = function (axis, key) { return el("label", { text: t(key) + " " }, [el("input", { type: "range", min: "0", max: "100", value: String(state[axis] * 100), oninput: function (e) { state[axis] = e.target.value / 100 } })]) }
          parts.push(el("div", { class: "bar" }, [slider("x", "across"), slider("y", "down"), el("button", { type: "button", "data-set": "crop", text: t("crop") + " (" + slot.recommended_ratio + ")", onclick: crop })]))
        }
        if (slot.takes_alt) parts.push(el("div", { class: "bar" }, [el("label", { text: t("altEn") + " " }, [altEn]), el("label", { text: t("altAr") + " " }, [altAr])]))
        parts.push(el("button", { type: "button", "data-set": "use", text: t("use"), onclick: use }))
      }
      parts.forEach(function (p) { root.appendChild(p) })
    }

    function load() {
      return Promise.all([studio.call("website_media_slots", {}), studio.call("media_search", { limit: 60 })]).then(function (r) {
        state.slots = r[0].slots
        state.revision = r[0].draft_revision
        state.assets = r[1].assets
        if (!current()) state.slot = state.slots[0] && state.slots[0].slot
        // What the person typed survives a re-read of the draft (also after a concurrent edit).
        if (!altEn.value && !altAr.value) fillAlt()
        draw()
      }).catch(fail)
    }

    mount.reload = load
    load()
  }

  var panel = { id: "media", title: { en: "Images", ar: "الصور" }, order: 30, mount: mount, update: function () { if (mount.reload) mount.reload() } }
  window.SedraStudio.register(panel)
})()
