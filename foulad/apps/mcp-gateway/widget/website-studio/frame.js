/*
 * The device frame: the canonical storefront's own HTML (the renderer that serves the published site), drawn inert at a
 * real device width, and the automatic checks. Nothing here restyles the page.
 */
;(function () {
  "use strict"
  var SITE_ORIGIN = "https://sedra.one"
  var DEVICES = { mobile: { width: 390, height: 844 }, tablet: { width: 768, height: 1024 }, desktop: { width: 1280, height: 800 } }
  function size(view) {
    var d = DEVICES[view.device] || DEVICES.mobile
    return view.landscape && view.device !== "desktop" ? { width: d.height, height: d.width } : { width: d.width, height: d.height }
  }

  /**
   * Makes a storefront page harmless to show: no script, no navigation, no form (so no cart, sign-in, checkout or payment
   * can happen from a preview). The "preview" banner and robots tag are removed so the page is what publishing produces.
   * The frame is also sandboxed without scripts or forms.
   */
  function inert(html, view) {
    var doc = new DOMParser().parseFromString(String(html), "text/html")
    var all = function (sel, f) { Array.prototype.forEach.call(doc.querySelectorAll(sel), f) }
    all("script,iframe,frame,object,embed,base,meta[http-equiv],meta[name=robots],link[rel=preload],link[rel=preconnect],link[rel=dns-prefetch],body > .bar.preview", function (n) { n.remove() })
    all("*", function (n) {
      Array.prototype.slice.call(n.attributes).forEach(function (a) { if (/^on/i.test(a.name)) n.removeAttribute(a.name) })
    })
    all("a[href],area[href]", function (n) { if (n.getAttribute("href").charAt(0) !== "#") { n.removeAttribute("href"); n.setAttribute("data-preview-link", "") } })
    all("form", function (n) { n.removeAttribute("action"); n.removeAttribute("method") })
    all("[formaction]", function (n) { n.removeAttribute("formaction") })
    all("button,input,select,textarea", function (n) { n.setAttribute("disabled", ""); n.setAttribute("data-preview-off", "") })
    all("img[loading]", function (n) { n.setAttribute("loading", "eager") })
    all("style", function (n) {
      n.textContent = n.textContent.replace(/\(\s*prefers-color-scheme\s*:\s*(dark|light)\s*\)/g, function (_m, s) { return s === view.appearance ? "(min-width:0px)" : "(max-width:0px)" })
    })
    // Root-relative addresses (the storefront's own files) point at the public site; the view has no origin for them.
    var absolute = function (v) { return /^\/(?!\/)/.test(v) ? SITE_ORIGIN + v : v }
    all("img[src],source[src],video[poster],link[href]", function (n) {
      ;["src", "href", "poster"].forEach(function (a) { if (n.hasAttribute(a)) n.setAttribute(a, absolute(n.getAttribute(a))) })
    })
    all("img[srcset],source[srcset]", function (n) {
      n.setAttribute("srcset", n.getAttribute("srcset").split(",").map(function (c) { return absolute(c.trim()) }).join(", "))
    })
    var keep = doc.createElement("style")
    // Disabled controls and unlinked links keep their normal look, so the preview shows the page as customers see it.
    keep.textContent = "[data-preview-off]{opacity:1!important;cursor:default!important}a[data-preview-link]{color:inherit}a[data-preview-link].btn{color:var(--on-primary)}"
    doc.head.insertBefore(keep, doc.head.firstChild)
    return "<!doctype html>" + doc.documentElement.outerHTML
  }

  function frame(container, html, view) {
    var s = size(view)
    var box = document.createElement("div")
    box.className = "device " + view.device
    var iframe = document.createElement("iframe")
    // allow-same-origin only, so the shell can measure the page. Never allow-scripts, allow-forms or navigation.
    iframe.setAttribute("sandbox", "allow-same-origin")
    iframe.setAttribute("title", "Website preview")
    iframe.style.width = s.width + "px"
    iframe.style.height = s.height + "px"
    box.appendChild(iframe)
    container.textContent = ""
    container.appendChild(box)
    function fit() {
      var room = container.clientWidth || s.width
      var k = Math.min(1, room / s.width)
      iframe.style.transform = "scale(" + k + ")"
      box.style.width = s.width * k + "px"
      box.style.height = s.height * k + "px"
    }
    fit()
    if (window.ResizeObserver) new ResizeObserver(fit).observe(container)
    return new Promise(function (resolve) {
      var done = false
      var finish = function () { if (!done) { done = true; resolve({ iframe: iframe, doc: iframe.contentDocument, size: s }) } }
      // A slow or blocked image must not stop the checks.
      iframe.addEventListener("load", function () { if (iframe.contentDocument && iframe.contentDocument.body && iframe.contentDocument.body.childNodes.length) finish() })
      setTimeout(finish, 8000)
      iframe.srcdoc = inert(html, view)
    })
  }

  function rgb(v) {
    var m = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+))?/.exec(v)
    if (m) return [+m[1], +m[2], +m[3], m[4] === undefined ? 1 : +m[4]]
    m = /^color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?/.exec(v)
    return m ? [m[1] * 255, m[2] * 255, m[3] * 255, m[4] === undefined ? 1 : +m[4]] : null
  }
  function luminance(c) {
    var f = function (x) { x /= 255; return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4) }
    return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2])
  }
  function ratio(a, b) { var x = luminance(a), y = luminance(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05) }

  /** The solid colour behind an element, or null when it is a picture or gradient (then contrast is not measured). */
  function background(win, el) {
    for (var n = el; n && n.nodeType === 1; n = n.parentElement) {
      var cs = win.getComputedStyle(n)
      if (cs.backgroundImage !== "none") return null
      var c = rgb(cs.backgroundColor)
      if (c && c[3] >= 0.95) return c
      if (c && c[3] > 0.05) return null
      if (cs.position === "absolute" || cs.position === "fixed") return null
    }
    return [255, 255, 255, 1]
  }
  function label(el) {
    var c = typeof el.className === "string" && el.className ? "." + el.className.trim().split(/\s+/)[0] : ""
    var text = (el.getAttribute("alt") || el.textContent || "").trim().replace(/\s+/g, " ").slice(0, 40)
    return el.tagName.toLowerCase() + c + (text ? " “" + text + "”" : "")
  }

  /** { overflow, clipped, contrast, images }: lists of short element descriptions (at most 8 each). */
  function checks(doc) {
    var out = { overflow: [], clipped: [], contrast: [], images: [] }
    if (!doc || !doc.body) return out
    var win = doc.defaultView
    var width = doc.documentElement.clientWidth
    var add = function (list, el) { if (list.length < 8) list.push(label(el)) }
    var pageScrolls = doc.documentElement.scrollWidth > width + 1
    Array.prototype.forEach.call(doc.body.querySelectorAll("*"), function (el) {
      var cs = win.getComputedStyle(el)
      var r = el.getBoundingClientRect()
      if (cs.display === "none" || cs.visibility === "hidden" || r.width <= 1 || r.height <= 1) return
      if (el.tagName === "IMG" && el.complete && !el.naturalWidth) add(out.images, el)
      if (pageScrolls && (r.right > width + 1 || r.left < -1)) {
        // Content inside its own scroller (chips, galleries) does not widen the page.
        var scrolled = false
        for (var p = el.parentElement; p && p !== doc.body; p = p.parentElement) if (/(auto|scroll|hidden|clip)/.test(win.getComputedStyle(p).overflowX)) { scrolled = true; break }
        if (!scrolled) add(out.overflow, el)
      }
      var text = Array.prototype.some.call(el.childNodes, function (n) { return n.nodeType === 3 && n.textContent.trim() })
      if (!text) return
      var clamp = String(cs.webkitLineClamp || "")
      if (/(hidden|clip)/.test(cs.overflowX + cs.overflowY) && cs.textOverflow !== "ellipsis" && !/\d/.test(clamp) && (el.scrollWidth > el.clientWidth + 2 || el.scrollHeight > el.clientHeight + 4)) add(out.clipped, el)
      var fg = rgb(cs.color)
      var bg = fg && background(win, el)
      if (!fg || !bg || fg[3] < 0.95) return
      var large = parseFloat(cs.fontSize) >= 24 || (parseFloat(cs.fontSize) >= 18.66 && parseInt(cs.fontWeight, 10) >= 700)
      if (ratio(fg, bg) < (large ? 3 : 4.5)) add(out.contrast, el)
    })
    if (pageScrolls && !out.overflow.length) out.overflow.push("page")
    return out
  }

  window.SedraStudio._internal.frame = frame
  window.SedraStudio._internal.checks = checks
  window.SedraStudio._internal.inert = inert
})()
