/** SFX-06: merchant colours never produce illegible text or an invisible focus ring. */
import test from "node:test"
import assert from "node:assert/strict"
import { load, storefront } from "../helpers/harness.mjs"

const { contrast, parseColor } = await load("contrast.ts")
const { themeTokens } = await load("views.tsx")
const ratio = (a, b) => contrast(parseColor(a), parseColor(b))

// Adversarial palettes: white and black brand colours, mid-tones that fail with both text colours, pale text.
const PALETTES = [
  { primary: "#FFFFFF", accent: "#FFFFFF" },
  { primary: "#000000", accent: "#000000" },
  { primary: "#F6F7F9", accent: "#FFFFFF", background: "#F6F7F9" },
  { primary: "#C9A227", accent: "#C9A227" },
  { primary: "#777777", accent: "#808080" },
  { primary: "#FF0000", accent: "#00FF00" },
  { primary: "#0000FF", accent: "#FFFF00" },
  { primary: "#1E90FF", accent: "#FF69B4" },
  { primary: "#2EA043", accent: "#E0A458" },
  { primary: "#6B4E3D", accent: "#C8A27A", background: "#FBF7F3" },
  { primary: "#0B0B0C", accent: "#D4AF37", background: "#111113", surface: "#1A1A1D", text: "#F4F1EA", muted: "#A9A39A" },
  { primary: "#123456", accent: "#654321", text: "#EEEEEE" },
  { primary: "#7F7F7F", accent: "#7F7F7F", muted: "#CCCCCC" },
  { primary: "#808000", accent: "#008080" },
  { primary: "#FF8C00", accent: "#20B2AA" },
  { primary: "#DDDDDD", accent: "#EEEEEE", text: "#BBBBBB" },
  { primary: "#5A5A5A", accent: "#A0A0A0", background: "#000000", text: "#333333" },
  { primary: "#B22222", accent: "#87CEEB" },
  { primary: "#4B0082", accent: "#ADFF2F" },
  { primary: "#2563EB", accent: "#F59E0B", surface: "#FAFAFA" },
  { primary: "not-a-colour", accent: "#12" },
]

test("text on primary, accent and gradient fills reaches 4.5:1 for every adversarial palette", () => {
  for (const colors of PALETTES) {
    const k = themeTokens({ colors, gradient: { from: colors.primary, to: colors.accent, angle: 90 } })
    const name = JSON.stringify(colors)
    assert.ok(ratio(k.primary, k.onPrimary) >= 4.5, `primary ${name}`)
    assert.ok(ratio(k.accent, k.onAccent) >= 4.5, `accent ${name}`)
    assert.ok(ratio(k.gradFrom, k.onGrad) >= 4.5 && ratio(k.gradTo, k.onGrad) >= 4.5, `gradient ${name}`)
    assert.ok(ratio(k.text, k.background) >= 4.5, `text ${name}`)
    assert.ok(ratio(k.muted, k.background) >= 4.5, `muted ${name}`)
    if (!colors.background && !colors.surface) assert.ok(ratio(k.muted, k.surface) >= 4.5, `muted on panels ${name}`)
    assert.ok(ratio(k.accentInk, k.background) >= 4.5 && ratio(k.primaryInk, k.background) >= 4.5, `ink ${name}`)
  }
})

test("a palette that already passes is kept as the merchant chose it", () => {
  const k = themeTokens({ colors: { primary: "#111111", accent: "#1E3A5F", background: "#FFFFFF", surface: "#F5F5F7", text: "#1D1D1F", muted: "#5C6B7A" } })
  assert.equal(k.primary, "#111111")
  assert.equal(k.accent, "#1e3a5f")
  assert.equal(k.onPrimary, "#ffffff")
})

test("the live Foulad palette (white accent) gets dark text on the accent, not white on white", () => {
  const k = themeTokens({ colors: { primary: "#111111", accent: "#FFFFFF", background: "#F6F7F9" } })
  assert.equal(k.onAccent, "#111111")
  assert.ok(ratio(k.accent, k.onAccent) >= 4.5)
})

test("the focus ring is a fixed black-and-white double ring, never the accent colour", async () => {
  const sf = await storefront()
  sf.backend.tenant.theme = { colors: { primary: "#111111", accent: "#FFFFFF" } }
  const { html } = await sf.get("/")
  assert.match(html, /:focus-visible\{outline:3px solid #111;outline-offset:2px;box-shadow:0 0 0 2px #fff\}/)
  assert.doesNotMatch(html, /outline:[^;}]*var\(--accent\)/)
  assert.doesNotMatch(html, /color:#111\}/, "no hard-coded text colour on accent fills")
})

test("merchant colour values cannot inject CSS", async () => {
  const sf = await storefront()
  sf.backend.tenant.theme = { colors: { primary: "red;}</style><b>x", accent: "#fff}body{display:none" }, radius: "1px;}x{", font_latin: 'A";}y{' }
  const { html } = await sf.get("/")
  const root = /<style>(:root\{[^}]*\})/.exec(html)[1]
  assert.match(root, /--primary:#111827;--accent:#2563eb;/, "invalid colours fall back to the defaults")
  assert.match(root, /--radius:8px;/)
  assert.match(root, /--font:"Ay",/, "quotes and braces are stripped from font names")
  assert.doesNotMatch(html, /<\/style><b>|body\{display:none/)
})
