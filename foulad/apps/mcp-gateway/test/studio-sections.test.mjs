/**
 * The Sections panel in a real browser, inside a stand-in MCP Apps host that applies website_editor_apply with Core's own
 * operation and legal-notice code. Skipped where Playwright (or the backend's packages) are not installed.
 */
import test from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { existsSync, readFileSync, readdirSync } from "node:fs"
import { createRequire } from "node:module"

const root = new URL("../", import.meta.url)
const read = (p) => readFileSync(new URL(p, root), "utf8")
const req = createRequire(new URL("../../storefront/package.json", import.meta.url))
let chromium, core
try {
  chromium = req("playwright").chromium
  core = await import("../../backend/src/lib/foulad/website-editor.ts")
} catch { /* not installed here */ }

const shell = existsSync(new URL("widget/website-studio/shell.js", root))
const panels = () => readdirSync(new URL("widget/website-studio/panels/", root)).filter((f) => f.endsWith(".js")).sort()

const start = () => ({
  branding: {}, navigation: { header: [], footer: [{ id: "nav_p", label: { en: "Privacy" }, href: "/pages/privacy" }] }, footer: { show_locations: true }, pages: [],
  home: { sections: [{ type: "hero", id: "sec_a", title: { en: "Alpha" } }, { type: "text", id: "sec_b", title: { en: "Bravo" }, body: { en: "b" } }] },
})

test("sections panel: move, drag, edit, hide, duplicate, remove, undo, redo, conflicts, legal links, Arabic", { skip: !(chromium && core && shell) }, async (t) => {
  let draft = start()
  const calls = []
  const rev = () => createHash("sha256").update(JSON.stringify(draft)).digest("hex").slice(0, 16)
  const fail = (reason, message) => ({ ok: false, status: "error", error: { code: "x", message, details: { reason } } })
  const tool = (name, a) => {
    calls.push(name)
    if (name === "website_get") return { ok: true, data: { draft, draft_revision: rev(), theme: { sections: ["hero", "text", "contact", "product_collection"] } } }
    if (name === "website_preview_render") return { ok: true, data: { html: "<main></main>", status: 200 } }
    if (name === "catalog_categories_list") return { ok: true, data: [{ id: "pcat_1", name: "Cakes" }] }
    assert.equal(name, "website_editor_apply")
    assert.ok(a.idempotency_key, "every write carries an idempotency key")
    if (a.if_revision !== rev()) return fail("revision_conflict", "changed")
    const next = core.applyOperations(draft, a.operations)
    const bad = core.essentialViolations(draft, next)
    if (bad.length) return fail("essential_element", bad[0].message)
    const keys = core.changedKeys(draft, next)
    const previous = Object.fromEntries(keys.map((k) => [k, draft[k]]))
    draft = next
    return { ok: true, data: { draft_revision: rev(), changed_keys: keys, previous } }
  }

  const dir = "widget/website-studio/"
  const js = [read(dir + "core.js"), read(dir + "frame.js"), ...panels().map((f) => read(dir + "panels/" + f)), read(dir + "shell.js")].join("\n;\n")
  const view = `<!doctype html><style>${read(dir + "studio.css")}</style><div id="app"></div><script>${js.replace(/<\/script/gi, "<\\/script")}</script>`
  const exe = process.env.CHROMIUM_PATH || (existsSync("/opt/pw-browsers/chromium") ? "/opt/pw-browsers/chromium" : undefined)
  const browser = await chromium.launch(exe ? { executablePath: exe } : {})
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 390, height: 900 } })
  const errors = []
  page.on("pageerror", (e) => errors.push(String(e)))
  await page.exposeFunction("sedraTool", tool)
  await page.setContent(`<iframe id="v" style="width:100%;height:880px;border:0"></iframe>`)
  await page.evaluate((html) => {
    const f = document.getElementById("v")
    window.addEventListener("message", async (e) => {
      const m = e.data
      if (e.source !== f.contentWindow || !m || m.id === undefined || !m.method) return
      const result = m.method === "tools/call" ? { structuredContent: await window.sedraTool(m.params.name, m.params.arguments) } : { hostContext: { locale: "en" } }
      f.contentWindow.postMessage({ jsonrpc: "2.0", id: m.id, result }, "*")
    })
    f.srcdoc = html
  }, view)
  const ui = page.frameLocator("#v")
  await ui.locator("[data-tab=sections]").click()
  const panel = ui.locator("[data-panel=sections]")
  const order = () => draft.home.sections.map((s) => s.title?.en ?? s.type)
  const saved = async (check) => { for (let i = 0; i < 100 && !check(); i++) await page.waitForTimeout(50); assert.ok(check(), JSON.stringify(draft.home.sections)); await panel.locator("select[name=where]:not([disabled])").waitFor(); await page.waitForTimeout(100) }
  const item = (id) => panel.locator(`li[data-id=${id}]`)

  await item("sec_b").locator("[data-do=up]").press("Enter")
  await saved(() => order().join() === "Bravo,Alpha")
  await item("sec_b").dragTo(item("sec_a"))
  await saved(() => order().join() === "Alpha,Bravo")
  await panel.locator("[data-do=undo]").click()
  await saved(() => order().join() === "Bravo,Alpha")
  await panel.locator("[data-do=undo]").click()
  await saved(() => order().join() === "Alpha,Bravo")
  await panel.locator("[data-do=redo]").click()
  await saved(() => order().join() === "Bravo,Alpha")

  await item("sec_a").locator("[data-do=edit]").click()
  await item("sec_a").locator("[name='title.ar']").fill("ألفا")
  await item("sec_a").locator("button[type=submit]").click()
  await saved(() => draft.home.sections[1].title.ar === "ألفا")
  await item("sec_a").locator("[data-do=hide]").click()
  await saved(() => draft.home.sections[1].hidden === true)
  await item("sec_a").locator("[data-do=duplicate]").click()
  await saved(() => draft.home.sections.length === 3)
  await item("sec_b").locator("[data-do=remove]").click()
  assert.equal(draft.home.sections.length, 3, "removing needs a second press")
  await item("sec_b").locator("[data-do=remove]").click()
  await saved(() => draft.home.sections.length === 2)

  // Someone else (the Apple app) edits: the next change is refused, the draft is read again and undo is not offered.
  draft = { ...draft, announcement: { en: "from the app" }, footer: { show_locations: false } }
  await item("sec_a").locator("[data-do=hide]").click()
  await ui.getByText("Someone else changed the draft").waitFor()
  assert.equal(draft.home.sections.find((s) => s.id === "sec_a").hidden, true, "nothing was overwritten")
  assert.equal(await panel.locator("[data-do=undo]").isDisabled(), true)

  await panel.locator("details.menus summary").click()
  await panel.locator("[data-menu=footer] [data-do=remove-link]").click()
  await panel.locator("details.menus button[type=submit]").click()
  await ui.getByText("The legal link /pages/privacy cannot be removed").waitFor()
  assert.equal(draft.navigation.footer.length, 1)

  await panel.locator("[name=add-type]").selectOption("product_collection")
  await panel.locator("[data-do=add]").click()
  await saved(() => draft.home.sections.at(-1).type === "product_collection")

  assert.ok(!calls.some((c) => /publish|update_draft/.test(c)), "the panel never publishes or saves a whole draft")
  assert.deepEqual(errors, [])
  assert.equal(await panel.evaluate((n) => n.scrollWidth <= n.clientWidth + 1), true, "no sideways scrolling on a phone")
})
