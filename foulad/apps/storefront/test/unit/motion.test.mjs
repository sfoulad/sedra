/**
 * SFX-37 (changed on main, owner direction 2026-12-01): the engine's merchant-chosen section animations and
 * branding.motion are kept, restrained and reduced-motion safe; only the hover lift and image zoom are removed.
 */
import test from "node:test"
import assert from "node:assert/strict"
import { storefront } from "../helpers/harness.mjs"

const site = (motion) => ({ mode: "published", config: { branding: motion ? { motion } : {}, home: { sections: [
  { type: "hero", title: { en: "Hello" }, style: { animation: "fade" } },
  { type: "text", title: { en: "About" }, body: { en: "Text" }, style: { animation: "rise" } },
  { type: "features", items: [{ title: { en: "A" } }], style: { animation: "stagger" } },
  { type: "text", title: { en: "Plain" }, body: { en: "Text" }, style: { animation: "none" } },
] } } })
const cssOf = (html) => /<style>([\s\S]*?)<\/style>/.exec(html)[1]
/** The @media (prefers-reduced-motion:no-preference) block, which must hold every entrance. */
const motionBlock = (css) => {
  const i = css.indexOf("@media (prefers-reduced-motion:no-preference)")
  assert.ok(i >= 0, "a reduced-motion guard exists")
  let depth = 0, j = css.indexOf("{", i)
  for (let k = j; k < css.length; k++) { if (css[k] === "{") depth++; else if (css[k] === "}" && --depth === 0) return [css.slice(i, k + 1), css.slice(0, i) + css.slice(k + 1)] }
  throw new Error("unbalanced")
}

test("every section animation the schema offers is still rendered: classes on the sections, keyframes in the CSS", async () => {
  const sf = await storefront()
  sf.backend.site = site()
  const { html } = await sf.get("/")
  assert.match(html, /class="[^"]*\banim anim-rise\b/)
  assert.match(html, /class="[^"]*\banim anim-stagger\b/)
  const [guarded] = motionBlock(cssOf(html))
  for (const a of ["fade", "rise", "zoom", "slide", "stagger"]) assert.match(guarded, new RegExp(`\\.anim-${a}`), a)
})

test("entrances run only without prefers-reduced-motion, never for motion-none, and never in print", async () => {
  const sf = await storefront()
  sf.backend.site = site("none")
  const { html } = await sf.get("/")
  assert.match(html, /<body class="[^"]*\bmotion-none\b/)
  const css = cssOf(html)
  const [guarded, rest] = motionBlock(css)
  assert.doesNotMatch(rest, /animation:sd-/, "no entrance outside the reduced-motion guard")
  for (const m of guarded.matchAll(/([^{}]+)\{animation:sd-/g)) assert.match(m[1], /body:not\(\.motion-none\)/, m[1])
  assert.match(css, /@media print\{\.anim,\.anim-stagger>\*>\*\{animation:none!important\}\}/)
})

test("restrained: short distances and durations; RTL slides from the reading side", async () => {
  const sf = await storefront()
  sf.backend.site = site()
  const css = cssOf((await sf.get("/")).html)
  for (const m of css.matchAll(/translate[XY]\((-?\d+)px\)/g)) assert.ok(Math.abs(Number(m[1])) <= 16, m[0])
  for (const m of css.matchAll(/animation:sd-[a-z-]+ ([\d.]+)s/g)) assert.ok(Number(m[1]) <= 0.5, m[0])
  assert.match(css, /\[dir=rtl\] body:not\(\.motion-none\) \.anim-slide\{animation-name:sd-slide-rtl\}/)
})

test("no hover lift or image zoom; animations use transform and opacity only", async () => {
  const sf = await storefront()
  sf.backend.site = site()
  const css = cssOf((await sf.get("/")).html)
  assert.doesNotMatch(css, /:hover[^{]*\{[^}]*transform/, "no hover transform")
  assert.doesNotMatch(css, /transition:all/)
  for (const k of css.matchAll(/@keyframes [a-z-]+\{(.*?)\}\}/g)) assert.doesNotMatch(k[1], /(?:^|[{;])(?!opacity|transform)[a-z-]+:/, k[0])
})
